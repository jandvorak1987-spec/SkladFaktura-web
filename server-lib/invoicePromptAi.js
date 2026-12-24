import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { TTL_ARES_COMPANY_MS, TTL_CNB_RATES_MS, TtlCache } from './ttlCache.js';

// Strictly free-tier Gemini models only (zero paid models, no Google Search grounding)
const PRIMARY_GEMINI_MODEL = 'gemini-4-hydrogen';
const FALLBACK_GEMINI_MODEL = 'gemini-3.1-flash-lite';
const PRIMARY_TIMEOUT_MS = 10000;

function parseBody(raw) {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }
  return typeof raw === 'object' ? raw : {};
}

function findGeminiApiKey() {
  const exactCandidates = [
    process.env.GEMINI_API_KEY,
    process.env.GOOGLE_GENERATIVE_AI_API_KEY,
    process.env.GOOGLE_API_KEY,
    process.env.VITE_GEMINI_API_KEY,
    process.env.GEMINI_KEY,
    process.env.API_KEY,
  ];
  for (const val of exactCandidates) {
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableGeminiError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  const status = Number(err?.status ?? err?.code ?? err?.error?.code ?? 0);
  return (
    status === 503 ||
    status === 429 ||
    msg.includes('503') ||
    msg.includes('unavailable') ||
    msg.includes('high demand') ||
    msg.includes('timeout') ||
    msg.includes('aborted')
  );
}

const aresCache = new TtlCache({ defaultTtlMs: TTL_ARES_COMPANY_MS, maxEntries: 1000 });
const aresSearchCache = new TtlCache({ defaultTtlMs: TTL_ARES_COMPANY_MS, maxEntries: 500 });
const cnbCache = new TtlCache({ defaultTtlMs: TTL_CNB_RATES_MS, maxEntries: 4 });

const VALID_DOC_TYPES = new Set(['INVOICE', 'PROFORMA', 'QUOTE', 'CREDIT_NOTE', 'SIMPLIFIED']);
const VALID_PAYMENTS = new Set(['BANK_TRANSFER', 'CASH', 'CARD']);
const VALID_CURRENCIES = new Set(['CZK', 'EUR', 'USD', 'PLN', 'GBP', 'CHF']);

const GENERIC_CLIENT_NAMES = new Set([
  'konecny zakaznik',
  'konecny zakaznik (prodejka)',
  'zakaznik',
  'klient',
  'prodejka',
  'hotove',
  'neznamy',
]);

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function normalizeFold(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function stripLegalSuffix(name) {
  return String(name || '')
    .replace(/\b(spol\.?\s*s\.?\s*r\.?\s*o\.?|s\.?\s*r\.?\s*o\.?|a\.?\s*s\.?|v\.?\s*o\.?\s*s\.?|k\.?\s*s\.?|z\.?\s*s\.?|o\.?\s*s\.?)\b/gi, '')
    .replace(/[,\s]+$/g, '')
    .trim();
}

function toIsoDate(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function addDaysIso(isoDate, days) {
  const base = /^\d{4}-\d{2}-\d{2}$/.test(isoDate) ? new Date(`${isoDate}T12:00:00`) : new Date();
  base.setDate(base.getDate() + Number(days || 0));
  return toIsoDate(base);
}

function normalizeCurrency(raw) {
  const c = String(raw || 'CZK')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z]/g, '');
  if (!c || c === 'KC' || c === 'CZ') return 'CZK';
  if (c === 'EURO') return 'EUR';
  const code = c.slice(0, 3);
  return VALID_CURRENCIES.has(code) ? code : 'CZK';
}

function mapAresSubject(j) {
  const sidlo = j.sidlo || {};
  const streetName = String(sidlo.nazevUlice || '').trim();
  const houseNum = Number(sidlo.cisloDomovni || 0);
  const orientNum = Number(sidlo.cisloOrientacni || 0);
  const orientLetter = String(sidlo.cisloOrientacniPismeno || '').trim();
  const partOfCity = String(sidlo.nazevCastiObce || '').trim();
  const city = String(sidlo.nazevObce || '').trim();
  const pscInt = Number(sidlo.psc || 0);
  const zip = pscInt > 0 ? String(pscInt).padStart(5, '0') : String(sidlo.pscTxt || '').trim();
  let numPart = '';
  if (houseNum > 0) numPart += String(houseNum);
  if (orientNum > 0) numPart += `${numPart ? '/' : ''}${orientNum}${orientLetter}`;
  const street =
    [streetName || partOfCity || city, numPart].filter(Boolean).join(' ') ||
    String(sidlo.textovaAdresa || '').split(',')[0].trim();

  return {
    ico: String(j.ico || '').replace(/\D/g, '').padStart(8, '0').slice(-8),
    dic: String(j.dic || '').trim().toUpperCase(),
    name: String(j.obchodniJmeno || '').trim(),
    street,
    city,
    zip,
    active: !j.datumZaniku,
    source: 'ARES',
  };
}

async function fetchCnbRates() {
  const cached = cnbCache.get('daily');
  if (cached) return cached;
  try {
    const resp = await fetch(
      'https://www.cnb.cz/cs/financni-trhy/devizovy-trh/kurzy-devizoveho-trhu/kurzy-devizoveho-trhu/denni_kurz.txt',
      { signal: AbortSignal.timeout(6000) }
    );
    if (!resp.ok) throw new Error('CNB error');
    const text = await resp.text();
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const rates = { CZK: 1 };
    for (let i = 2; i < lines.length; i++) {
      const p = lines[i].split('|');
      if (p.length < 5) continue;
      const amt = Number(p[2].replace(',', '.'));
      const code = p[3].trim().toUpperCase();
      const val = Number(p[4].replace(',', '.'));
      if (code && amt > 0 && val > 0) rates[code] = Math.round((val / amt) * 10000) / 10000;
    }
    cnbCache.set('daily', rates, TTL_CNB_RATES_MS);
    return rates;
  } catch {
    return { CZK: 1, EUR: 25.2, USD: 23.5, PLN: 5.9, GBP: 29.8, CHF: 26.8 };
  }
}

async function lookupAresFull(ico) {
  const clean = String(ico || '').replace(/\D/g, '');
  if (clean.length !== 8) return null;
  const cached = aresCache.get(clean);
  if (cached) return cached;
  try {
    const resp = await fetch(
      `https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/${clean}`,
      { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(6000) }
    );
    if (!resp.ok) return null;
    const j = await resp.json();
    const mapped = mapAresSubject(j);
    aresCache.set(clean, mapped, TTL_ARES_COMPANY_MS);
    return mapped;
  } catch {
    return null;
  }
}

async function queryAresVyhledat(obchodniJmeno, cityOrAddress = '', limit = 15) {
  const cleanName = String(obchodniJmeno || '').trim();
  const cleanAddr = String(cityOrAddress || '').trim();
  if (cleanName.length < 2) return { totalCount: 0, items: [] };

  const cacheKey = `${normalizeFold(cleanName)}|${normalizeFold(cleanAddr)}|${limit}`;
  const cached = aresSearchCache.get(cacheKey);
  if (cached) return cached;

  const body = {
    obchodniJmeno: cleanName,
    start: 0,
    pocet: limit,
  };
  if (cleanAddr.length >= 2) {
    body.sidlo = { textovaAdresa: cleanAddr };
  }

  try {
    const resp = await fetch(
      'https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/vyhledat',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': 'SkladFaktura-Web/1.0',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(7000),
      }
    );
    if (!resp.ok) return { totalCount: 0, items: [] };
    const json = await resp.json();
    const rawList = Array.isArray(json.ekonomickeSubjekty) ? json.ekonomickeSubjekty : [];
    const totalCount = Number(json.pocetCelkem || rawList.length);

    const seen = new Set();
    let mapped = [];
    for (const s of rawList) {
      const m = mapAresSubject(s);
      if (!m.ico || !m.name || seen.has(m.ico)) continue;
      seen.add(m.ico);
      mapped.push(m);
    }

    // Prefer active subjects over dissolved ones
    const activeOnly = mapped.filter((m) => m.active);
    if (activeOnly.length > 0) {
      mapped = activeOnly;
    }

    // Rank: exact name match > startsWith name > city match > VAT payer (has DIC)
    const foldQ = normalizeFold(cleanName);
    const foldStem = normalizeFold(stripLegalSuffix(cleanName));
    const foldCity = normalizeFold(cleanAddr);

    mapped.sort((a, b) => {
      const score = (x) => {
        const fn = normalizeFold(x.name);
        const fs = normalizeFold(stripLegalSuffix(x.name));
        let pts = 0;
        if (fn === foldQ || (foldStem && fs === foldStem)) pts += 40;
        else if (fn.startsWith(foldQ) || (foldStem && fs.startsWith(foldStem))) pts += 20;
        if (foldCity) {
          const fc = normalizeFold(`${x.city} ${x.street} ${x.zip}`);
          if (fc.includes(foldCity)) pts += 30;
        }
        if (x.dic) pts += 5;
        return pts;
      };
      return score(b) - score(a);
    });

    const result = {
      totalCount,
      items: mapped.map(({ active: _active, ...rest }) => rest),
    };
    aresSearchCache.set(cacheKey, result, TTL_ARES_COMPANY_MS);
    return result;
  } catch {
    return { totalCount: 0, items: [] };
  }
}

export async function searchAresByName(nameQuery, cityHint = '', limit = 10) {
  const cleanName = String(nameQuery || '').trim();
  if (cleanName.length < 2) return { totalCount: 0, items: [] };

  // If user directly typed an 8-digit IČO in search/refinement box
  const digits = cleanName.replace(/\D/g, '');
  if (digits.length === 8 && cleanName.replace(/[\s-]/g, '') === digits) {
    const exact = await lookupAresFull(digits);
    if (exact) {
      const { active: _active, ...rest } = exact;
      return { totalCount: 1, items: [rest] };
    }
    return { totalCount: 0, items: [] };
  }

  let res = await queryAresVyhledat(cleanName, cityHint, Math.max(limit, 12));

  // If city filter yielded 0, retry without city filter
  if (res.items.length === 0 && cityHint) {
    res = await queryAresVyhledat(cleanName, '', Math.max(limit, 12));
  }

  // If still 0 and name has legal suffix (e.g. "Novák s.r.o."), retry with stripped stem
  if (res.items.length === 0) {
    const stem = stripLegalSuffix(cleanName);
    if (stem.length >= 2 && normalizeFold(stem) !== normalizeFold(cleanName)) {
      res = await queryAresVyhledat(stem, cityHint, Math.max(limit, 12));
      if (res.items.length === 0 && cityHint) {
        res = await queryAresVyhledat(stem, '', Math.max(limit, 12));
      }
    }
  }

  return {
    totalCount: res.totalCount,
    items: res.items.slice(0, limit),
  };
}

export async function handleAresSearchRequest(req, res) {
  const body = parseBody(req.body);
  let urlParams = null;
  try {
    if (req.url) {
      urlParams = new URL(req.url, 'http://localhost').searchParams;
    }
  } catch {
    urlParams = null;
  }

  const q = String(req.query?.q ?? urlParams?.get('q') ?? body?.q ?? '').trim();
  const city = String(req.query?.city ?? urlParams?.get('city') ?? body?.city ?? '').trim();
  const limit = Math.min(
    20,
    Math.max(1, Number(req.query?.limit ?? urlParams?.get('limit') ?? body?.limit ?? 10))
  );

  if (q.length < 2) {
    res.status(400).json({ error: 'Zadejte alespoň 2 znaky názvu firmy, jména nebo IČO.' });
    return;
  }

  try {
    const result = await searchAresByName(q, city, limit);
    // private: odpověď je za autentizací, nesmí ji cachovat sdílená CDN.
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.json(result);
  } catch (err) {
    console.error('ares-search selhal:', err);
    res.status(502).json({ error: 'Vyhledávání v ARES selhalo. Zkuste to prosím znovu.' });
  }
}

async function generateWithFailover(ai, params) {
  try {
    return await ai.models.generateContent({
      ...params,
      model: PRIMARY_GEMINI_MODEL,
      config: {
        ...params.config,
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        abortSignal: AbortSignal.timeout(12000),
      },
    });
  } catch {
    const delays = [1200, 2500];
    let lastErr;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        return await ai.models.generateContent({
          ...params,
          model: FALLBACK_GEMINI_MODEL,
        });
      } catch (fbErr) {
        lastErr = fbErr;
        if (attempt < delays.length && isRetryableGeminiError(fbErr)) {
          await sleep(delays[attempt]);
          continue;
        }
        throw fbErr;
      }
    }
    throw lastErr;
  }
}

function findAddressBookMatches(clientsList, queryName, queryIco) {
  const foldQ = normalizeFold(queryName);
  const foldStem = normalizeFold(stripLegalSuffix(queryName));
  const cleanIco = String(queryIco || '').replace(/\D/g, '');

  const scored = [];
  for (const c of clientsList) {
    const cIco = String(c.ico || '').replace(/\D/g, '');
    const fn = normalizeFold(c.name);
    const fs = normalizeFold(stripLegalSuffix(c.name));
    let score = 0;

    if (cleanIco.length === 8 && cIco === cleanIco) {
      score = 100;
    } else if (foldQ.length >= 2) {
      if (fn === foldQ || (foldStem.length >= 2 && fs === foldStem)) score = 90;
      else if (fn.includes(foldQ) || (foldStem.length >= 2 && fn.includes(foldStem))) score = 60;
      else if (foldQ.length >= 4 && foldQ.includes(fs) && fs.length >= 3) score = 50;
    }

    if (score > 0) {
      scored.push({ score, client: c });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored;
}

export async function handleAiInvoicePromptRequest(req, res) {
  const apiKey = findGeminiApiKey();
  if (!apiKey) {
    console.error('ai-invoice-prompt: chybí Gemini API klíč v prostředí serveru.');
    res.status(500).json({ error: 'AI služba není na serveru nakonfigurována. Kontaktujte prosím správce.' });
    return;
  }

  const body = parseBody(req.body);
  const prompt = String(body?.prompt || '').trim();
  if (prompt.length < 3) {
    res.status(400).json({ error: 'Zadejte prosím alespoň krátký popis faktury (např. odběratel, položka a cena).' });
    return;
  }
  if (prompt.length > 1500) {
    res.status(400).json({ error: 'Zadání je příliš dlouhé (maximum je 1500 znaků).' });
    return;
  }

  const vatPayer = body?.vatPayer !== false;
  const clientsList = Array.isArray(body?.clients) ? body.clients.slice(0, 60) : [];
  const inventoryList = Array.isArray(body?.inventory) ? body.inventory.slice(0, 80) : [];

  const today = toIsoDate();
  const icoInPromptMatch = prompt.match(/\b(\d{8})\b/);
  const candidateIco = icoInPromptMatch ? icoInPromptMatch[1] : '';

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });

  const clientContext =
    clientsList.length > 0
      ? `Existující adresář klientů (pokud odběratel jednoznačně odpovídá, vrať jeho přesné id v matchedClientId; pokud je jich víc se stejným jménem, nech matchedClientId prázdné):\n${clientsList
          .map((c) => `- id:${c.id} | ${c.name} | IČO:${c.ico || '-'} | DIČ:${c.dic || '-'} | město:${c.city || '-'}`)
          .join('\n')}`
      : 'Adresář klientů je prázdný.';

  const inventoryContext =
    inventoryList.length > 0
      ? `Existující skladové položky (pokud položka ze zadání odpovídá skladové kartě, vrať její přesné id v matchedInventoryId):\n${inventoryList
          .map(
            (i) =>
              `- id:${i.id} | SKU:${i.sku || '-'} | ${i.name} | cena:${i.salePrice} Kč/${i.unit || 'ks'} | DPH:${i.vatRate}%`
          )
          .join('\n')}`
      : 'Sklad neobsahuje žádné položky.';

  const systemInstruction =
    'Jsi rychlý a přesný český fakturační asistent v aplikaci SkladFaktura. ' +
    'Převeď přirozenou českou větu od uživatele na strukturovaný návrh faktury ve formátu JSON. ' +
    `Dnešní datum je ${today}. Dodavatel ${vatPayer ? 'JE plátce DPH (výchozí sazba 21 %)' : 'NENÍ plátce DPH (sazba DPH vždy 0 %)'}. ` +
    'Pravidla:\n' +
    '1. Typ dokladu (documentType): INVOICE (běžná faktura), PROFORMA (zálohová faktura / výzva k platbě), QUOTE (cenová nabídka), CREDIT_NOTE (dobropis), SIMPLIFIED (prodejka / zjednodušený doklad za hotové).\n' +
    '2. Odběratel: Pole clientName VŽDY převeď do 1. pádu (nominativu) vhodného pro vyhledání v českém registru ARES — např. „pro Jana Nováka“ -> „Jan Novák“, „pro firmu Alzu“ -> „Alza.cz“, „pro společnost Kovo Novák“ -> „Kovo Novák“. Pokud uživatel zmíní město/obec odběratele (např. „z Brna“, „Praha“, „v Ostravě“), zapiš jej v 1. pádu do clientCity (např. „Brno“, „Praha“, „Ostrava“).\n' +
    '3. Způsob úhrady (paymentMethod): BANK_TRANSFER (výchozí), CASH (hotově), CARD (kartou).\n' +
    '4. Měna (currency): CZK (výchozí), EUR, USD, PLN, GBP nebo CHF.\n' +
    '5. Splatnost: pokud uživatel uvede počet dnů (např. „splatnost 7 dní“, „za 30 dní“), nastav dueDays. Jinak 14 (u prodejky/hotově 0).\n' +
    '6. U každé položky urči název, množství (quantity, výchozí 1), jednotku (unit: ks, hod, bal, m, km, služba…), jednotkovou cenu (unitPrice), sazbu DPH (0, 12 nebo 21) a slevu v % (discountPercent).\n' +
    '7. Pokud uživatel zadá cenu „s DPH“ nebo „včetně DPH“, nastav priceIncludesVat = true; pokud „bez DPH“ nebo neuvede, nastav priceIncludesVat = false.\n' +
    '8. Pokud uživatel zmíní „přenesená daňová povinnost“ nebo „reverse charge“, nastav reverseCharge = true a sazbu DPH položek na 0.\n' +
    '9. Pokud odběratel nebo položka JEDNOZNAČNĚ odpovídá položce v přiloženém seznamu, vyplň matchedClientId resp. matchedInventoryId.\n' +
    'Vrať striktně JSON dle schématu.';

  const userContent = `${clientContext}\n\n${inventoryContext}\n\nZadání uživatele:\n"${prompt}"`;

  try {
    const [response, cnbRates, preAres] = await Promise.all([
      generateWithFailover(ai, {
        contents: userContent,
        config: {
          systemInstruction,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              documentType: { type: Type.STRING },
              matchedClientId: { type: Type.STRING },
              clientName: { type: Type.STRING },
              clientIco: { type: Type.STRING },
              clientDic: { type: Type.STRING },
              clientStreet: { type: Type.STRING },
              clientCity: { type: Type.STRING },
              clientZip: { type: Type.STRING },
              clientEmail: { type: Type.STRING },
              issueDate: { type: Type.STRING },
              dueDays: { type: Type.INTEGER },
              dueDate: { type: Type.STRING },
              paymentMethod: { type: Type.STRING },
              currency: { type: Type.STRING },
              reverseCharge: { type: Type.BOOLEAN },
              note: { type: Type.STRING },
              items: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    matchedInventoryId: { type: Type.STRING },
                    sku: { type: Type.STRING },
                    name: { type: Type.STRING },
                    quantity: { type: Type.NUMBER },
                    unit: { type: Type.STRING },
                    unitPrice: { type: Type.NUMBER },
                    vatRate: { type: Type.INTEGER },
                    discountPercent: { type: Type.NUMBER },
                    priceIncludesVat: { type: Type.BOOLEAN },
                  },
                  required: ['name', 'quantity'],
                },
              },
            },
            required: ['items'],
          },
        },
      }),
      fetchCnbRates(),
      candidateIco ? lookupAresFull(candidateIco) : Promise.resolve(null),
    ]);

    const parsed = JSON.parse((response.text || '{}').trim());

    const docTypeRaw = String(parsed.documentType || 'INVOICE').toUpperCase();
    const documentType = VALID_DOC_TYPES.has(docTypeRaw) ? docTypeRaw : 'INVOICE';

    const payRaw = String(parsed.paymentMethod || '').toUpperCase();
    const paymentMethod = VALID_PAYMENTS.has(payRaw)
      ? payRaw
      : documentType === 'SIMPLIFIED'
        ? 'CASH'
        : 'BANK_TRANSFER';

    const currency = normalizeCurrency(parsed.currency);
    const exchangeRate = currency === 'CZK' ? 1 : Number(cnbRates[currency] || 1);
    const reverseCharge = Boolean(parsed.reverseCharge) && vatPayer;

    const issueDate = /^\d{4}-\d{2}-\d{2}$/.test(String(parsed.issueDate || ''))
      ? String(parsed.issueDate)
      : today;
    const dueDays = Number.isFinite(Number(parsed.dueDays))
      ? Math.max(0, Math.min(365, Math.round(Number(parsed.dueDays))))
      : documentType === 'SIMPLIFIED' || paymentMethod === 'CASH'
        ? 0
        : 14;
    const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(String(parsed.dueDate || ''))
      ? String(parsed.dueDate)
      : addDaysIso(issueDate, dueDays);

    // =========================================================================
    // Smart Client Resolution: Address book + Exact IČO + ARES Name Lookup
    // =========================================================================
    const rawClientName = String(parsed.clientName || '').trim();
    const rawClientCity = String(parsed.clientCity || '').trim();
    const parsedIco = String(parsed.clientIco || '').replace(/\D/g, '');
    const effectiveIco = parsedIco.length === 8 ? parsedIco : candidateIco;

    const clientById = new Map(clientsList.map((c) => [String(c.id), c]));
    let matchedClient = null;
    let aresData = null;
    let clientCandidates = [];
    let aresTotalMatches = 0;

    // 1. Check exact IČO first (unambiguous)
    if (effectiveIco.length === 8) {
      matchedClient =
        clientsList.find((c) => String(c.ico || '').replace(/\D/g, '') === effectiveIco) || null;
      if (!matchedClient) {
        aresData =
          preAres && preAres.ico === effectiveIco ? preAres : await lookupAresFull(effectiveIco);
      }
    } else if (rawClientName.length >= 2 && !GENERIC_CLIENT_NAMES.has(normalizeFold(rawClientName))) {
      // 2. Check address book matches (both AI matchedClientId and fuzzy name check)
      const abMatches = findAddressBookMatches(clientsList, rawClientName, '');
      const aiPicked = parsed.matchedClientId ? clientById.get(String(parsed.matchedClientId)) : null;

      if (abMatches.length === 1 && abMatches[0].score >= 90) {
        // Exact unambiguous match in user's own address book
        matchedClient = abMatches[0].client;
      } else if (aiPicked && abMatches.length <= 1) {
        matchedClient = aiPicked;
      } else {
        // Search ARES by company / person name (with optional city hint)
        const aresSearch = await searchAresByName(rawClientName, rawClientCity, 10);
        aresTotalMatches = aresSearch.totalCount;

        // Combine local address book matches + ARES matches (deduplicating by IČO)
        const seenIcos = new Set();
        const combined = [];

        for (const m of abMatches) {
          const c = m.client;
          const ico = String(c.ico || '').replace(/\D/g, '');
          if (ico) seenIcos.add(ico);
          combined.push({
            ico,
            dic: String(c.dic || '').trim().toUpperCase(),
            name: String(c.name || '').trim(),
            street: String(c.street || '').trim(),
            city: String(c.city || '').trim(),
            zip: String(c.zip || '').trim(),
            email: String(c.email || '').trim(),
            clientId: String(c.id),
            source: 'ADDRESS_BOOK',
          });
        }

        for (const item of aresSearch.items) {
          if (item.ico && seenIcos.has(item.ico)) continue;
          if (item.ico) seenIcos.add(item.ico);
          combined.push(item);
        }

        if (combined.length === 1) {
          // Single unambiguous entity found! Auto-fill immediately!
          const only = combined[0];
          if (only.source === 'ADDRESS_BOOK' && only.clientId) {
            matchedClient = clientById.get(only.clientId) || null;
          } else {
            aresData = only;
          }
        } else if (combined.length > 1) {
          // Multiple candidates found (same name / multiple companies) -> let user pick!
          clientCandidates = combined.slice(0, 10);
        }
      }
    }

    const invById = new Map(inventoryList.map((i) => [String(i.id), i]));
    const rawItems = Array.isArray(parsed.items) ? parsed.items : [];

    const items = rawItems
      .filter((it) => String(it?.name || '').trim().length > 0)
      .map((it) => {
        const matchedStock = it.matchedInventoryId ? invById.get(String(it.matchedInventoryId)) : null;
        const rawVat = Number(it.vatRate ?? matchedStock?.vatRate ?? (vatPayer ? 21 : 0));
        const vatRate =
          !vatPayer || reverseCharge
            ? 0
            : rawVat === 0 || rawVat === 12 || rawVat === 21
              ? rawVat
              : 21;

        let unitPrice = round2(Number(it.unitPrice || 0));
        if (unitPrice <= 0 && matchedStock && Number(matchedStock.salePrice || 0) > 0) {
          unitPrice =
            currency === 'CZK'
              ? round2(matchedStock.salePrice)
              : round2(Number(matchedStock.salePrice) / (exchangeRate || 1));
        } else if (it.priceIncludesVat && vatRate > 0 && unitPrice > 0) {
          unitPrice = round2(unitPrice / (1 + vatRate / 100));
        }

        const quantity = Math.max(0.01, round2(Number(it.quantity || 1)));
        const discountPercent = Math.max(0, Math.min(100, round2(Number(it.discountPercent || 0))));

        return {
          inventoryItemId: matchedStock ? String(matchedStock.id) : '',
          warehouseId: matchedStock ? String(matchedStock.warehouseId || '') : '',
          sku: String(it.sku || matchedStock?.sku || '').trim().slice(0, 64),
          name: String(it.name || matchedStock?.name || '').trim().slice(0, 200),
          quantity,
          unit: String(it.unit || matchedStock?.unit || 'ks').trim().slice(0, 20) || 'ks',
          unitPrice,
          vatRate,
          discountPercent,
        };
      });

    if (items.length === 0) {
      items.push({
        inventoryItemId: '',
        warehouseId: '',
        sku: '',
        name: prompt.slice(0, 120),
        quantity: 1,
        unit: 'ks',
        unitPrice: 0,
        vatRate: vatPayer && !reverseCharge ? 21 : 0,
        discountPercent: 0,
      });
    }

    res.json({
      documentType,
      matchedClientId: matchedClient ? String(matchedClient.id) : '',
      clientName: String(
        matchedClient?.name || aresData?.name || rawClientName || ''
      )
        .trim()
        .slice(0, 180),
      clientIco: String(matchedClient?.ico || aresData?.ico || effectiveIco || '').slice(0, 16),
      clientDic: String(matchedClient?.dic || aresData?.dic || parsed.clientDic || '')
        .trim()
        .toUpperCase()
        .slice(0, 24),
      clientStreet: String(matchedClient?.street || aresData?.street || parsed.clientStreet || '').trim().slice(0, 180),
      clientCity: String(matchedClient?.city || aresData?.city || rawClientCity || '').trim().slice(0, 120),
      clientZip: String(matchedClient?.zip || aresData?.zip || parsed.clientZip || '').trim().slice(0, 16),
      clientEmail: String(matchedClient?.email || parsed.clientEmail || '').trim().slice(0, 140),
      issueDate,
      dueDate,
      paymentMethod,
      currency,
      exchangeRate,
      reverseCharge,
      note: String(parsed.note || '').trim().slice(0, 300),
      items,
      aresEnriched: Boolean(aresData),
      clientCandidates,
      aresTotalMatches,
      clientSearchQuery: rawClientName,
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : 'neznámá chyba';
    const lower = rawMsg.toLowerCase();
    if (lower.includes('429') || lower.includes('resource_exhausted') || lower.includes('quota')) {
      res.status(429).json({
        error: 'Dočasně vyčerpán bezplatný limit Gemini API. Zkuste to prosím za chvilku znovu.',
      });
      return;
    }
    if (lower.includes('503') || lower.includes('unavailable') || lower.includes('timeout')) {
      res.status(503).json({
        error: 'Služba Gemini je momentálně vytížená. Klikněte prosím znovu za pár sekund.',
      });
      return;
    }
    console.error('ai-invoice-prompt selhal:', err);
    res.status(500).json({ error: 'AI příprava návrhu faktury selhala. Zkuste to prosím znovu.' });
  }
}
