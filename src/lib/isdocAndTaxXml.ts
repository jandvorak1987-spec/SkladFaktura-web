import type { Company, Expense, Invoice } from '../types';
import { calculateInvoiceTotals, lineTotalWithoutVat, round2, toIsoDate } from './format';

function escXml(str: string | number | undefined | null): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function deterministicUuid(seed: string): string {
  let h1 = 0xdeadbeef ^ seed.length;
  let h2 = 0x41c6ce57 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    const ch = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, '0');
  const raw = `${hex(h1)}${hex(h2)}${hex(h1 ^ 0x9e3779b9)}${hex(h2 ^ 0x85ebca6b)}`;
  return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-4${raw.slice(13, 16)}-a${raw.slice(17, 20)}-${raw.slice(20, 32)}`;
}

function splitAccount(account: string): { id: string; bankCode: string } {
  const parts = String(account || '').trim().split('/');
  return {
    id: (parts[0] || '').trim(),
    bankCode: (parts[1] || '').replace(/\D/g, '').slice(0, 4),
  };
}

/**
 * Generates standard Czech ISDOC 6.0.2 XML electronic invoice.
 */
export function generateIsdocXml(invoice: Invoice, company: Company): string {
  const docTypeCode =
    invoice.documentType === 'CREDIT_NOTE'
      ? '2'
      : invoice.documentType === 'PROFORMA'
        ? '4'
        : invoice.documentType === 'SIMPLIFIED'
          ? '7'
          : '1';

  const effectiveVat = Boolean(company.vatPayer) && !invoice.reverseCharge;
  const calc = calculateInvoiceTotals(invoice.items || [], effectiveVat);
  const currency = (invoice.currency || 'CZK').toUpperCase();
  const fx = currency === 'CZK' ? 1 : Number(invoice.exchangeRate || 1);
  const uuid = deterministicUuid(`${company.ico}-${invoice.invoiceNumber}-${invoice.issueDate}`);
  const acc = splitAccount(invoice.companyBankAccount || company.bankAccount);
  const paymentMeansCode =
    invoice.paymentMethod === 'CASH' ? '10' : invoice.paymentMethod === 'CARD' ? '48' : '42';

  const linesXml = (invoice.items || [])
    .map((line, idx) => {
      const rate = effectiveVat ? line.vatRate : 0;
      const lineNet = round2(lineTotalWithoutVat(line));
      const lineVat = rate > 0 ? round2(lineNet * (rate / 100)) : 0;
      const lineGross = round2(lineNet + lineVat);
      const unitNet = line.quantity > 0 ? round2(lineNet / line.quantity) : round2(line.unitPrice);
      const unitGross = rate > 0 ? round2(unitNet * (1 + rate / 100)) : unitNet;
      return `    <InvoiceLine>
      <ID>${idx + 1}</ID>
      <InvoicedQuantity unitCode="${escXml(line.unit || 'ks')}">${line.quantity}</InvoicedQuantity>
      <LineExtensionAmount>${lineNet.toFixed(2)}</LineExtensionAmount>
      <LineExtensionAmountTaxInclusive>${lineGross.toFixed(2)}</LineExtensionAmountTaxInclusive>
      <LineExtensionTaxAmount>${lineVat.toFixed(2)}</LineExtensionTaxAmount>
      <UnitPrice>${unitNet.toFixed(2)}</UnitPrice>
      <UnitPriceTaxInclusive>${unitGross.toFixed(2)}</UnitPriceTaxInclusive>
      <ClassifiedTaxCategory>
        <Percent>${rate}</Percent>
        <VATCalculationMethod>0</VATCalculationMethod>
        <VATApplicable>${effectiveVat ? 'true' : 'false'}</VATApplicable>
      </ClassifiedTaxCategory>
      <Item>
        <Description>${escXml(line.name)}</Description>${
          line.sku
            ? `\n        <SellersItemIdentification><ID>${escXml(line.sku)}</ID></SellersItemIdentification>`
            : ''
        }
      </Item>
    </InvoiceLine>`;
    })
    .join('\n');

  const taxSubTotalsXml = calc.breakdown
    .map(
      (b) => `    <TaxSubTotal>
      <TaxableAmount>${b.base.toFixed(2)}</TaxableAmount>
      <TaxAmount>${b.vat.toFixed(2)}</TaxAmount>
      <TaxInclusiveAmount>${b.total.toFixed(2)}</TaxInclusiveAmount>
      <AlreadyClaimedTaxableAmount>0.00</AlreadyClaimedTaxableAmount>
      <AlreadyClaimedTaxAmount>0.00</AlreadyClaimedTaxAmount>
      <AlreadyClaimedTaxInclusiveAmount>0.00</AlreadyClaimedTaxInclusiveAmount>
      <DifferenceTaxableAmount>${b.base.toFixed(2)}</DifferenceTaxableAmount>
      <DifferenceTaxAmount>${b.vat.toFixed(2)}</DifferenceTaxAmount>
      <DifferenceTaxInclusiveAmount>${b.total.toFixed(2)}</DifferenceTaxInclusiveAmount>
      <TaxCategory>
        <Percent>${b.rate}</Percent>
        <VATApplicable>${effectiveVat ? 'true' : 'false'}</VATApplicable>
      </TaxCategory>
    </TaxSubTotal>`
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="http://isdoc.cz/namespace/2013" version="6.0.2">
  <DocumentType>${docTypeCode}</DocumentType>
  <ID>${escXml(invoice.invoiceNumber)}</ID>
  <UUID>${uuid}</UUID>
  <IssueDate>${escXml(invoice.issueDate || toIsoDate())}</IssueDate>
  <TaxPointDate>${escXml(invoice.taxDate || invoice.issueDate || toIsoDate())}</TaxPointDate>
  <VATApplicable>${company.vatPayer ? 'true' : 'false'}</VATApplicable>
  <ElectronicPossibilityAgreementReference/>
  <Note>${escXml(invoice.note || invoice.legalNotice || '')}</Note>
  <LocalCurrencyCode>CZK</LocalCurrencyCode>
  ${currency !== 'CZK' ? `<ForeignCurrencyCode>${escXml(currency)}</ForeignCurrencyCode>` : ''}
  <CurrRate>${fx.toFixed(4)}</CurrRate>
  <RefCurrRate>1</RefCurrRate>
  <AccountingSupplierParty>
    <Party>
      <PartyIdentification>
        <ID>${escXml(invoice.companyIco || company.ico)}</ID>
      </PartyIdentification>
      <PartyName>
        <Name>${escXml(invoice.companyName || company.name)}</Name>
      </PartyName>
      <PostalAddress>
        <StreetName>${escXml(company.street)}</StreetName>
        <BuildingNumber/>
        <CityName>${escXml(company.city)}</CityName>
        <PostalZone>${escXml(company.zip)}</PostalZone>
        <Country>
          <IdentificationCode>CZ</IdentificationCode>
          <Name>Česká republika</Name>
        </Country>
      </PostalAddress>
      ${
        company.dic
          ? `<PartyTaxScheme>
        <CompanyID>${escXml(company.dic)}</CompanyID>
        <TaxScheme>VAT</TaxScheme>
      </PartyTaxScheme>`
          : ''
      }
      <Contact>
        <Telephone>${escXml(company.phone)}</Telephone>
        <ElectronicMail>${escXml(company.email)}</ElectronicMail>
      </Contact>
    </Party>
  </AccountingSupplierParty>
  <AccountingCustomerParty>
    <Party>
      <PartyIdentification>
        <ID>${escXml(invoice.clientIco)}</ID>
      </PartyIdentification>
      <PartyName>
        <Name>${escXml(invoice.clientName || 'Konečný zákazník')}</Name>
      </PartyName>
      <PostalAddress>
        <StreetName>${escXml(invoice.clientStreet)}</StreetName>
        <BuildingNumber/>
        <CityName>${escXml(invoice.clientCity)}</CityName>
        <PostalZone>${escXml(invoice.clientZip)}</PostalZone>
        <Country>
          <IdentificationCode>CZ</IdentificationCode>
          <Name>Česká republika</Name>
        </Country>
      </PostalAddress>
      ${
        invoice.clientDic
          ? `<PartyTaxScheme>
        <CompanyID>${escXml(invoice.clientDic)}</CompanyID>
        <TaxScheme>VAT</TaxScheme>
      </PartyTaxScheme>`
          : ''
      }
      ${
        invoice.clientEmail
          ? `<Contact><ElectronicMail>${escXml(invoice.clientEmail)}</ElectronicMail></Contact>`
          : ''
      }
    </Party>
  </AccountingCustomerParty>
  <InvoiceLines>
${linesXml}
  </InvoiceLines>
  <TaxTotal>
${taxSubTotalsXml}
    <TaxAmount>${calc.totalVat.toFixed(2)}</TaxAmount>
  </TaxTotal>
  <LegalMonetaryTotal>
    <TaxExclusiveAmount>${calc.totalWithoutVat.toFixed(2)}</TaxExclusiveAmount>
    <TaxInclusiveAmount>${calc.totalWithVat.toFixed(2)}</TaxInclusiveAmount>
    <AlreadyClaimedTaxExclusiveAmount>0.00</AlreadyClaimedTaxExclusiveAmount>
    <AlreadyClaimedTaxInclusiveAmount>0.00</AlreadyClaimedTaxInclusiveAmount>
    <DifferenceTaxExclusiveAmount>${calc.totalWithoutVat.toFixed(2)}</DifferenceTaxExclusiveAmount>
    <DifferenceTaxInclusiveAmount>${calc.totalWithVat.toFixed(2)}</DifferenceTaxInclusiveAmount>
    <PayableRoundingAmount>0.00</PayableRoundingAmount>
    <PaidDepositsAmount>0.00</PaidDepositsAmount>
    <PayableAmount>${calc.totalWithVat.toFixed(2)}</PayableAmount>
  </LegalMonetaryTotal>
  <PaymentMeans>
    <Payment>
      <PaidAmount>${calc.totalWithVat.toFixed(2)}</PaidAmount>
      <PaymentMeansCode>${paymentMeansCode}</PaymentMeansCode>
      <Details>
        <PaymentDueDate>${escXml(invoice.dueDate || invoice.issueDate || toIsoDate())}</PaymentDueDate>
        <ID>${escXml(acc.id)}</ID>
        <BankCode>${escXml(acc.bankCode)}</BankCode>
        <Name>${escXml(company.bankName)}</Name>
        <IBAN>${escXml((invoice.companyIban || company.iban || '').replace(/\s+/g, ''))}</IBAN>
        <BIC>${escXml(company.bic)}</BIC>
        <VariableSymbol>${escXml(invoice.variableSymbol)}</VariableSymbol>
      </Details>
    </Payment>
  </PaymentMeans>
</Invoice>
`;
}

export interface ParsedIsdocExpense {
  documentType: Expense['documentType'];
  documentNumber: string;
  variableSymbol: string;
  supplierName: string;
  supplierIco: string;
  supplierDic: string;
  supplierBankAccount: string;
  issueDate: string;
  taxDate: string;
  dueDate: string;
  paymentMethod: Expense['paymentMethod'];
  currency: string;
  exchangeRate: number;
  amountWithoutVat: number;
  vatRate: number;
  vatAmount: number;
  totalWithVat: number;
  base21: number;
  vat21: number;
  base12: number;
  vat12: number;
  base0: number;
  description: string;
}

function getTagText(parent: Element | Document | null, tagName: string): string {
  if (!parent) return '';
  const el =
    parent.getElementsByTagName(tagName)[0] ||
    parent.getElementsByTagNameNS('*', tagName)[0];
  return (el?.textContent || '').trim();
}

/**
 * Parses an incoming Czech ISDOC XML file directly into a structured Expense draft (zero OCR needed).
 */
export function parseIsdocXmlToExpense(xmlText: string): ParsedIsdocExpense | null {
  if (typeof DOMParser === 'undefined') return null;
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length > 0) return null;

  const root = doc.documentElement;
  if (!root || !root.localName.toLowerCase().includes('invoice')) return null;

  const supplierEl =
    root.getElementsByTagName('AccountingSupplierParty')[0] ||
    root.getElementsByTagNameNS('*', 'AccountingSupplierParty')[0] ||
    null;
  const paymentEl =
    root.getElementsByTagName('PaymentMeans')[0] ||
    root.getElementsByTagNameNS('*', 'PaymentMeans')[0] ||
    null;
  const monetaryEl =
    root.getElementsByTagName('LegalMonetaryTotal')[0] ||
    root.getElementsByTagNameNS('*', 'LegalMonetaryTotal')[0] ||
    null;

  const docTypeCode = getTagText(root, 'DocumentType');
  const documentType: Expense['documentType'] =
    docTypeCode === '2'
      ? 'CREDIT_NOTE'
      : docTypeCode === '4'
        ? 'PROFORMA'
        : docTypeCode === '7'
          ? 'RECEIPT'
          : 'RECEIVED_INVOICE';

  const documentNumber = getTagText(root, 'ID');
  const issueDate = getTagText(root, 'IssueDate') || toIsoDate();
  const taxDate = getTagText(root, 'TaxPointDate') || issueDate;
  const dueDate = getTagText(paymentEl, 'PaymentDueDate') || issueDate;
  const variableSymbol =
    getTagText(paymentEl, 'VariableSymbol').replace(/\D/g, '') ||
    documentNumber.replace(/\D/g, '').slice(0, 10);

  const accId = getTagText(paymentEl, 'ID');
  const bankCode = getTagText(paymentEl, 'BankCode');
  const iban = getTagText(paymentEl, 'IBAN');
  const supplierBankAccount = accId && bankCode ? `${accId}/${bankCode}` : iban || accId;

  const payCode = getTagText(paymentEl, 'PaymentMeansCode');
  const paymentMethod: Expense['paymentMethod'] =
    payCode === '10' ? 'CASH' : payCode === '48' ? 'CARD' : 'BANK_TRANSFER';

  const foreignCur = getTagText(root, 'ForeignCurrencyCode');
  const localCur = getTagText(root, 'LocalCurrencyCode') || 'CZK';
  const currency = (foreignCur || localCur).toUpperCase().slice(0, 3);
  const currRate = Number(getTagText(root, 'CurrRate').replace(',', '.')) || 1;
  const exchangeRate = currency === 'CZK' ? 1 : currRate;

  const amountWithoutVat = round2(
    Number(getTagText(monetaryEl, 'TaxExclusiveAmount').replace(',', '.')) || 0
  );
  const totalWithVat = round2(
    Number(
      (
        getTagText(monetaryEl, 'TaxInclusiveAmount') ||
        getTagText(monetaryEl, 'PayableAmount')
      ).replace(',', '.')
    ) || 0
  );
  const vatAmount = round2(Math.max(0, totalWithVat - amountWithoutVat));

  let base21 = 0;
  let vat21 = 0;
  let base12 = 0;
  let vat12 = 0;
  let base0 = 0;

  const subTotals = Array.from(root.getElementsByTagNameNS('*', 'TaxSubTotal'));
  for (const st of subTotals) {
    const pct = Math.round(Number(getTagText(st, 'Percent').replace(',', '.')) || 0);
    const b = round2(Number(getTagText(st, 'TaxableAmount').replace(',', '.')) || 0);
    const v = round2(Number(getTagText(st, 'TaxAmount').replace(',', '.')) || 0);
    if (pct >= 19) {
      base21 = round2(base21 + b);
      vat21 = round2(vat21 + v);
    } else if (pct >= 10) {
      base12 = round2(base12 + b);
      vat12 = round2(vat12 + v);
    } else {
      base0 = round2(base0 + b);
    }
  }

  const dominantVatRate = base21 > 0 ? 21 : base12 > 0 ? 12 : vatAmount > 0 ? 21 : 0;
  const lineEls = Array.from(root.getElementsByTagNameNS('*', 'InvoiceLine'));
  const firstDesc = lineEls
    .slice(0, 3)
    .map((el) => getTagText(el, 'Description'))
    .filter(Boolean)
    .join(', ');

  return {
    documentType,
    documentNumber,
    variableSymbol,
    supplierName: getTagText(supplierEl, 'Name'),
    supplierIco: getTagText(supplierEl, 'ID').replace(/\D/g, ''),
    supplierDic: getTagText(supplierEl, 'CompanyID').toUpperCase(),
    supplierBankAccount,
    issueDate,
    taxDate,
    dueDate,
    paymentMethod,
    currency,
    exchangeRate,
    amountWithoutVat,
    vatRate: dominantVatRate,
    vatAmount,
    totalWithVat,
    base21: base21 || (dominantVatRate === 21 ? amountWithoutVat : 0),
    vat21: vat21 || (dominantVatRate === 21 ? vatAmount : 0),
    base12: base12 || (dominantVatRate === 12 ? amountWithoutVat : 0),
    vat12: vat12 || (dominantVatRate === 12 ? vatAmount : 0),
    base0: base0 || (dominantVatRate === 0 ? amountWithoutVat : 0),
    description: firstDesc || getTagText(root, 'Note') || `ISDOC faktura ${documentNumber}`,
  };
}

function normalizeCzDicDigits(dic?: string): string {
  const clean = String(dic || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (clean.startsWith('CZ')) return clean.slice(2);
  return '';
}

function getExpenseCzkRate(exp: Expense): number {
  const cur = (exp.currency || 'CZK').toUpperCase();
  if (cur === 'CZK') return 1;
  return exp.exchangeRate > 0 ? exp.exchangeRate : 1;
}

function getExpenseBucketsCzk(exp: Expense) {
  const fx = getExpenseCzkRate(exp);
  const sign = exp.documentType === 'CREDIT_NOTE' ? -1 : 1;
  const hasExplicit =
    (exp.base21 || 0) !== 0 || (exp.base12 || 0) !== 0 || (exp.base0 || 0) !== 0;

  if (hasExplicit) {
    return {
      base21: round2((exp.base21 || 0) * fx * sign),
      vat21: round2((exp.vat21 || 0) * fx * sign),
      base12: round2((exp.base12 || 0) * fx * sign),
      vat12: round2((exp.vat12 || 0) * fx * sign),
      base0: round2((exp.base0 || 0) * fx * sign),
    };
  }
  const base = round2(exp.amountWithoutVat * fx * sign);
  const vat = round2(exp.vatAmount * fx * sign);
  return {
    base21: exp.vatRate === 21 ? base : 0,
    vat21: exp.vatRate === 21 ? vat : 0,
    base12: exp.vatRate === 12 ? base : 0,
    vat12: exp.vatRate === 12 ? vat : 0,
    base0: exp.vatRate === 0 ? base : 0,
  };
}

/**
 * Generates Czech MOJE daně (EPO) XML for Přiznání k DPH (DPHDP3).
 */
export function generateEpoDphDp3Xml(params: {
  company: Company;
  year: number;
  month?: number; // 1..12 for monthly payer
  quarter?: number; // 1..4 for quarterly payer
  issuedInvoices: Invoice[];
  expenses: Expense[];
}): string {
  const { company, year, month, quarter, issuedInvoices, expenses } = params;
  const dicNum = normalizeCzDicDigits(company.dic) || company.ico.replace(/\D/g, '');
  const todayCz = toIsoDate().split('-').reverse().join('.');

  let obrat23 = 0;
  let dan23 = 0;
  let obrat5 = 0;
  let dan5 = 0;
  let rcOutBase = 0;

  for (const inv of issuedInvoices) {
    if (inv.status === 'CANCELLED') continue;
    const dt = inv.documentType || 'INVOICE';
    if (dt === 'QUOTE' || dt === 'PROFORMA') continue;
    const sign = dt === 'CREDIT_NOTE' ? -1 : 1;
    const fx = inv.currency && inv.currency !== 'CZK' ? inv.exchangeRate || 1 : 1;

    if (inv.reverseCharge) {
      rcOutBase += inv.totalWithoutVat * fx * sign;
    } else {
      const calc = calculateInvoiceTotals(inv.items || [], Boolean(company.vatPayer));
      for (const b of calc.breakdown) {
        if (b.rate === 21) {
          obrat23 += b.base * fx * sign;
          dan23 += b.vat * fx * sign;
        } else if (b.rate === 12) {
          obrat5 += b.base * fx * sign;
          dan5 += b.vat * fx * sign;
        }
      }
    }
  }

  let pln23 = 0;
  let odp23 = 0;
  let pln5 = 0;
  let odp5 = 0;

  for (const exp of expenses) {
    if (exp.status === 'CANCELLED' || !exp.deductibleVat) continue;
    if (exp.documentType === 'PROFORMA') continue;
    const b = getExpenseBucketsCzk(exp);
    pln23 += b.base21;
    odp23 += b.vat21;
    pln5 += b.base12;
    odp5 += b.vat12;
  }

  const rObrat23 = Math.round(obrat23);
  const rDan23 = Math.round(dan23);
  const rObrat5 = Math.round(obrat5);
  const rDan5 = Math.round(dan5);
  const rRcOut = Math.round(rcOutBase);
  const rPln23 = Math.round(pln23);
  const rOdp23 = Math.round(odp23);
  const rPln5 = Math.round(pln5);
  const rOdp5 = Math.round(odp5);

  const danZoc = rDan23 + rDan5;
  const odpZoc = rOdp23 + rOdp5;
  const diff = danZoc - odpZoc;
  const danoDa = diff > 0 ? diff : 0;
  const danoNo = diff < 0 ? Math.abs(diff) : 0;

  const periodAttr = quarter ? `ctvrt="${quarter}"` : `mesic="${month || new Date().getMonth() + 1}"`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<Pisemnost nazevSW="SkladFaktura" verzeSW="2.0">
  <DPHDP3 verzePis="01.02">
    <VetaD dokument="DP3" k_uladis="DPH" dapdph_forma="B" typ_platce="P" rok="${year}" ${periodAttr} d_poddp="${todayCz}" trans="A"/>
    <VetaP typ_ds="P" dic="${escXml(dicNum)}" zkrobchjm="${escXml(company.name)}" ulice="${escXml(company.street)}" naz_obce="${escXml(company.city)}" psc="${escXml(company.zip.replace(/\s+/g, ''))}" stat="ČESKÁ REPUBLIKA" email="${escXml(company.email)}" c_telef="${escXml(company.phone)}"/>
    <Veta1 obrat23="${rObrat23}" dan23="${rDan23}" obrat5="${rObrat5}" dan5="${rDan5}"/>
    ${rRcOut !== 0 ? `<Veta2 pln_rez_pren="${rRcOut}"/>` : ''}
    <Veta4 pln23="${rPln23}" odp_tuz23_nar="${rOdp23}" pln5="${rPln5}" odp_tuz5_nar="${rOdp5}" odp_sum_nar="${odpZoc}"/>
    <Veta6 dan_zoc="${danZoc}" odp_zoc="${odpZoc}" dano_da="${danoDa}" dano_no="${danoNo}"/>
  </DPHDP3>
</Pisemnost>
`;
}

function isoToCzDate(iso?: string): string {
  const s = String(iso || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return '';
  const [y, m, d] = s.split('-');
  return `${d}.${m}.${y}`;
}

/**
 * Generates Czech MOJE daně (EPO) XML for Kontrolní hlášení (DPHKH1).
 */
export function generateEpoDphKh1Xml(params: {
  company: Company;
  year: number;
  month?: number;
  quarter?: number;
  issuedInvoices: Invoice[];
  expenses: Expense[];
}): string {
  const { company, year, month, quarter, issuedInvoices, expenses } = params;
  const dicNum = normalizeCzDicDigits(company.dic) || company.ico.replace(/\D/g, '');
  const todayCz = isoToCzDate(toIsoDate());
  const periodAttr = quarter ? `ctvrt="${quarter}"` : `mesic="${month || new Date().getMonth() + 1}"`;

  const vetaA1: string[] = [];
  const vetaA4: string[] = [];
  let a5Zakl1 = 0;
  let a5Dan1 = 0;
  let a5Zakl2 = 0;
  let a5Dan2 = 0;

  let a1Row = 0;
  let a4Row = 0;

  for (const inv of issuedInvoices) {
    if (inv.status === 'CANCELLED') continue;
    const dt = inv.documentType || 'INVOICE';
    if (dt === 'QUOTE' || dt === 'PROFORMA') continue;
    const sign = dt === 'CREDIT_NOTE' ? -1 : 1;
    const fx = inv.currency && inv.currency !== 'CZK' ? inv.exchangeRate || 1 : 1;
    const grossCzk = Math.abs(round2(inv.totalWithVat * fx));
    const clientCzDic = normalizeCzDicDigits(inv.clientDic);
    const duzpCz = isoToCzDate(inv.taxDate || inv.issueDate);

    if (inv.reverseCharge && clientCzDic) {
      a1Row++;
      const base = round2(inv.totalWithoutVat * fx * sign);
      vetaA1.push(
        `    <VetaA1 c_radku="${a1Row}" dic_odb="${escXml(clientCzDic)}" c_evid_dd="${escXml(inv.invoiceNumber)}" duzp="${duzpCz}" zakl_dane1="${base.toFixed(2)}" kod_pred_pl="4"/>`
      );
      continue;
    }

    const calc = calculateInvoiceTotals(inv.items || [], Boolean(company.vatPayer));
    const b21 = calc.breakdown.find((r) => r.rate === 21);
    const b12 = calc.breakdown.find((r) => r.rate === 12);
    const z1 = round2((b21?.base || 0) * fx * sign);
    const d1 = round2((b21?.vat || 0) * fx * sign);
    const z2 = round2((b12?.base || 0) * fx * sign);
    const d2 = round2((b12?.vat || 0) * fx * sign);

    if (grossCzk > 10000 && clientCzDic) {
      a4Row++;
      vetaA4.push(
        `    <VetaA4 c_radku="${a4Row}" dic_odb="${escXml(clientCzDic)}" c_evid_dd="${escXml(inv.invoiceNumber)}" dppd="${duzpCz}" zakl_dane1="${z1.toFixed(2)}" dan1="${d1.toFixed(2)}" zakl_dane2="${z2.toFixed(2)}" dan2="${d2.toFixed(2)}" kod_rezim_pl="0" zdph_44="N"/>`
      );
    } else {
      a5Zakl1 = round2(a5Zakl1 + z1);
      a5Dan1 = round2(a5Dan1 + d1);
      a5Zakl2 = round2(a5Zakl2 + z2);
      a5Dan2 = round2(a5Dan2 + d2);
    }
  }

  const vetaB2: string[] = [];
  let b3Zakl1 = 0;
  let b3Dan1 = 0;
  let b3Zakl2 = 0;
  let b3Dan2 = 0;
  let b2Row = 0;

  for (const exp of expenses) {
    if (exp.status === 'CANCELLED' || !exp.deductibleVat || exp.documentType === 'PROFORMA') continue;
    const fx = getExpenseCzkRate(exp);
    const grossCzk = Math.abs(round2(exp.totalWithVat * fx));
    const supCzDic = normalizeCzDicDigits(exp.supplierDic);
    const duzpCz = isoToCzDate(exp.taxDate || exp.issueDate);
    const b = getExpenseBucketsCzk(exp);

    if (grossCzk > 10000 && supCzDic) {
      b2Row++;
      vetaB2.push(
        `    <VetaB2 c_radku="${b2Row}" dic_dod="${escXml(supCzDic)}" c_evid_dd="${escXml(exp.documentNumber || exp.variableSymbol)}" dppd="${duzpCz}" zakl_dane1="${b.base21.toFixed(2)}" dan1="${b.vat21.toFixed(2)}" zakl_dane2="${b.base12.toFixed(2)}" dan2="${b.vat12.toFixed(2)}" pomer="N" zdph_44="N"/>`
      );
    } else {
      b3Zakl1 = round2(b3Zakl1 + b.base21);
      b3Dan1 = round2(b3Dan1 + b.vat21);
      b3Zakl2 = round2(b3Zakl2 + b.base12);
      b3Dan2 = round2(b3Dan2 + b.vat12);
    }
  }

  const totalOutBase21 = round2(
    a5Zakl1 +
      issuedInvoices
        .filter((i) => i.status !== 'CANCELLED' && !i.reverseCharge)
        .reduce((s, i) => {
          const fx = i.currency && i.currency !== 'CZK' ? i.exchangeRate || 1 : 1;
          const gross = Math.abs(round2(i.totalWithVat * fx));
          if (gross <= 10000 || !normalizeCzDicDigits(i.clientDic)) return s;
          const sign = i.documentType === 'CREDIT_NOTE' ? -1 : 1;
          const b21 = calculateInvoiceTotals(i.items || [], Boolean(company.vatPayer)).breakdown.find(
            (r) => r.rate === 21
          );
          return s + (b21?.base || 0) * fx * sign;
        }, 0)
  );

  return `<?xml version="1.0" encoding="UTF-8"?>
<Pisemnost nazevSW="SkladFaktura" verzeSW="2.0">
  <DPHKH1 verzePis="01.02">
    <VetaD dokument="KH1" k_uladis="DPH" khdph_forma="B" rok="${year}" ${periodAttr} d_poddp="${todayCz}"/>
    <VetaP typ_ds="P" dic="${escXml(dicNum)}" zkrobchjm="${escXml(company.name)}" ulice="${escXml(company.street)}" naz_obce="${escXml(company.city)}" psc="${escXml(company.zip.replace(/\s+/g, ''))}" stat="ČESKÁ REPUBLIKA" email="${escXml(company.email)}" c_telef="${escXml(company.phone)}"/>
${vetaA1.join('\n')}
${vetaA4.join('\n')}
    <VetaA5 zakl_dane1="${a5Zakl1.toFixed(2)}" dan1="${a5Dan1.toFixed(2)}" zakl_dane2="${a5Zakl2.toFixed(2)}" dan2="${a5Dan2.toFixed(2)}"/>
${vetaB2.join('\n')}
    <VetaB3 zakl_dane1="${b3Zakl1.toFixed(2)}" dan1="${b3Dan1.toFixed(2)}" zakl_dane2="${b3Zakl2.toFixed(2)}" dan2="${b3Dan2.toFixed(2)}"/>
    <VetaC obrat23="${Math.round(totalOutBase21)}" pln23="${Math.round(b3Zakl1)}"/>
  </DPHKH1>
</Pisemnost>
`;
}
