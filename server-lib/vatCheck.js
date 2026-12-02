import { TtlCache } from './ttlCache.js';

const TTL_VAT_CHECK_MS = 24 * 60 * 60 * 1000; // 24 hours
const vatCache = new TtlCache({ defaultTtlMs: TTL_VAT_CHECK_MS, maxEntries: 1500 });

const EU_COUNTRIES = new Set([
  'AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'EL', 'ES',
  'FI', 'FR', 'HR', 'HU', 'IE', 'IT', 'LT', 'LU', 'LV', 'MT',
  'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK', 'XI',
]);

function normalizeDic(raw) {
  const cleaned = String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (!cleaned) return null;
  // Czech ICO/DIC without prefix (8-10 digits)
  if (/^\d{8,10}$/.test(cleaned)) {
    return { countryCode: 'CZ', vatNumber: cleaned, dic: `CZ${cleaned}` };
  }
  const m = cleaned.match(/^([A-Z]{2})([A-Z0-9]{4,14})$/);
  if (!m) return null;
  const countryCode = m[1] === 'GR' ? 'EL' : m[1];
  return { countryCode, vatNumber: m[2], dic: `${countryCode}${m[2]}` };
}

function normalizeBankAccountForCompare(acc) {
  const s = String(acc || '')
    .toUpperCase()
    .replace(/\s+/g, '')
    .trim();
  if (!s) return '';
  if (/^[A-Z]{2}\d{10,32}$/.test(s)) return s; // IBAN
  const m = s.match(/^(?:(\d{1,6})-)?(\d{2,10})\/(\d{4})$/);
  if (!m) return s;
  const prefix = (m[1] || '').replace(/^0+/, '');
  const number = m[2].replace(/^0+/, '');
  const bank = m[3];
  return prefix ? `${prefix}-${number}/${bank}` : `${number}/${bank}`;
}

async function queryCzechAdis(dic) {
  // Strictly validated alphanumeric CZ DIČ -> safe to embed in SOAP body
  const soapEnvelope = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/">
  <soapenv:Body>
    <StatusNespolehlivyPlatceRozsirenyRequest xmlns="http://adis.mfcr.cz/rozhraniCRPDPH/">
      <dic>${dic}</dic>
    </StatusNespolehlivyPlatceRozsirenyRequest>
  </soapenv:Body>
</soapenv:Envelope>`;

  try {
    const resp = await fetch(
      'https://adisrws.mfcr.cz/dpr/axis2/services/rozhraniCRPDPH.rozhraniCRPDPHSOAP',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'text/xml; charset=utf-8',
          SOAPAction: '""',
          'User-Agent': 'SkladFaktura-Web/1.0',
        },
        body: soapEnvelope,
        signal: AbortSignal.timeout(10000),
      }
    );

    if (!resp.ok) {
      return {
        available: false,
        status: 'ERROR',
        publishedAccounts: [],
        error: `ADIS MFČR vrátil HTTP ${resp.status}`,
      };
    }

    const xml = await resp.text();
    const statusMatch = xml.match(/nespolehlivyPlatce="([^"]+)"/i);
    const sinceMatch = xml.match(/datumZverejneniNespolehlivosti="([^"]+)"/i);
    const fuMatch = xml.match(/cisloFu="([^"]+)"/i);

    const publishedAccounts = [];
    // Standard Czech bank accounts
    const stdRegex = /<standardniUcet\b([^>]*)\/>/gi;
    let m;
    while ((m = stdRegex.exec(xml)) !== null) {
      const attrs = m[1] || '';
      const predcisli = (attrs.match(/predcisli="([^"]*)"/i)?.[1] || '').trim();
      const cislo = (attrs.match(/cislo="([^"]*)"/i)?.[1] || '').trim();
      const kodBanky = (attrs.match(/kodBanky="([^"]*)"/i)?.[1] || '').trim();
      if (cislo && kodBanky) {
        publishedAccounts.push(predcisli ? `${predcisli}-${cislo}/${kodBanky}` : `${cislo}/${kodBanky}`);
      }
    }
    // Non-standard / IBAN accounts
    const nonStdRegex = /<nestandardniUcet\b([^>]*)\/>/gi;
    while ((m = nonStdRegex.exec(xml)) !== null) {
      const attrs = m[1] || '';
      const cislo = (attrs.match(/cislo="([^"]*)"/i)?.[1] || '').trim();
      if (cislo) publishedAccounts.push(cislo);
    }

    const rawStatus = String(statusMatch?.[1] || '').toUpperCase();
    let status = 'NOT_FOUND';
    if (rawStatus === 'NE') status = 'RELIABLE';
    else if (rawStatus === 'ANO') status = 'UNRELIABLE';
    else if (rawStatus === 'NENALEZEN') status = 'NOT_FOUND';

    return {
      available: true,
      status,
      unreliableSince: sinceMatch?.[1] || '',
      taxOfficeCode: fuMatch?.[1] || '',
      publishedAccounts: Array.from(new Set(publishedAccounts)).slice(0, 30),
    };
  } catch (err) {
    return {
      available: false,
      status: 'ERROR',
      publishedAccounts: [],
      error: err instanceof Error ? err.message : 'Nepodařilo se spojit s ADIS MFČR',
    };
  }
}

async function queryEuVies(countryCode, vatNumber) {
  if (!EU_COUNTRIES.has(countryCode)) {
    return {
      available: false,
      valid: null,
      error: `Země ${countryCode} není v EU VIES.`,
    };
  }

  try {
    const resp = await fetch(
      'https://ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': 'SkladFaktura-Web/1.0',
        },
        body: JSON.stringify({ countryCode, vatNumber }),
        signal: AbortSignal.timeout(10000),
      }
    );

    if (!resp.ok) {
      return {
        available: false,
        valid: null,
        error: `EU VIES vrátil HTTP ${resp.status}`,
      };
    }

    const data = await resp.json();
    if (data.actionSucceed === false && data.errorWrappers?.length) {
      return {
        available: false,
        valid: null,
        error: data.errorWrappers[0]?.error || 'Služba VIES dočasně nedostupná',
      };
    }

    return {
      available: true,
      valid: Boolean(data.valid),
      name: String(data.name || '').trim() === '---' ? '' : String(data.name || '').trim(),
      address:
        String(data.address || '').trim() === '---'
          ? ''
          : String(data.address || '')
              .replace(/\s+/g, ' ')
              .trim(),
      requestDate: String(data.requestDate || '').slice(0, 10),
    };
  } catch (err) {
    return {
      available: false,
      valid: null,
      error: err instanceof Error ? err.message : 'Chyba spojení s EU VIES',
    };
  }
}

export async function handleVatCheckRequest(req, res) {
  const rawDic = String(req.query?.dic || req.body?.dic || '').trim();
  const bankAccount = String(req.query?.bankAccount || req.body?.bankAccount || '').trim();

  const parsed = normalizeDic(rawDic);
  if (!parsed) {
    res.status(400).json({
      error: 'Zadejte platné DIČ (např. CZ27082440, SK2020123456 nebo DE123456789).',
    });
    return;
  }

  const { countryCode, vatNumber, dic } = parsed;
  const isCzech = countryCode === 'CZ';

  let baseResult = vatCache.get(dic);
  if (!baseResult) {
    const [adis, vies] = await Promise.all([
      isCzech ? queryCzechAdis(dic) : Promise.resolve(undefined),
      queryEuVies(countryCode, vatNumber),
    ]);

    baseResult = {
      dic,
      countryCode,
      isCzech,
      checkedAt: new Date().toISOString(),
      ...(adis ? { adis } : {}),
      vies,
    };

    // Only cache if at least one registry returned an authoritative response
    if (adis?.available || vies?.available) {
      vatCache.set(dic, baseResult, TTL_VAT_CHECK_MS);
    }
  }

  // Evaluate optional bank account match against ADIS published accounts
  let responsePayload = baseResult;
  if (isCzech && baseResult.adis && bankAccount) {
    const targetNorm = normalizeBankAccountForCompare(bankAccount);
    const verified =
      targetNorm.length > 0 &&
      baseResult.adis.publishedAccounts.some(
        (acc) => normalizeBankAccountForCompare(acc) === targetNorm
      );
    responsePayload = {
      ...baseResult,
      adis: {
        ...baseResult.adis,
        accountVerified: verified,
      },
    };
  }

  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.json(responsePayload);
}
