/**
 * Deterministické ID dokladu podle čísla: `inv_{companyId}_{klíč čísla}`.
 *
 * Unikátnost čísla v rámci firmy se tak hlídá samotným ID dokumentu v kolekci
 * `workspaces/{ws}/invoices` – bez nové kolekce a bez změny firestore.rules
 * (ID musí splňovat isValidId: `[a-zA-Z0-9_-]`, 1–128 znaků).
 *
 * Všechny typy dokladů (faktura, záloha, nabídka, dobropis, prodejka) sdílejí jeden prostor
 * čísel firmy – stejně jako findDuplicateInvoiceNumber a computeNextSequentialInvoiceNumber –
 * proto typ dokladu v ID není.
 *
 * Klíč čísla: oříznuté číslo malými písmeny; `[a-z0-9-]` zůstává, ostatní znaky (včetně `_`)
 * se kódují jako `_` + 4 hex číslice kódové jednotky UTF-16 (prosté kódování). Když by ID
 * přesáhlo 128 znaků, klíč se zkrátí a doplní `_h` + hash celého klíče; `_h` se v běžném
 * kódování nevyskytne (h není hex číslice), takže se zkrácené klíče nekříží s běžnými.
 *
 * Modul nesmí importovat Firebase – testuje se přes `node --test`.
 */

export const INVOICE_DOC_ID_MAX_LENGTH = 128;
const ID_PREFIX = 'inv_';
const SAFE_COMPANY_ID = /^[a-zA-Z0-9_-]+$/;

export function normalizeInvoiceNumber(invoiceNumber: string): string {
  return (invoiceNumber || '').trim().toLowerCase();
}

export function invoiceNumberKey(invoiceNumber: string): string {
  const normalized = normalizeInvoiceNumber(invoiceNumber);
  if (!normalized) {
    throw new Error('Vyplňte číslo dokladu.');
  }
  let key = '';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (/[a-z0-9-]/.test(ch)) {
      key += ch;
    } else {
      key += '_' + normalized.charCodeAt(i).toString(16).padStart(4, '0');
    }
  }
  return key;
}

/** cyrb53 – deterministický 53bitový hash (ne kryptografický), výstup base36. */
function hash53(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export function invoiceDocIdForNumber(companyId: string, invoiceNumber: string): string {
  const cid = (companyId || '').trim();
  if (!cid || !SAFE_COMPANY_ID.test(cid)) {
    throw new Error('Neplatné ID firmy, doklad nelze uložit.');
  }
  const head = `${ID_PREFIX}${cid}_`;
  const key = invoiceNumberKey(invoiceNumber);
  if (head.length + key.length <= INVOICE_DOC_ID_MAX_LENGTH) {
    return head + key;
  }
  const suffix = `_h${hash53(key)}`;
  const room = INVOICE_DOC_ID_MAX_LENGTH - head.length - suffix.length;
  if (room < 1) {
    throw new Error('ID firmy je příliš dlouhé, doklad nelze uložit.');
  }
  // Neusekávat uprostřed sekvence `_xxxx`.
  let cut = key.slice(0, room);
  const lastUnderscore = cut.lastIndexOf('_');
  if (lastUnderscore >= 0 && cut.length - lastUnderscore < 5) {
    cut = cut.slice(0, lastUnderscore);
  }
  return head + cut + suffix;
}
