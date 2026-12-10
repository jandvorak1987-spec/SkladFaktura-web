import type {
  BankTransaction,
  Expense,
  ExtractedDeliveryNote,
  ExtractedLineItem,
  InventoryItem,
  Invoice,
  ParsedBankTx,
} from '../types';
import { round2, toIsoDate } from './format';
import {
  extractCanonicalFlavorProfile,
  normalizeProductText,
  parseInventoryProductMeta,
} from './productUnification';

export type StatementFormat = 'ABO_GPC' | 'CSV' | 'MT940' | 'CAMT053' | 'GATEWAY_CSV' | 'AVIZO';

export interface StatementPreviewRow {
  transaction: ParsedBankTx;
  isDuplicate: boolean;
  matchedInvoice: Invoice | null;
  matchedExpense: Expense | null;
}

export interface StatementImportPreview {
  fileName: string;
  format: StatementFormat;
  rows: StatementPreviewRow[];
  totalParsed: number;
  duplicateCount: number;
  autoMatchedCount: number;
  autoMatchedExpensesCount: number;
  newTransactions: ParsedBankTx[];
}

export function extractVsFromMessage(message: string): string {
  if (!message) return '';
  const m = message.match(/(?:VS|VAR\.?\s*SYM\.?|FA(?:KTURA)?|\/VS)\s*[:#/-]?\s*(\d{4,10})/i);
  return m ? m[1] : '';
}

export function decodeBankFileBuffer(buffer: ArrayBuffer, fileName: string): string {
  const bytes = new Uint8Array(buffer);
  const lower = fileName.toLowerCase();
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  const looksAbo =
    lower.endsWith('.gpc') ||
    lower.endsWith('.abo') ||
    utf8
      .split(/\r?\n/)
      .slice(0, 5)
      .some((l) => l.startsWith('074') || l.startsWith('075'));

  if (looksAbo || utf8.includes('\uFFFD')) {
    try {
      return new TextDecoder('windows-1250').decode(bytes);
    } catch {
      return utf8;
    }
  }
  return utf8;
}

export function detectStatementFormat(raw: string, fileName: string): StatementFormat {
  const lower = fileName.toLowerCase();
  const trimmed = raw.trim();

  if (
    lower.endsWith('.xml') ||
    (trimmed.startsWith('<') &&
      (trimmed.includes('camt.053') || trimmed.includes('BkToCstmrStmt') || trimmed.includes('<Ntry>')))
  ) {
    return 'CAMT053';
  }
  if (
    lower.endsWith('.sta') ||
    lower.endsWith('.mt940') ||
    /(^|\r?\n):61:/.test(raw)
  ) {
    return 'MT940';
  }
  const hasAbo = raw
    .split(/\r?\n/)
    .some((l) => l.startsWith('075') && l.length >= 97);
  if (hasAbo || lower.endsWith('.gpc') || lower.endsWith('.abo')) {
    return 'ABO_GPC';
  }
  const firstLines = raw.split(/\r?\n/).slice(0, 5).join(' ').toLowerCase();
  if (
    firstLines.includes('stripe') ||
    firstLines.includes('comgate') ||
    firstLines.includes('gopay') ||
    (firstLines.includes('balance transaction') && firstLines.includes('net')) ||
    (firstLines.includes('refid') && firstLines.includes('merchant'))
  ) {
    return 'GATEWAY_CSV';
  }
  return 'CSV';
}

function normalizeDate(raw: string): string | null {
  const t = raw.trim();
  const iso = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
  const dot = t.match(/(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})/);
  if (dot) return `${dot[3]}-${dot[2].padStart(2, '0')}-${dot[1].padStart(2, '0')}`;
  const slash = t.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (slash) return `${slash[3]}-${slash[2].padStart(2, '0')}-${slash[1].padStart(2, '0')}`;
  return null;
}

function parseCzechAmount(raw: string): number | null {
  const cleaned = raw
    .replace(/\u00A0/g, '')
    .replace(/\s+/g, '')
    .replace(/CZK|Kč|EUR|USD|PLN/gi, '')
    .replace(',', '.');
  const num = Number(cleaned);
  return Number.isFinite(num) ? round2(num) : null;
}

/**
 * Parses standard Czech ABO/GPC (.gpc, .abo) bank statements (records 075, 078, 079).
 */
export function parseGpcStatement(raw: string): ParsedBankTx[] {
  const lines = raw.split(/\r?\n/).map((l) => l.replace(/\r$/, ''));
  const result: ParsedBankTx[] = [];
  let current: ParsedBankTx | null = null;
  let seq = 0;

  for (const line of lines) {
    if (line.startsWith('075') && line.length >= 97) {
      if (current) result.push(current);
      seq++;
      const counterAccRaw = line.slice(19, 35).replace(/^0+/, '');
      const docNum = line.slice(35, 48).trim() || `GPC-${seq}`;
      const amountHalere = Number(line.slice(48, 60)) || 0;
      const signCode = line.slice(60, 61); // 1 = debit, 2 = credit, 4 = debit storno, 5 = credit storno
      const isCredit = signCode === '2' || signCode === '5';
      const amount = round2((amountHalere / 100) * (isCredit ? 1 : -1));
      const vs = line.slice(61, 71).replace(/^0+/, '').replace(/\D/g, '');
      const bankCode = line.slice(73, 77).replace(/\D/g, '');
      const name = line.slice(97, 117).trim();
      const ddmmYY = line.slice(122, 128).trim();
      let dateIso = toIsoDate();
      if (/^\d{6}$/.test(ddmmYY)) {
        const dd = ddmmYY.slice(0, 2);
        const mm = ddmmYY.slice(2, 4);
        const yy = Number(ddmmYY.slice(4, 6));
        const yyyy = yy >= 70 ? 1900 + yy : 2000 + yy;
        dateIso = `${yyyy}-${mm}-${dd}`;
      }

      current = {
        externalId: `GPC-${docNum}-${dateIso}-${amountHalere}`.slice(0, 100),
        date: dateIso,
        amount,
        currency: 'CZK',
        variableSymbol: vs.slice(0, 30),
        counterpartyName: name.slice(0, 200),
        counterpartyAccount: (counterAccRaw && bankCode ? `${counterAccRaw}/${bankCode}` : counterAccRaw).slice(0, 60),
        message: '',
        source: 'GPC_IMPORT',
      };
    } else if ((line.startsWith('078') || line.startsWith('079')) && current) {
      const avText = line.slice(3).trim();
      if (avText) {
        current.message = [current.message, avText].filter(Boolean).join(' ').slice(0, 300);
        if (!current.variableSymbol) {
          current.variableSymbol = extractVsFromMessage(current.message).slice(0, 30);
        }
      }
    }
  }
  if (current) result.push(current);
  return result;
}

/**
 * Parses SWIFT MT940 (.sta, .mt940) bank statements (ČSOB, KB, ČS, RB, Moneta, UniCredit).
 */
export function parseMt940Statement(raw: string): ParsedBankTx[] {
  const lines = raw.split(/\r?\n/);
  const result: ParsedBankTx[] = [];
  let currency = 'CZK';
  let current: ParsedBankTx | null = null;
  let seq = 0;

  for (const line of lines) {
    if (line.startsWith(':60F:') || line.startsWith(':60M:')) {
      const curMatch = line.match(/[CD]\d{6}([A-Z]{3})/);
      if (curMatch) currency = curMatch[1];
    } else if (line.startsWith(':61:')) {
      if (current) result.push(current);
      seq++;
      const body = line.slice(4).trim();
      // Format: YYMMDD[MMDD](C|D|RC|RD)[alpha]AmountN...
      const m = body.match(/^(\d{2})(\d{2})(\d{2})(?:\d{4})?(R?[CD])[A-Z]?([\d,]+)/);
      if (!m) {
        current = null;
        continue;
      }
      const yyyy = Number(m[1]) >= 70 ? 1900 + Number(m[1]) : 2000 + Number(m[1]);
      const dateIso = `${yyyy}-${m[2]}-${m[3]}`;
      const isCredit = m[4] === 'C' || m[4] === 'RD';
      const val = Number(m[5].replace(',', '.')) || 0;
      const amount = round2(val * (isCredit ? 1 : -1));
      const refTail = body.slice(m[0].length).trim();

      current = {
        externalId: `MT940-${dateIso}-${Math.round(Math.abs(amount) * 100)}-${seq}`.slice(0, 100),
        date: dateIso,
        amount,
        currency,
        variableSymbol: extractVsFromMessage(refTail).slice(0, 30),
        counterpartyName: '',
        counterpartyAccount: '',
        message: '[MT940]',
        source: 'CSV_IMPORT',
      };
    } else if (line.startsWith(':86:') && current) {
      const info = line.slice(4).trim();
      const vsMatch = info.match(/(?:\/VS|\?2[0-9]VS|VS[:=\s]*)(\d{1,10})/i);
      if (vsMatch && !current.variableSymbol) {
        current.variableSymbol = vsMatch[1].replace(/^0+/, '').slice(0, 30);
      }
      const nameMatch = info.match(/\?32([^?]+)/) || info.match(/\/NAME\/([^/]+)/i);
      if (nameMatch) current.counterpartyName = nameMatch[1].trim().slice(0, 200);
      const accMatch = info.match(/\?31([^?]+)/) || info.match(/\/BENM\/([^/]+)/i);
      if (accMatch) current.counterpartyAccount = accMatch[1].trim().slice(0, 60);
      current.message = `[MT940] ${info.replace(/\?\d{2}/g, ' ').replace(/\s+/g, ' ').trim()}`.slice(0, 300);
      if (!current.variableSymbol) {
        current.variableSymbol = extractVsFromMessage(current.message).slice(0, 30);
      }
    } else if (current && !line.startsWith(':') && line.trim()) {
      const extra = line.trim();
      current.message = `${current.message} ${extra}`.trim().slice(0, 300);
      if (!current.variableSymbol) {
        current.variableSymbol = extractVsFromMessage(current.message).slice(0, 30);
      }
    }
  }
  if (current) result.push(current);
  return result;
}

/**
 * Parses ISO 20022 CAMT.053 XML bank statements (ČS, KB, ČSOB, RB, Moneta, Revolut Business, Air Bank).
 */
export function parseCamt053Statement(raw: string): ParsedBankTx[] {
  if (typeof DOMParser === 'undefined') return [];
  const parser = new DOMParser();
  const doc = parser.parseFromString(raw, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length > 0) return [];

  const getTxt = (el: Element | null, tag: string) => {
    if (!el) return '';
    const node = el.getElementsByTagNameNS('*', tag)[0];
    return (node?.textContent || '').trim();
  };

  const entries = Array.from(doc.getElementsByTagNameNS('*', 'Ntry'));
  const txs: ParsedBankTx[] = [];

  entries.forEach((ntry, idx) => {
    const amtEl = ntry.getElementsByTagNameNS('*', 'Amt')[0];
    const amtVal = Number((amtEl?.textContent || '').replace(',', '.'));
    if (!Number.isFinite(amtVal)) return;
    const currency = (amtEl?.getAttribute('Ccy') || 'CZK').toUpperCase().slice(0, 10);
    const cdtDbt = getTxt(ntry, 'CdtDbtInd').toUpperCase();
    const amount = round2(amtVal * (cdtDbt === 'DBIT' ? -1 : 1));

    const bookDt = ntry.getElementsByTagNameNS('*', 'BookgDt')[0];
    const valDt = ntry.getElementsByTagNameNS('*', 'ValDt')[0];
    const rawDate =
      getTxt(bookDt, 'Dt') ||
      getTxt(bookDt, 'DtTm').slice(0, 10) ||
      getTxt(valDt, 'Dt') ||
      toIsoDate();
    const dateIso = normalizeDate(rawDate) || toIsoDate();

    const refId =
      getTxt(ntry, 'AcctSvcrRef') ||
      getTxt(ntry, 'NtryRef') ||
      `CAMT-${dateIso}-${Math.round(Math.abs(amount) * 100)}-${idx}`;

    const txDtls = ntry.getElementsByTagNameNS('*', 'TxDtls')[0] || ntry;
    const rltdPties = txDtls.getElementsByTagNameNS('*', 'RltdPties')[0];
    const partyNode =
      cdtDbt === 'DBIT'
        ? rltdPties?.getElementsByTagNameNS('*', 'Cdtr')[0]
        : rltdPties?.getElementsByTagNameNS('*', 'Dbtr')[0];
    const acctNode =
      cdtDbt === 'DBIT'
        ? rltdPties?.getElementsByTagNameNS('*', 'CdtrAcct')[0]
        : rltdPties?.getElementsByTagNameNS('*', 'DbtrAcct')[0];

    const counterpartyName = getTxt(partyNode || null, 'Nm') || getTxt(rltdPties || null, 'Nm');
    const counterpartyAccount =
      getTxt(acctNode || null, 'IBAN') || getTxt(acctNode || null, 'Id');

    const endToEndId = getTxt(txDtls, 'EndToEndId');
    const ustrd = getTxt(txDtls, 'Ustrd') || getTxt(ntry, 'AddtlNtryInf');
    const vsFromEndToEnd = endToEndId.match(/\/VS(\d{1,10})/i)?.[1] || '';
    const vs = (vsFromEndToEnd || extractVsFromMessage(`${endToEndId} ${ustrd}`)).slice(0, 30);

    txs.push({
      externalId: `CAMT-${refId}`.slice(0, 100),
      date: dateIso,
      amount,
      currency,
      variableSymbol: vs,
      counterpartyName: counterpartyName.slice(0, 200),
      counterpartyAccount: counterpartyAccount.slice(0, 60),
      message: `[CAMT.053] ${ustrd || endToEndId}`.trim().slice(0, 300),
      source: 'CSV_IMPORT',
    });
  });

  return txs;
}

/**
 * Parses Czech bank e-mail notification texts (Avíza z ČSOB, KB, ČS, RB, Moneta, Air Bank, Creditas, Fio).
 */
export function parseBankAvizoText(rawText: string): ParsedBankTx[] {
  const blocks = rawText
    .split(/(?:\r?\n\s*---+\s*\r?\n|\r?\n{3,})/)
    .map((b) => b.trim())
    .filter((b) => b.length >= 15);

  const txs: ParsedBankTx[] = [];
  blocks.forEach((block, idx) => {
    const amountMatch =
      block.match(/(?:částka|castka|objem|suma|připsáno|pripsano|odepsáno|odepsano|platba)\s*[:=]?\s*([+-]?\s*\d[\d\s\u00A0]*(?:[.,]\d{1,2})?)\s*(CZK|Kč|EUR|USD|PLN)?/i) ||
      block.match(/([+-]\s*\d[\d\s\u00A0]*(?:[.,]\d{1,2})?)\s*(CZK|Kč|EUR|USD)/i);
    if (!amountMatch) return;

    let amount = parseCzechAmount(amountMatch[1]);
    if (amount === null || amount === 0) return;

    const lowerBlock = block.toLowerCase();
    const explicitlyOutgoing =
      /odeps[aá]n|odchoz[ií]|z\s+va[sš]eho\s+[uú][cč]tu|platba\s+kartou|v[yý]daj/.test(lowerBlock) &&
      !/p[rř][ií]choz[ií]|p[rř]ips[aá]n/.test(lowerBlock);
    if (explicitlyOutgoing && amount > 0) {
      amount = -amount;
    }

    const currencyRaw = (amountMatch[2] || 'CZK').toUpperCase();
    const currency = currencyRaw === 'KČ' ? 'CZK' : currencyRaw;

    const dateMatch =
      block.match(/(\d{4}-\d{2}-\d{2})/) ||
      block.match(/(\d{1,2}\.\s*\d{1,2}\.\s*\d{4})/);
    const dateIso = (dateMatch && normalizeDate(dateMatch[1])) || toIsoDate();

    const vsMatch =
      block.match(/(?:variabiln[ií]\s*symbol|var\.?\s*sym\.?|VS)\s*[:=#-]?\s*(\d{1,10})/i);
    const vs = (vsMatch?.[1] || extractVsFromMessage(block)).replace(/^0+/, '').slice(0, 30);

    const accMatch = block.match(/(?:proti[uú][cč]et|[cč][ií]slo\s+[uú][cč]tu\s+pl[aá]tce|[uú][cč]et\s+protistrany)\s*[:=]?\s*([\d-]+\/\d{4}|[A-Z]{2}\d{10,30})/i);
    const nameMatch = block.match(/(?:pl[aá]tce|protistrana|n[aá]zev\s+proti[uú][cč]tu|p[rř][ií]jemce|odes[ií]latel)\s*[:=]?\s*([^\r\n]{2,120})/i);
    const msgMatch = block.match(/(?:zpr[aá]va\s*(?:pro\s*p[rř][ií]jemce)?|pozn[aá]mka|popis)\s*[:=]?\s*([^\r\n]{2,200})/i);

    txs.push({
      externalId: `AVIZO-${dateIso}-${Math.round(Math.abs(amount) * 100)}-${vs || idx}`.slice(0, 100),
      date: dateIso,
      amount,
      currency,
      variableSymbol: vs,
      counterpartyName: (nameMatch?.[1] || '').trim().slice(0, 200),
      counterpartyAccount: (accMatch?.[1] || '').trim().slice(0, 60),
      message: `[Avízo] ${(msgMatch?.[1] || '').trim()}`.trim().slice(0, 300),
      source: 'MANUAL',
    });
  });

  return txs;
}

function splitCsvLine(line: string, sep: string): string[] {
  const cols: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === sep && !inQuotes) {
      cols.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cols.push(cur.trim());
  return cols;
}

/**
 * Universal Czech Bank & Payment Gateway (Stripe, Comgate, GoPay) CSV parser
 * supporting Fio, ČS, KB, ČSOB, Air Bank, Raiffeisenbank, Moneta, Stripe, Comgate, GoPay.
 */
export function parseCsvStatement(raw: string, gatewayMode = false): ParsedBankTx[] {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length < 2) return [];

  let headerIdx = -1;
  let sep = ';';
  let headers: string[] = [];

  for (let i = 0; i < Math.min(25, lines.length); i++) {
    const candidateSep = lines[i].includes(';') ? ';' : lines[i].includes('\t') ? '\t' : ',';
    const cols = splitCsvLine(lines[i], candidateSep).map((c) => c.toLowerCase());
    const hasDate = cols.some(
      (c) => c.includes('datum') || c.includes('date') || c.includes('created') || c.includes('čas')
    );
    const hasAmount = cols.some(
      (c) =>
        c.includes('objem') ||
        c.includes('částka') ||
        c.includes('castka') ||
        c.includes('amount') ||
        c.includes('net') ||
        c.includes('cena')
    );
    if (hasDate && hasAmount) {
      headerIdx = i;
      sep = candidateSep;
      headers = cols;
      break;
    }
  }

  if (headerIdx === -1) return [];

  const findCol = (patterns: string[]) =>
    headers.findIndex((h) => patterns.some((p) => h.includes(p)));

  const idxDate = findCol(['datum', 'created', 'date', 'čas']);
  const idxAmount = findCol(
    gatewayMode
      ? ['net', 'amount', 'částka', 'castka', 'objem', 'cena']
      : ['objem', 'částka', 'castka', 'amount', 'net']
  );
  const idxCurrency = findCol(['měna', 'mena', 'currency']);
  const idxVs = findCol(['vs', 'variabilní', 'variabilni', 'variable', 'refid', 'order', 'objedn']);
  const idxCounterName = findCol([
    'název protiúčtu',
    'nazev protiuctu',
    'protiúčet název',
    'plátce',
    'platce',
    'příjemce',
    'counterparty',
    'customer',
    'e-mail',
    'email',
  ]);
  const idxCounterAcc = findCol(['protiúčet', 'protiucet', 'číslo účtu', 'account']);
  const idxMsg = findCol([
    'zpráva',
    'zprava',
    'poznámka',
    'poznamka',
    'popis',
    'description',
    'message',
    'komentář',
  ]);
  const idxId = findCol(['id pohybu', 'id transakce', 'identifikace', 'transaction id', 'reference', 'id']);

  const txs: ParsedBankTx[] = [];
  for (let r = headerIdx + 1; r < lines.length; r++) {
    const cols = splitCsvLine(lines[r], sep);
    const dateIso = idxDate >= 0 ? normalizeDate(cols[idxDate] || '') : null;
    const amount = idxAmount >= 0 ? parseCzechAmount(cols[idxAmount] || '') : null;
    if (!dateIso || amount === null) continue;

    const rawMsg = idxMsg >= 0 ? (cols[idxMsg] || '').slice(0, 270) : '';
    const msg = gatewayMode ? `[Brána] ${rawMsg}`.trim().slice(0, 300) : rawMsg;
    const vsRaw = idxVs >= 0 ? (cols[idxVs] || '').replace(/\D/g, '') : '';
    const vs = (vsRaw || extractVsFromMessage(rawMsg)).slice(0, 30);
    const prefix = gatewayMode ? 'GW' : 'CSV';
    const extId =
      (idxId >= 0 && cols[idxId] ? `${prefix}-${cols[idxId]}` : `${prefix}-${dateIso}-${amount}-${vs}-${r}`).slice(
        0,
        100
      );

    txs.push({
      externalId: extId,
      date: dateIso,
      amount,
      currency: (idxCurrency >= 0 && cols[idxCurrency] ? cols[idxCurrency] : 'CZK')
        .toUpperCase()
        .slice(0, 10),
      variableSymbol: vs,
      counterpartyName: (idxCounterName >= 0 ? cols[idxCounterName] || '' : '').slice(0, 200),
      counterpartyAccount: (idxCounterAcc >= 0 ? cols[idxCounterAcc] || '' : '').slice(0, 60),
      message: msg,
      source: 'CSV_IMPORT',
    });
  }
  return txs;
}

export function findBestMatchingInvoice(
  tx: ParsedBankTx,
  unpaidInvoices: Invoice[]
): Invoice | null {
  if (tx.amount <= 0) return null;
  const txVs = tx.variableSymbol.replace(/^0+/, '').replace(/\D/g, '');
  if (!txVs) return null;

  const byVs = unpaidInvoices.filter((inv) => {
    const invVs = inv.variableSymbol.replace(/^0+/, '').replace(/\D/g, '');
    const invNumDigits = inv.invoiceNumber.replace(/^0+/, '').replace(/\D/g, '');
    return invVs === txVs || invNumDigits === txVs;
  });
  if (byVs.length === 0) return null;

  const exact = byVs.find((inv) => {
    const remaining = round2(Math.max(0, inv.totalWithVat - inv.paidAmount));
    return Math.abs(remaining - tx.amount) <= 1.0;
  });
  return exact || byVs[0];
}

export function findBestMatchingExpense(
  tx: ParsedBankTx,
  unpaidExpenses: Expense[]
): Expense | null {
  if (tx.amount >= 0) return null;
  const absAmt = Math.abs(tx.amount);
  const txVs = tx.variableSymbol.replace(/^0+/, '').replace(/\D/g, '');

  if (txVs) {
    const byVs = unpaidExpenses.filter((exp) => {
      const expVs = (exp.variableSymbol || '').replace(/^0+/, '').replace(/\D/g, '');
      const expNum = (exp.documentNumber || '').replace(/^0+/, '').replace(/\D/g, '');
      return expVs === txVs || (expNum.length >= 4 && expNum === txVs);
    });
    if (byVs.length > 0) {
      const exact = byVs.find((exp) => Math.abs(exp.totalWithVat - absAmt) <= 1.5);
      return exact || byVs[0];
    }
  }
  return null;
}

export function buildStatementImportPreview(params: {
  rawContent: string;
  fileName: string;
  companyId: string;
  existingTransactions: BankTransaction[];
  unpaidCompanyInvoices: Invoice[];
  unpaidCompanyExpenses?: Expense[];
  forceFormat?: StatementFormat;
}): StatementImportPreview {
  const {
    rawContent,
    fileName,
    companyId,
    existingTransactions,
    unpaidCompanyInvoices,
    unpaidCompanyExpenses = [],
    forceFormat,
  } = params;
  const format = forceFormat || detectStatementFormat(rawContent, fileName);
  const parsed =
    format === 'ABO_GPC'
      ? parseGpcStatement(rawContent)
      : format === 'MT940'
        ? parseMt940Statement(rawContent)
        : format === 'CAMT053'
          ? parseCamt053Statement(rawContent)
          : format === 'AVIZO'
            ? parseBankAvizoText(rawContent)
            : format === 'GATEWAY_CSV'
              ? parseCsvStatement(rawContent, true)
              : parseCsvStatement(rawContent, false);

  const existingIds = new Set(
    existingTransactions.filter((t) => t.companyId === companyId).map((t) => t.externalId)
  );

  // O(1) Map lookup by normalized VS and invoice number digits
  const invoicesByVs = new Map<string, Invoice[]>();
  const addKey = (key: string, inv: Invoice) => {
    if (!key) return;
    const list = invoicesByVs.get(key);
    if (list) list.push(inv);
    else invoicesByVs.set(key, [inv]);
  };
  for (const inv of unpaidCompanyInvoices) {
    const invVs = inv.variableSymbol.replace(/^0+/, '').replace(/\D/g, '');
    const invNumDigits = inv.invoiceNumber.replace(/^0+/, '').replace(/\D/g, '');
    addKey(invVs, inv);
    if (invNumDigits && invNumDigits !== invVs) {
      addKey(invNumDigits, inv);
    }
  }

  const expensesByVs = new Map<string, Expense[]>();
  const addExpKey = (key: string, exp: Expense) => {
    if (!key) return;
    const list = expensesByVs.get(key);
    if (list) list.push(exp);
    else expensesByVs.set(key, [exp]);
  };
  for (const exp of unpaidCompanyExpenses) {
    const expVs = (exp.variableSymbol || '').replace(/^0+/, '').replace(/\D/g, '');
    const expNum = (exp.documentNumber || '').replace(/^0+/, '').replace(/\D/g, '');
    addExpKey(expVs, exp);
    if (expNum.length >= 4 && expNum !== expVs) addExpKey(expNum, exp);
  }

  const claimedInvoiceIds = new Set<string>();
  const claimedExpenseIds = new Set<string>();

  const rows: StatementPreviewRow[] = parsed.map((tx) => {
    const isDuplicate = existingIds.has(tx.externalId);
    let matchedInvoice: Invoice | null = null;
    let matchedExpense: Expense | null = null;

    if (!isDuplicate) {
      const txVs = tx.variableSymbol.replace(/^0+/, '').replace(/\D/g, '');
      if (tx.amount > 0 && txVs) {
        const bucket = invoicesByVs.get(txVs);
        if (bucket && bucket.length > 0) {
          const available = bucket.filter((inv) => !claimedInvoiceIds.has(inv.id));
          if (available.length > 0) {
            matchedInvoice =
              available.find((inv) => {
                const remaining = round2(Math.max(0, inv.totalWithVat - inv.paidAmount));
                return Math.abs(remaining - tx.amount) <= 1.0;
              }) || available[0];
            claimedInvoiceIds.add(matchedInvoice.id);
          }
        }
      } else if (tx.amount < 0 && txVs) {
        const bucket = expensesByVs.get(txVs);
        if (bucket && bucket.length > 0) {
          const available = bucket.filter((exp) => !claimedExpenseIds.has(exp.id));
          if (available.length > 0) {
            const absAmt = Math.abs(tx.amount);
            matchedExpense =
              available.find((exp) => Math.abs(exp.totalWithVat - absAmt) <= 1.5) || available[0];
            claimedExpenseIds.add(matchedExpense.id);
          }
        }
      }
    }

    return { transaction: tx, isDuplicate, matchedInvoice, matchedExpense };
  });

  return {
    fileName,
    format,
    rows,
    totalParsed: rows.length,
    duplicateCount: rows.filter((r) => r.isDuplicate).length,
    autoMatchedCount: rows.filter((r) => !r.isDuplicate && r.matchedInvoice !== null).length,
    autoMatchedExpensesCount: rows.filter((r) => !r.isDuplicate && r.matchedExpense !== null).length,
    newTransactions: rows.filter((r) => !r.isDuplicate).map((r) => r.transaction),
  };
}

/**
 * Returns true if a line represents a statutory recycling fee / PHE contribution
 * (elektrozařízení, baterie, zpětný odběr, WEEE) that must NEVER be added to stock.
 */
export function isNonStockRecyclingFee(name: string, sku = ''): boolean {
  const normName = String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

  if (normName) {
    if (
      /recyklacni\s*(poplatek|prispevek|priplatek|popl\.?|prisp\.?)/.test(normName) ||
      /\brec\.?\s*(poplatek|prispevek|popl\.?|prisp\.?)\b/.test(normName) ||
      /\b(poplatek|prispevek|priplatek)\s+(za|na|k)\s+recyklac/.test(normName) ||
      /^\s*recyklac(e|ni)\b/.test(normName) ||
      /\brecyklac(e|ni)\s+(elektro|bater|zariz|odpad)/.test(normName) ||
      /\b(recycling|weee)\s*(fee|charge|contribution|levy)\b/.test(normName) ||
      /\b(eko|eco)\s*[- ]?(poplatek|prispevek)\b/.test(normName) ||
      /\b(elektroodpad|zpetny\s+odber|historick\w*\s+elektrozariz)/.test(normName) ||
      /^\s*phe(\s*[-–:/(].*)?$/.test(normName) ||
      /\bphe\b.*\b(poplatek|prispevek|recykl|elektro|bater)/.test(normName) ||
      /\b(poplatek|prispevek)\b.*\bphe\b/.test(normName) ||
      /\b(asekol|elektrowin|retela|ecobat|rema\s+system)\b/.test(normName)
    ) {
      return true;
    }
  }

  const normSku = String(sku || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');

  if (
    normSku === 'phe' ||
    normSku === 'weee' ||
    normSku === 'recyklace' ||
    normSku.startsWith('recyklacnipopl') ||
    normSku.startsWith('recpopl') ||
    normSku.startsWith('ekopopl')
  ) {
    return true;
  }

  return false;
}

/**
 * Local CSV/TSV parser for Smart Stock-In (mirrors AiStockImportService.parseCsvQuickly).
 */
export function parseQuickStockCsv(rawCsv: string): ExtractedDeliveryNote {
  const lines = rawCsv
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const items: ExtractedLineItem[] = [];

  lines.forEach((line, idx) => {
    const sep = line.includes(';') ? ';' : line.includes('\t') ? '\t' : ',';
    const cols = splitCsvLine(line, sep);
    const first = (cols[0] || '').toLowerCase();
    if (idx === 0 && (first.includes('sku') || first.includes('kód') || first.includes('název'))) {
      return;
    }
    if (cols.length >= 2) {
      const sku = (cols[0] || `IMP-${idx + 1}`).slice(0, 64);
      const name = (cols[1] || sku).slice(0, 200);
      if (isNonStockRecyclingFee(name, sku)) {
        return;
      }
      const quantity = Math.max(0.01, Number((cols[2] || '1').replace(',', '.')) || 1);
      const unit = (cols[3] || 'ks').slice(0, 20);
      const purchasePrice = Math.max(0, round2(Number((cols[4] || '0').replace(',', '.')) || 0));
      const vatRaw = Number(cols[5] ?? 21);
      const vatRate = vatRaw === 0 || vatRaw === 12 || vatRaw === 21 ? vatRaw : 21;
      items.push({
        id: `csv_${Date.now()}_${idx}`,
        sku,
        name,
        ean: '',
        quantity,
        unit,
        purchasePrice,
        suggestedSalePrice: purchasePrice > 0 ? round2(purchasePrice * 1.25) : 0,
        vatRate,
        selected: true,
      });
    }
  });

  return {
    supplierName: 'Hromadný CSV import',
    supplierIco: '',
    documentNumber: `CSV-${Date.now() % 100000}`,
    documentType: 'CSV Import',
    items,
  };
}

export function normalizeMatchKey(value: string): string {
  return (value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function normalizeSkuKey(value: string): string {
  return (value || '')
    .trim()
    .toLowerCase()
    .replace(/[\s\-_./]+/g, '');
}

export function isSyntheticSku(sku: string): boolean {
  const s = (sku || '').trim();
  if (!s) return true;
  return /^(sku|ai|imp|isdoc|poh|loc|item|pol)[-_ ]?\d{1,6}$/i.test(s);
}

export function areNamesCompatible(nameA: string, nameB: string, notesB?: string): boolean {
  const a = normalizeMatchKey(nameA);
  const b = normalizeMatchKey(nameB);
  if (!a || !b) return false;
  if (a === b) return true;
  if (tokensEqualSet(a, b)) return true;

  if (notesB) {
    const metaB = parseInventoryProductMeta(notesB);
    const normA = normalizeProductText(nameA);
    if (metaB.aliases.some((alias) => normalizeProductText(alias) === normA)) {
      return true;
    }
    const sigA = extractCanonicalFlavorProfile(nameA).strictSignature;
    const sigB = extractCanonicalFlavorProfile(nameB, metaB.flavor || undefined).strictSignature;
    if (sigA && sigB && sigA === sigB) return true;
  } else {
    const sigA = extractCanonicalFlavorProfile(nameA).strictSignature;
    const sigB = extractCanonicalFlavorProfile(nameB).strictSignature;
    if (sigA && sigB && sigA === sigB) return true;
  }

  return false;
}

export function generateUniqueSku(name: string, takenSkus: Set<string>): string {
  const norm = normalizeMatchKey(name);
  const words = norm.split(' ').filter(Boolean);
  const prefix =
    words
      .slice(0, 3)
      .map((w) => w.slice(0, 3).toUpperCase())
      .join('-') || 'POL';
  const baseStamp = (Date.now() % 100000).toString(36).toUpperCase();
  for (let attempt = 0; attempt < 200; attempt++) {
    const suffix = attempt === 0 ? baseStamp : `${baseStamp}${attempt}`;
    const candidate = `${prefix}-${suffix}`.slice(0, 48);
    if (!takenSkus.has(normalizeSkuKey(candidate))) {
      takenSkus.add(normalizeSkuKey(candidate));
      return candidate;
    }
  }
  const fallback = `POL-${Date.now()}-${Math.floor(Math.random() * 1000)}`.slice(0, 48);
  takenSkus.add(normalizeSkuKey(fallback));
  return fallback;
}

function canonicalTokenKey(normalized: string): string {
  const tokens = normalized.split(' ').filter((w) => w.length >= 1);
  if (tokens.length < 2) return '';
  return [...tokens].sort().join('\0');
}

function tokensEqualSet(a: string, b: string): boolean {
  const ka = canonicalTokenKey(a);
  if (!ka) return false;
  return ka === canonicalTokenKey(b);
}

export interface InventoryLookupIndex {
  byEan: Map<string, InventoryItem>;
  bySku: Map<string, InventoryItem[]>;
  byExactName: Map<string, InventoryItem>;
  byAlias: Map<string, InventoryItem>;
  bySortedTokens: Map<string, InventoryItem>;
  byFlavorSignature: Map<string, InventoryItem[]>;
}

/**
 * Pre-indexes warehouse inventory into O(1) Maps so matching N imported lines against M stock items
 * runs in O(N + M) instead of O(N * M) nested .find() loops.
 * Supports EAN, real SKU, exact name, stored supplier aliases ([Aliasy: ...]), token-set, and
 * CZ/EN canonical brand+strength+flavor unification.
 */
export function buildInventoryLookupIndex(candidates: InventoryItem[]): InventoryLookupIndex {
  const byEan = new Map<string, InventoryItem>();
  const bySku = new Map<string, InventoryItem[]>();
  const byExactName = new Map<string, InventoryItem>();
  const byAlias = new Map<string, InventoryItem>();
  const bySortedTokens = new Map<string, InventoryItem>();
  const byFlavorSignature = new Map<string, InventoryItem[]>();

  for (const item of candidates) {
    const eanClean = (item.ean || '').replace(/\D/g, '');
    if (eanClean.length >= 8 && !byEan.has(eanClean)) {
      byEan.set(eanClean, item);
    }

    if (!isSyntheticSku(item.sku)) {
      const skuKey = normalizeSkuKey(item.sku);
      if (skuKey.length >= 2) {
        const list = bySku.get(skuKey);
        if (list) list.push(item);
        else bySku.set(skuKey, [item]);
      }
    }

    const nameKey = normalizeMatchKey(item.name);
    if (nameKey.length >= 2) {
      if (!byExactName.has(nameKey)) {
        byExactName.set(nameKey, item);
      }
      const tokenSig = canonicalTokenKey(nameKey);
      if (tokenSig && !bySortedTokens.has(tokenSig)) {
        bySortedTokens.set(tokenSig, item);
      }
    }

    const meta = parseInventoryProductMeta(item.notes);
    for (const alias of meta.aliases) {
      const aliasKey = normalizeProductText(alias);
      if (aliasKey.length >= 2 && !byAlias.has(aliasKey)) {
        byAlias.set(aliasKey, item);
      }
      const aliasMatchKey = normalizeMatchKey(alias);
      if (aliasMatchKey.length >= 2 && !byAlias.has(aliasMatchKey)) {
        byAlias.set(aliasMatchKey, item);
      }
    }

    const flavorSig = extractCanonicalFlavorProfile(item.name, meta.flavor || undefined).strictSignature;
    if (flavorSig) {
      const bucket = byFlavorSignature.get(flavorSig);
      if (bucket) bucket.push(item);
      else byFlavorSignature.set(flavorSig, [item]);
    }
  }

  return { byEan, bySku, byExactName, byAlias, bySortedTokens, byFlavorSignature };
}

export function findMatchingInventoryItemInIndex(
  line: Pick<ExtractedLineItem, 'ean' | 'sku' | 'name'>,
  index: InventoryLookupIndex
): InventoryItem | null {
  const eanClean = (line.ean || '').replace(/\D/g, '');
  if (eanClean.length >= 8) {
    const byEan = index.byEan.get(eanClean);
    if (byEan) return byEan;
  }

  const nameKey = normalizeMatchKey(line.name);

  // Never match by auto-generated placeholder SKUs like SKU-001..SKU-008, AI-1234, IMP-1
  if (!isSyntheticSku(line.sku)) {
    const skuKey = normalizeSkuKey(line.sku);
    if (skuKey.length >= 2) {
      const skuBucket = index.bySku.get(skuKey);
      if (skuBucket) {
        for (const cand of skuBucket) {
          if (nameKey.length >= 2 && normalizeMatchKey(cand.name).length >= 2) {
            if (areNamesCompatible(cand.name, line.name, cand.notes)) return cand;
          } else {
            return cand;
          }
        }
      }
    }
  }

  if (nameKey.length >= 2) {
    const byExact = index.byExactName.get(nameKey);
    if (byExact) return byExact;

    // Explicit learned supplier alias match
    const prodNorm = normalizeProductText(line.name);
    const byAlias = index.byAlias.get(prodNorm) || index.byAlias.get(nameKey);
    if (byAlias) return byAlias;

    const tokenSig = canonicalTokenKey(nameKey);
    if (tokenSig) {
      const byTokens = index.bySortedTokens.get(tokenSig);
      if (byTokens) return byTokens;
    }

    // Canonical CZ/EN brand + strength + flavor signature match (only when unambiguous)
    const flavorSig = extractCanonicalFlavorProfile(line.name).strictSignature;
    if (flavorSig) {
      const bucket = index.byFlavorSignature.get(flavorSig);
      if (bucket && bucket.length === 1) {
        return bucket[0];
      }
    }
  }

  return null;
}

export function findMatchingInventoryItem(
  line: Pick<ExtractedLineItem, 'ean' | 'sku' | 'name'>,
  candidatesOrIndex: InventoryItem[] | InventoryLookupIndex
): InventoryItem | null {
  const index = Array.isArray(candidatesOrIndex)
    ? buildInventoryLookupIndex(candidatesOrIndex)
    : candidatesOrIndex;
  return findMatchingInventoryItemInIndex(line, index);
}

export function matchExtractedToInventory(
  note: ExtractedDeliveryNote,
  inventory: InventoryItem[],
  warehouseId: string
): ExtractedDeliveryNote {
  const inventoryById = new Map<string, InventoryItem>();
  const whItems: InventoryItem[] = [];
  const otherWhItems: InventoryItem[] = [];

  for (const item of inventory) {
    inventoryById.set(item.id, item);
    if (item.warehouseId === warehouseId) {
      whItems.push(item);
    } else {
      otherWhItems.push(item);
    }
  }

  const whIndex = buildInventoryLookupIndex(whItems);
  const otherWhIndex = buildInventoryLookupIndex(otherWhItems);

  return {
    ...note,
    items: note.items.map((line) => {
      if (line.manualMatchLock) {
        const pinned = line.matchedInventoryId
          ? inventoryById.get(line.matchedInventoryId) || null
          : null;
        return {
          ...line,
          matchedInventoryId: pinned?.id || null,
          matchedItemName: pinned?.name || null,
          matchedOtherWarehouseId: null,
        };
      }

      const matched = findMatchingInventoryItemInIndex(line, whIndex);
      if (matched) {
        return {
          ...line,
          matchedInventoryId: matched.id,
          matchedItemName: matched.name,
          matchedOtherWarehouseId: null,
        };
      }

      const otherMatch = findMatchingInventoryItemInIndex(line, otherWhIndex);
      return {
        ...line,
        matchedInventoryId: null,
        matchedItemName: null,
        matchedOtherWarehouseId: otherMatch?.warehouseId || null,
      };
    }),
  };
}

