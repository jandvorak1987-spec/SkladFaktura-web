import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { validateAiDocumentInput } from './aiInputLimits.js';
import {
  TTL_ARES_COMPANY_MS,
  TTL_CNB_RATES_MS,
  TtlCache,
  extractCandidateSupplierIco,
} from './ttlCache.js';

// Strictly free-tier Gemini models only (zero paid models, no Google Search grounding)
const PRIMARY_GEMINI_MODEL = 'gemini-4-hydrogen';
const FALLBACK_GEMINI_MODEL = 'gemini-3.1-flash-lite';
const PRIMARY_TIMEOUT_MS = 12000;

const aresCache = new TtlCache({ defaultTtlMs: TTL_ARES_COMPANY_MS, maxEntries: 1000 });
const cnbCache = new TtlCache({ defaultTtlMs: TTL_CNB_RATES_MS, maxEntries: 4 });

const VALID_CATEGORIES = new Set([
  'ZBOZI',
  'NAJEM',
  'ENERGIE',
  'SLUZBY',
  'MARKETING',
  'DOPRAVA',
  'PHM',
  'IT_TELEKOM',
  'POPLATKY',
  'MZDY',
  'OSTATNI',
]);

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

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
  const candidates = [
    process.env.GEMINI_API_KEY,
    process.env.GOOGLE_GENERATIVE_AI_API_KEY,
    process.env.GOOGLE_API_KEY,
    process.env.VITE_GEMINI_API_KEY,
    process.env.GEMINI_KEY,
    process.env.API_KEY,
  ];
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getErrorStatus(err) {
  return Number(err?.status ?? err?.code ?? err?.error?.code ?? err?.response?.status ?? 0);
}

function isRetryableError(err) {
  const status = getErrorStatus(err);
  const msg = String(err?.message || err || '').toLowerCase();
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

function isQuotaError(err) {
  const status = getErrorStatus(err);
  const msg = String(err?.message || err || '').toLowerCase();
  return status === 429 || msg.includes('429') || msg.includes('resource_exhausted') || msg.includes('quota');
}

function normalizeCurrency(raw) {
  const c = String(raw || 'CZK')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z]/g, '');
  if (!c || c === 'KC' || c === 'CZ') return 'CZK';
  if (c === 'EURO') return 'EUR';
  return c.slice(0, 3) || 'CZK';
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
    return { CZK: 1, EUR: 25.2, USD: 23.5, PLN: 5.9, GBP: 29.8 };
  }
}

async function lookupAres(ico) {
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
    const data = {
      ico: String(j.ico || clean),
      dic: String(j.dic || '').trim(),
      name: String(j.obchodniJmeno || '').trim(),
    };
    aresCache.set(clean, data, TTL_ARES_COMPANY_MS);
    return data;
  } catch {
    return null;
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
        abortSignal: AbortSignal.timeout(PRIMARY_TIMEOUT_MS),
      },
    });
  } catch {
    const delays = [1500, 3000];
    let lastErr;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        return await ai.models.generateContent({
          ...params,
          model: FALLBACK_GEMINI_MODEL,
        });
      } catch (fbErr) {
        lastErr = fbErr;
        if (attempt < delays.length && isRetryableError(fbErr)) {
          await sleep(delays[attempt]);
          continue;
        }
        throw fbErr;
      }
    }
    throw lastErr;
  }
}

export async function handleAiExpenseImportRequest(req, res) {
  const apiKey = findGeminiApiKey();
  if (!apiKey) {
    console.error('ai-expense-import: chybí Gemini API klíč v prostředí serveru.');
    res.status(500).json({ error: 'AI služba není na serveru nakonfigurována. Kontaktujte prosím správce.' });
    return;
  }

  const body = parseBody(req.body);
  const rawText = String(body?.rawText || '').trim();
  const base64Data = String(body?.base64Data || '').trim();
  const mimeType = String(body?.mimeType || '').trim();
  const fileName = String(body?.fileName || 'doklad').trim();

  if (!rawText && (!base64Data || !mimeType)) {
    res.status(400).json({ error: 'Nahrajte fotku účtenky, PDF přijaté faktury nebo vložte text.' });
    return;
  }
  const limitError = validateAiDocumentInput({ rawText, base64Data, mimeType, fileName });
  if (limitError) {
    res.status(limitError.status).json({ error: limitError.error });
    return;
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });

  const candidateIco = extractCandidateSupplierIco(rawText, body?.supplierIco);

  const systemInstruction =
    'Jsi přesný český účetní extraktor přijatých faktur a účtenek pro systém SkladFaktura. ' +
    'Z fotky účtenky, PDF faktury nebo textu vytěž hlavičku dokladu, dodavatele (IČO, DIČ, bankovní účet), data ve formátu YYYY-MM-DD, variabilní symbol, celkovou částku a přesný rozpis DPH po sazbách (21 %, 12 %, 0 %). ' +
    'Pole documentType nastav na RECEIVED_INVOICE (přijatá faktura), RECEIPT (účtenka / zjednodušený daňový doklad), PROFORMA, CREDIT_NOTE (dobropis) nebo OTHER. ' +
    'Pole category vyber z: ZBOZI, NAJEM, ENERGIE, SLUZBY, MARKETING, DOPRAVA, PHM, IT_TELEKOM, POPLATKY, MZDY, OSTATNI. ' +
    'Pole paymentMethod vyber z: BANK_TRANSFER, CASH, CARD. ' +
    'Pokud je na účtence jen celková částka s DPH (např. 21 %), spočítej přesně amountWithoutVat a vatAmount. ' +
    'Vrať striktně JSON dle schématu.';

  const parts = [];
  if (base64Data && mimeType) {
    parts.push({ inlineData: { data: base64Data, mimeType } });
    parts.push({
      text: `Vytěž údaje přijaté faktury nebo účtenky ze souboru '${fileName}' do strukturovaného JSON.`,
    });
  } else {
    parts.push({ text: `Text přijaté faktury nebo účtenky:\n\n${rawText}` });
  }

  try {
    const [response, cnbRates, preAres] = await Promise.all([
      generateWithFailover(ai, {
        contents: { parts },
        config: {
          systemInstruction,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              documentType: { type: Type.STRING },
              category: { type: Type.STRING },
              documentNumber: { type: Type.STRING },
              variableSymbol: { type: Type.STRING },
              supplierName: { type: Type.STRING },
              supplierIco: { type: Type.STRING },
              supplierDic: { type: Type.STRING },
              supplierBankAccount: { type: Type.STRING },
              issueDate: { type: Type.STRING },
              taxDate: { type: Type.STRING },
              dueDate: { type: Type.STRING },
              paymentMethod: { type: Type.STRING },
              currency: { type: Type.STRING },
              amountWithoutVat: { type: Type.NUMBER },
              vatRate: { type: Type.INTEGER },
              vatAmount: { type: Type.NUMBER },
              totalWithVat: { type: Type.NUMBER },
              base21: { type: Type.NUMBER },
              vat21: { type: Type.NUMBER },
              base12: { type: Type.NUMBER },
              vat12: { type: Type.NUMBER },
              base0: { type: Type.NUMBER },
              reverseCharge: { type: Type.BOOLEAN },
              description: { type: Type.STRING },
            },
          },
        },
      }),
      fetchCnbRates(),
      candidateIco ? lookupAres(candidateIco) : Promise.resolve(null),
    ]);

    const parsed = JSON.parse((response.text || '{}').trim());
    const parsedIco = String(parsed.supplierIco || '').replace(/\D/g, '');
    const aresData =
      preAres && (!parsedIco || parsedIco === candidateIco)
        ? preAres
        : parsedIco.length === 8
          ? await lookupAres(parsedIco)
          : null;

    const currency = normalizeCurrency(parsed.currency);
    const exchangeRate = currency === 'CZK' ? 1 : Number(cnbRates[currency] || 1);
    const today = new Date().toISOString().slice(0, 10);
    const safeDate = (d, fallback) => (/^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) ? String(d) : fallback);

    const issueDate = safeDate(parsed.issueDate, today);
    const taxDate = safeDate(parsed.taxDate, issueDate);
    const dueDate = safeDate(parsed.dueDate, issueDate);

    const vatRaw = Number(parsed.vatRate ?? 21);
    const vatRate = vatRaw === 0 || vatRaw === 12 || vatRaw === 21 ? vatRaw : 21;

    let amountWithoutVat = round2(parsed.amountWithoutVat || 0);
    let vatAmount = round2(parsed.vatAmount || 0);
    let totalWithVat = round2(parsed.totalWithVat || 0);

    if (totalWithVat > 0 && amountWithoutVat === 0) {
      amountWithoutVat = vatRate > 0 ? round2(totalWithVat / (1 + vatRate / 100)) : totalWithVat;
      vatAmount = round2(totalWithVat - amountWithoutVat);
    } else if (amountWithoutVat > 0 && totalWithVat === 0) {
      vatAmount = vatAmount || (vatRate > 0 ? round2(amountWithoutVat * (vatRate / 100)) : 0);
      totalWithVat = round2(amountWithoutVat + vatAmount);
    }

    const docTypeRaw = String(parsed.documentType || 'RECEIVED_INVOICE').toUpperCase();
    const documentType = ['RECEIVED_INVOICE', 'RECEIPT', 'PROFORMA', 'CREDIT_NOTE', 'OTHER'].includes(
      docTypeRaw
    )
      ? docTypeRaw
      : 'RECEIVED_INVOICE';

    const catRaw = String(parsed.category || 'OSTATNI').toUpperCase();
    const category = VALID_CATEGORIES.has(catRaw) ? catRaw : 'OSTATNI';

    const payRaw = String(parsed.paymentMethod || '').toUpperCase();
    const paymentMethod = ['BANK_TRANSFER', 'CASH', 'CARD'].includes(payRaw)
      ? payRaw
      : documentType === 'RECEIPT'
        ? 'CARD'
        : 'BANK_TRANSFER';

    res.json({
      documentType,
      category,
      documentNumber: String(parsed.documentNumber || '').trim().slice(0, 60),
      variableSymbol: String(parsed.variableSymbol || '').replace(/\D/g, '').slice(0, 20),
      supplierName: String(parsed.supplierName || aresData?.name || '').trim().slice(0, 180),
      supplierIco: parsedIco || aresData?.ico || '',
      supplierDic: String(parsed.supplierDic || aresData?.dic || '').trim().toUpperCase().slice(0, 24),
      supplierBankAccount: String(parsed.supplierBankAccount || '').trim().slice(0, 60),
      issueDate,
      taxDate,
      dueDate,
      paymentMethod,
      currency,
      exchangeRate,
      amountWithoutVat,
      vatRate,
      vatAmount,
      totalWithVat,
      base21: round2(parsed.base21 || (vatRate === 21 ? amountWithoutVat : 0)),
      vat21: round2(parsed.vat21 || (vatRate === 21 ? vatAmount : 0)),
      base12: round2(parsed.base12 || (vatRate === 12 ? amountWithoutVat : 0)),
      vat12: round2(parsed.vat12 || (vatRate === 12 ? vatAmount : 0)),
      base0: round2(parsed.base0 || (vatRate === 0 ? amountWithoutVat : 0)),
      reverseCharge: Boolean(parsed.reverseCharge),
      description: String(parsed.description || '').trim().slice(0, 240),
    });
  } catch (err) {
    if (isQuotaError(err)) {
      res.status(429).json({
        error:
          'Dočasně byl vyčerpán bezplatný limit Gemini API. Zkuste to později nebo přepněte na „Lokální čtečku (bez AI)“.',
      });
      return;
    }
    if (isRetryableError(err)) {
      res.status(503).json({
        error:
          'Servery Google Gemini jsou momentálně přetížené (503). Klikněte na „Zkusit znovu“ za pár sekund nebo přepněte na „Lokální čtečku (bez AI)“.',
      });
      return;
    }
    console.error('ai-expense-import selhal:', err);
    res.status(500).json({ error: 'AI vytěžení nákladového dokladu selhalo. Zkuste to prosím znovu.' });
  }
}
