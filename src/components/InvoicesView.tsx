import React, { Suspense, lazy, useDeferredValue, useEffect, useMemo, useState } from 'react';

const LazyQRCodeSVG = lazy(() =>
  import('qrcode.react').then((m) => ({ default: m.QRCodeSVG }))
);
import {
  AlertTriangle,
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowRightLeft,
  ArrowUp,
  ArrowUpDown,
  Ban,
  BellRing,
  Building2,
  CalendarClock,
  CheckCircle2,
  ClipboardList,
  Copy,
  DollarSign,
  Download,
  Edit3,
  Eye,
  EyeOff,
  FileCode2,
  FileMinus2,
  FilePlus2,
  FileText,
  Globe,
  Loader2,
  Mail,
  Package,
  Plus,
  Printer,
  Receipt,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  Undo2,
  UserPlus,
  X,
} from 'lucide-react';
import { apiFetch } from '../lib/apiFetch';
import { useApp } from '../context/AppContext';
import { QtyInput, parseQtyNumber } from './QtyInput';
import { VatCheckPanel } from './VatCheckBadge';
import { InvoiceEmailModal } from './InvoiceEmailModal';
import { InvoiceBulkDeleteModal, InvoiceBulkEditModal } from './InvoiceBulkModals';
import { QuickAiInvoiceBar } from './QuickAiInvoiceBar';
import {
  bulkDeleteInvoices,
  bulkUpdateInvoices,
  cancelInvoice,
  deleteCancelledInvoice,
  editInvoice,
  issueInvoice,
  markInvoicePaid,
  markInvoiceUnpaid,
  saveClient,
  updateInvoiceTemplate,
  type BulkInvoicePatch,
} from '../lib/firestoreService';
import { buildZipBlob, downloadBlob, type ZipEntryInput } from '../lib/zipBuilder';
import {
  addDaysIso,
  addMonthsIso,
  buildCzechSpdQr,
  calculateInvoiceTotals,
  compareInvoicesByNumber,
  computeNextSequentialInvoiceNumber,
  czechAccountToIban,
  daysUntilDue,
  downloadTextFile,
  findDuplicateInvoiceNumber,
  formatCompanyAddress,
  formatCzk,
  formatDateCz,
  formatQty,
  getCompanyPalette,
  getDocumentTypeShortLabel,
  getDocumentTypeTitle,
  getRecurringLabel,
  isInvoiceOverdue,
  lineTotalWithoutVat,
  round2,
  toIsoDate,
} from '../lib/format';
import { matchesFulltextQuery, normalizeSearchText } from '../lib/priceBreakdown';
import {
  INVOICE_TEMPLATES,
  type AiInvoiceDraft,
  type Client,
  type Company,
  type CompanyBrandPalette,
  type Invoice,
  type InvoiceDocumentType,
  type InvoiceLineItem,
  type InvoiceStatus,
  type InvoiceTemplateId,
  type PaymentMethod,
  type RecurringInterval,
  type VatCheckResult,
} from '../types';

interface InvoicesViewProps {
  initialCreateTrigger?: number;
  listResetTrigger?: number;
  prefillClient?: Client | null;
  onClearPrefillClient?: () => void;
  initialAiDraft?: AiInvoiceDraft | null;
  onConsumeAiDraft?: () => void;
}

type StatusFilter = 'ALL' | InvoiceStatus | 'OVERDUE' | 'RECURRING' | 'NON_TAX' | 'SIMPLIFIED';

interface NegativeStockWarningItem {
  itemId: string;
  name: string;
  sku: string;
  unit: string;
  available: number;
  invoiced: number;
  after: number;
}
type InvoiceSortKey =
  | 'NUMBER_DESC'
  | 'NUMBER_ASC'
  | 'DATE_DESC'
  | 'DATE_ASC'
  | 'AMOUNT_DESC'
  | 'AMOUNT_ASC';

const SUPPORTED_CURRENCIES = ['CZK', 'EUR', 'USD', 'PLN', 'GBP', 'CHF'] as const;
const REVERSE_CHARGE_LEGAL_TEXT =
  'Daň odvede zákazník (§ 92a zákona č. 235/2004 Sb., o DPH – režim přenesené daňové povinnosti).';

interface StatutoryClauseOption {
  id: string;
  label: string;
  hint: string;
  text: string;
  requiresVatPayer?: boolean;
  requiresNonVatPayer?: boolean;
  isReverseCharge?: boolean;
}

const STATUTORY_CLAUSES: StatutoryClauseOption[] = [
  {
    id: 'recycling',
    label: 'Recyklační poplatek (elektrozařízení a baterie)',
    hint: 'Zákon č. 542/2020 Sb. – zpětný odběr elektrozařízení a baterií',
    text: 'V ceně elektrozařízení a baterií je zahrnut recyklační příspěvek dle zákona č. 542/2020 Sb., o výrobcích s ukončenou životností (zpětný odběr zajištěn v kolektivním systému).',
  },
  {
    id: 'age18',
    label: 'Uložení / výdej výhradně osobám nad 18 let',
    hint: 'Zákon č. 65/2017 Sb. – věkové omezení a ověření věku při předání',
    text: 'Zboží podléhá věkovému omezení 18+ dle zákona č. 65/2017 Sb. Prodej, uložení i výdej zásilky je možný výhradně osobě starší 18 let po ověření věku.',
  },
  {
    id: 'excise',
    label: 'Spotřební daň z náplní do e-cigaret',
    hint: 'Zákon č. 353/2003 Sb. – volný daňový oběh a tabákové nálepky',
    text: 'Náplně do elektronických cigaret jsou uvedeny do volného daňového oběhu v ČR a řádně zdaněny spotřební daní dle zákona č. 353/2003 Sb.',
  },
  {
    id: 'packaging',
    label: 'Zpětný odběr obalů (EKO-KOM)',
    hint: 'Zákon č. 477/2001 Sb., o obalech',
    text: 'Povinnost zpětného odběru a využití odpadu z obalů dle zákona č. 477/2001 Sb. je splněna zapojením do systému sdruženého plnění EKO-KOM.',
  },
  {
    id: 'eu_exempt',
    label: 'Dodání zboží do EU osvobozené od DPH (§ 64)',
    hint: '§ 64 zákona č. 235/2004 Sb., o DPH',
    text: 'Dodání zboží do jiného členského státu EU je osvobozeno od DPH dle § 64 zákona č. 235/2004 Sb., o DPH.',
    requiresVatPayer: true,
  },
  {
    id: 'reverse_charge',
    label: 'Přenesená daňová povinnost (Reverse Charge)',
    hint: '§ 92a zákona č. 235/2004 Sb., o DPH – daň odvede zákazník',
    text: REVERSE_CHARGE_LEGAL_TEXT,
    requiresVatPayer: true,
    isReverseCharge: true,
  },
  {
    id: 'non_vat_payer',
    label: 'Nejsme plátci DPH',
    hint: 'Povinné označení neplátce DPH na dokladu',
    text: 'Dodavatel není plátcem DPH.',
    requiresNonVatPayer: true,
  },
];

function hasLegalClause(notice: string, clauseText: string): boolean {
  const needle = clauseText.trim();
  if (!needle) return false;
  return notice
    .split('\n')
    .map((line) => line.trim())
    .some((line) => line === needle);
}

function toggleLegalClause(notice: string, clauseText: string, enabled: boolean): string {
  const needle = clauseText.trim();
  const lines = notice
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (enabled) {
    if (!lines.includes(needle)) {
      lines.push(needle);
    }
    return lines.join('\n');
  }
  return lines.filter((line) => line !== needle).join('\n');
}

function paymentMethodLabel(method: PaymentMethod): string {
  if (method === 'CASH') return 'Hotově';
  if (method === 'CARD') return 'Platební kartou';
  return 'Bankovním převodem';
}

function InvoiceDocumentPreview({
  invoice,
  company,
  palette,
  vatPayer,
  deliveryNoteMode = false,
}: {
  invoice: Invoice;
  company?: Company | null;
  palette: CompanyBrandPalette;
  vatPayer: boolean;
  deliveryNoteMode?: boolean;
}) {
  const docType: InvoiceDocumentType = invoice.documentType || 'INVOICE';
  const isCreditNote = docType === 'CREDIT_NOTE';
  const isQuote = docType === 'QUOTE';
  const isProforma = docType === 'PROFORMA';
  const isReverseCharge = Boolean(invoice.reverseCharge);
  const showVatColumns = vatPayer && !isReverseCharge;
  const amountSign = isCreditNote ? -1 : 1;

  const template: InvoiceTemplateId = invoice.invoiceTemplate || 'CLASSIC';
  const totals = calculateInvoiceTotals(invoice.items, showVatColumns);
  const resolvedBankAccount = invoice.companyBankAccount || company?.bankAccount || '';
  const resolvedIban = (
    invoice.companyIban ||
    company?.iban ||
    (resolvedBankAccount ? czechAccountToIban(resolvedBankAccount) : '') ||
    ''
  )
    .replace(/\s+/g, '')
    .toUpperCase();

  const isPaidOrCancelled = invoice.status === 'PAID' || invoice.status === 'CANCELLED';
  const safePaidAmount =
    Number.isFinite(invoice.paidAmount) && invoice.paidAmount > 0 ? invoice.paidAmount : 0;
  const outstandingAmount = round2(invoice.totalWithVat - safePaidAmount);
  const isPartiallyPaid = !isPaidOrCancelled && safePaidAmount > 0 && outstandingAmount > 0;
  const isCashPayment = invoice.paymentMethod === 'CASH';
  const allowQr =
    !isCashPayment &&
    !isQuote &&
    !isCreditNote &&
    !isPaidOrCancelled &&
    outstandingAmount > 0 &&
    Boolean(resolvedIban);
  const spdPayload = allowQr
    ? buildCzechSpdQr({
        iban: resolvedIban,
        amount: outstandingAmount,
        variableSymbol: invoice.variableSymbol || invoice.invoiceNumber.replace(/\D/g, ''),
        message: `${getDocumentTypeShortLabel(docType)} ${invoice.invoiceNumber}`,
        dueDate: invoice.dueDate,
        currency: invoice.currency || 'CZK',
      })
    : null;

  const currency = (invoice.currency || 'CZK').toUpperCase();
  const fxRate = currency !== 'CZK' && invoice.exchangeRate && invoice.exchangeRate > 0 ? invoice.exchangeRate : 1;
  const showFxCzkSummary = currency !== 'CZK' && fxRate > 0;

  if (deliveryNoteMode) {
    return (
      <div className="print-invoice bg-white border border-slate-200 rounded-xl p-6 sm:p-8 space-y-6 text-slate-900">
        <div
          className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 pb-4 border-b-2"
          style={{ borderColor: palette.primary }}
        >
          <div>
            <p
              className="text-xs font-semibold uppercase tracking-widest"
              style={{ color: palette.primary }}
            >
              Dodací list (bez cen)
            </p>
            <h2 className="text-2xl font-bold mt-1 font-mono text-slate-900">
              č. DL-{invoice.invoiceNumber}
            </h2>
            <p className="text-xs text-slate-500 mt-1">
              K dokladu č. <span className="font-mono text-slate-700">{invoice.invoiceNumber}</span>
            </p>
          </div>
          <div className="text-left sm:text-right text-xs text-slate-600 space-y-0.5 tabular-nums">
            <p>
              Datum vyskladnění:{' '}
              <strong className="text-slate-900">{formatDateCz(invoice.issueDate)}</strong>
            </p>
            <p>
              Počet položek: <strong className="text-slate-900">{invoice.items.length}</strong>
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
          <div className="rounded-lg p-4 bg-slate-50 border border-slate-200">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              Dodavatel (odesílatel)
            </p>
            <p className="mt-1.5 text-base font-bold text-slate-900">{invoice.companyName}</p>
            <p className="text-xs text-slate-600 mt-1">{invoice.companyAddress || '—'}</p>
            <div className="mt-2 text-xs text-slate-600 font-mono">
              {invoice.companyIco && <p>IČO: {invoice.companyIco}</p>}
            </div>
          </div>
          <div className="rounded-lg p-4 bg-slate-50 border border-slate-200">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              Odběratel (příjemce)
            </p>
            <p className="mt-1.5 text-base font-bold text-slate-900">{invoice.clientName}</p>
            <p className="text-xs text-slate-600 mt-1">
              {[invoice.clientStreet, [invoice.clientZip, invoice.clientCity].filter(Boolean).join(' ')]
                .filter(Boolean)
                .join(', ') || '—'}
            </p>
            <div className="mt-2 text-xs text-slate-600 font-mono">
              {invoice.clientIco && <p>IČO: {invoice.clientIco}</p>}
            </div>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr
                className="border-b-2 text-[11px] uppercase tracking-wider text-slate-600"
                style={{ borderColor: palette.primary }}
              >
                <th className="py-2 pr-3 w-10">#</th>
                <th className="py-2 px-2">SKU / Kód</th>
                <th className="py-2 px-2">Název zboží / popis</th>
                <th className="py-2 px-2 text-right">Množství</th>
                <th className="py-2 pl-2 text-center w-24">Kontrola</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {invoice.items.map((item, idx) => (
                <tr key={`${item.sku}-${idx}`}>
                  <td className="py-2.5 pr-3 text-slate-400 tabular-nums">{idx + 1}.</td>
                  <td className="py-2.5 print:py-1.5 px-2 font-mono text-slate-600 whitespace-nowrap">
                    {item.sku || '—'}
                  </td>
                  <td className="py-2.5 print:py-1.5 px-2 font-medium text-slate-900">{item.name}</td>
                  <td className="py-2.5 print:py-1.5 px-2 text-right font-semibold tabular-nums whitespace-nowrap">
                    {formatQty(item.quantity)} {item.unit}
                  </td>
                  <td className="py-2.5 print:py-1.5 pl-2 text-center">
                    <span className="inline-block w-4 h-4 border border-slate-400 rounded-xs align-middle" />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {invoice.note && (
          <p className="text-xs text-slate-600 border-t border-slate-100 pt-3">
            <strong className="text-slate-800">Poznámka k dodávce:</strong> {invoice.note}
          </p>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-8 pt-10 mt-6 border-t border-slate-200 text-xs text-slate-600">
          <div>
            <p className="font-semibold text-slate-800">Zboží předal (dodavatel)</p>
            <div className="mt-10 border-b border-slate-400" />
            <p className="mt-1.5 text-[11px] text-slate-500">Datum, jméno a podpis</p>
          </div>
          <div>
            <p className="font-semibold text-slate-800">Zboží převzal v pořádku (odběratel)</p>
            <div className="mt-10 border-b border-slate-400" />
            <p className="mt-1.5 text-[11px] text-slate-500">Datum, jméno, razítko a podpis</p>
          </div>
        </div>
      </div>
    );
  }

  const isBanner = template === 'MODERN_BANNER';
  const isMinimal = template === 'MINIMAL';
  const isSidebar = template === 'EXECUTIVE_SIDEBAR';
  const docTitle = getDocumentTypeTitle(docType, vatPayer);

  const bodyContent = (
    <div className="flex flex-col gap-6 print:gap-4 text-slate-900 min-h-[245mm] print:min-h-0">
      {/* Header */}
      {isBanner ? (
        <div
          style={{ backgroundColor: palette.primary }}
          className="text-white rounded-lg p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
        >
          <div>
            <p className="text-xs uppercase tracking-widest opacity-80">{docTitle}</p>
            <h2 className="text-2xl font-bold mt-1 font-mono">{invoice.invoiceNumber}</h2>
            <p className="text-sm opacity-90 mt-1">{invoice.companyName}</p>
            {invoice.relatedInvoiceNumber && (
              <p className="text-xs opacity-80 mt-1 font-mono">
                K dokladu č. {invoice.relatedInvoiceNumber}
              </p>
            )}
          </div>
          <div className="text-left sm:text-right tabular-nums">
            <p className="text-xs uppercase opacity-80">
              {isCreditNote ? 'Celkem k vrácení' : isQuote ? 'Nabídková cena' : 'Celkem k úhradě'}
            </p>
            <p className="text-2xl font-bold mt-0.5">
              {formatCzk(amountSign * invoice.totalWithVat, currency)}
            </p>
            <p className="text-xs opacity-90 mt-1">
              {isQuote ? 'Platnost do' : 'Splatnost'} {formatDateCz(invoice.dueDate)} · VS{' '}
              {invoice.variableSymbol}
            </p>
            <p className="text-xs opacity-90 mt-0.5">
              Datum vystavení {formatDateCz(invoice.issueDate)}
              {vatPayer && !isQuote && !isProforma && invoice.taxDate
                ? ` · DUZP ${formatDateCz(invoice.taxDate)}`
                : ''}
            </p>
          </div>
        </div>
      ) : (
        <div
          className={`flex flex-col sm:flex-row sm:items-end justify-between gap-4 pb-4 ${
            isMinimal ? 'border-b border-slate-200' : 'border-b-2'
          }`}
          style={isMinimal ? undefined : { borderColor: palette.primary }}
        >
          <div>
            <p
              className="text-xs font-semibold uppercase tracking-widest"
              style={{ color: isMinimal ? '#64748B' : palette.primary }}
            >
              {docTitle}
            </p>
            <h2 className="text-2xl font-bold mt-1 font-mono text-slate-900">
              č. {invoice.invoiceNumber}
            </h2>
            {invoice.relatedInvoiceNumber && (
              <p className="text-xs text-slate-500 mt-1">
                Vázáno na doklad č.{' '}
                <strong className="font-mono text-slate-800">{invoice.relatedInvoiceNumber}</strong>
              </p>
            )}
          </div>
          <div className="text-left sm:text-right text-xs text-slate-600 space-y-0.5 tabular-nums">
            <p>
              Variabilní symbol:{' '}
              <strong className="font-mono text-slate-900">{invoice.variableSymbol}</strong>
            </p>
            <p>
              Datum vystavení:{' '}
              <strong className="text-slate-900">{formatDateCz(invoice.issueDate)}</strong>
            </p>
            {vatPayer && !isQuote && !isProforma && invoice.taxDate && (
              <p>
                DUZP: <strong className="text-slate-900">{formatDateCz(invoice.taxDate)}</strong>
              </p>
            )}
            <p>
              {isQuote ? 'Platnost nabídky do:' : 'Datum splatnosti:'}{' '}
              <strong className="text-slate-900">{formatDateCz(invoice.dueDate)}</strong>
            </p>
            {showFxCzkSummary && (
              <p>
                Kurz ČNB:{' '}
                <strong className="text-slate-900">
                  1 {currency} = {fxRate} Kč
                </strong>
              </p>
            )}
          </div>
        </div>
      )}

      {/* Non-tax document notice */}
      {isProforma && (
        <div className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3.5 py-2">
          Tento doklad není daňovým dokladem. Daňový doklad (ostrá faktura) bude vystaven po připsání platby.
        </div>
      )}

      {/* Supplier & Client */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
        <div
          className={`rounded-lg p-4 ${
            isMinimal ? 'bg-transparent border border-slate-100' : 'bg-slate-50 border border-slate-200'
          }`}
        >
          <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            Dodavatel
          </p>
          <p className="mt-1.5 text-base font-bold text-slate-900">{invoice.companyName}</p>
          <p className="text-xs text-slate-600 mt-1">{invoice.companyAddress || '—'}</p>
          <div className="mt-3 text-xs text-slate-600 space-y-0.5 font-mono">
            {invoice.companyIco && <p>IČO: {invoice.companyIco}</p>}
            {invoice.companyDic && <p>DIČ: {invoice.companyDic}</p>}
            {!vatPayer && <p className="font-sans text-slate-500">Neplátce DPH</p>}
          </div>
        </div>

        <div
          className={`rounded-lg p-4 ${
            isMinimal ? 'bg-transparent border border-slate-100' : 'bg-slate-50 border border-slate-200'
          }`}
        >
          <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            Odběratel
          </p>
          <p className="mt-1.5 text-base font-bold text-slate-900">{invoice.clientName}</p>
          <p className="text-xs text-slate-600 mt-1">
            {[invoice.clientStreet, [invoice.clientZip, invoice.clientCity].filter(Boolean).join(' ')]
              .filter(Boolean)
              .join(', ') || '—'}
          </p>
          <div className="mt-3 text-xs text-slate-600 space-y-0.5 font-mono">
            {invoice.clientIco && <p>IČO: {invoice.clientIco}</p>}
            {invoice.clientDic && <p>DIČ: {invoice.clientDic}</p>}
            {invoice.clientEmail && (
              <p className="font-sans text-slate-500">E-mail: {invoice.clientEmail}</p>
            )}
          </div>
        </div>
      </div>

      {/* Payment info & QR (hidden for Quotes) */}
      {!isQuote && (
        <div
          className="rounded-lg p-4 border flex flex-col sm:flex-row sm:items-center justify-between gap-4"
          style={{
            backgroundColor: isMinimal ? '#FFFFFF' : palette.soft,
            borderColor: isMinimal ? '#E2E8F0' : palette.border,
          }}
        >
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-6 gap-y-2 text-xs">
            <div>
              <p className="text-slate-500">Způsob úhrady</p>
              <p className="font-semibold text-slate-900 mt-0.5">
                {paymentMethodLabel(invoice.paymentMethod)}
              </p>
            </div>
            <div>
              <p className="text-slate-500">Bankovní účet</p>
              <p className="font-mono font-semibold text-slate-900 mt-0.5">
                {resolvedBankAccount || '—'}
              </p>
            </div>
            <div>
              <p className="text-slate-500">Variabilní symbol</p>
              <p className="font-mono font-semibold text-slate-900 mt-0.5">
                {invoice.variableSymbol || '—'}
              </p>
            </div>
            {resolvedIban && (
              <div className="col-span-2 sm:col-span-3">
                <p className="text-slate-500">IBAN</p>
                <p className="font-mono text-slate-800 mt-0.5">{resolvedIban}</p>
              </div>
            )}
          </div>

          {spdPayload ? (
            <div className="flex items-center gap-3 bg-white p-2.5 rounded-lg border border-slate-200 self-start sm:self-auto shrink-0">
              <Suspense
                fallback={
                  <div className="w-[92px] h-[92px] bg-slate-100 rounded animate-pulse shrink-0" />
                }
              >
                <LazyQRCodeSVG value={spdPayload} size={92} level="M" />
              </Suspense>
              <div className="text-[11px] text-slate-600 leading-tight">
                <p className="font-semibold text-slate-900">
                  {isPartiallyPaid ? 'QR doplatek' : 'QR Platba'}
                </p>
                {isPartiallyPaid ? (
                  <p className="mt-0.5 tabular-nums">{formatCzk(outstandingAmount, currency)}</p>
                ) : (
                  <>
                    <p className="mt-0.5">Naskenujte v</p>
                    <p>mobilní bance</p>
                  </>
                )}
              </div>
            </div>
          ) : (
            !isCashPayment &&
            !isCreditNote &&
            !isQuote &&
            !isPaidOrCancelled &&
            outstandingAmount > 0 && (
              <div className="no-print text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 max-w-[220px]">
                Pro zobrazení <strong>QR Platby</strong> doplňte v <em>Nastavení → Firemní údaje</em>{' '}
                číslo účtu (např. <span className="font-mono">123456789/2010</span>) nebo IBAN.
              </div>
            )
          )}
        </div>
      )}

      {/* Optional intro text above items */}
      {invoice.introText && invoice.introText.trim() && (
        <p className="text-xs text-slate-800 leading-relaxed whitespace-pre-line">
          {invoice.introText.trim()}
        </p>
      )}

      {/* Items table */}
      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse text-xs">
          <thead>
            <tr
              className="border-b-2 text-[11px] uppercase tracking-wider"
              style={{
                borderColor: isMinimal ? '#CBD5E1' : palette.primary,
                color: '#475569',
              }}
            >
              <th className="py-2 pr-3">Položka</th>
              <th className="py-2 px-2 text-right">Množství</th>
              <th className="py-2 px-2 text-right">Cena / MJ</th>
              <th className="py-2 px-2 text-right">Sleva</th>
              {showVatColumns && <th className="py-2 px-2 text-right">DPH</th>}
              <th className="py-2 pl-2 text-right">
                {showVatColumns ? 'Celkem bez DPH' : 'Celkem'}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {invoice.items.map((item, idx) => (
              <tr key={`${item.sku}-${idx}`}>
                <td className="py-2.5 print:py-1.5 pr-3">
                  <p className="font-medium text-slate-900">{item.name}</p>
                  {item.sku && <p className="text-[11px] font-mono text-slate-400">{item.sku}</p>}
                </td>
                <td className="py-2.5 print:py-1.5 px-2 text-right tabular-nums whitespace-nowrap">
                  {isCreditNote ? '−' : ''}
                  {formatQty(item.quantity)} {item.unit}
                </td>
                <td className="py-2.5 print:py-1.5 px-2 text-right tabular-nums whitespace-nowrap">
                  {formatCzk(item.unitPrice, currency)}
                </td>
                <td className="py-2.5 print:py-1.5 px-2 text-right tabular-nums whitespace-nowrap text-slate-500">
                  {item.discountPercent > 0 ? `${item.discountPercent} %` : '—'}
                </td>
                {showVatColumns && (
                  <td className="py-2.5 print:py-1.5 px-2 text-right tabular-nums whitespace-nowrap text-slate-600">
                    {item.vatRate} %
                  </td>
                )}
                <td className="py-2.5 print:py-1.5 pl-2 text-right font-semibold tabular-nums whitespace-nowrap">
                  {formatCzk(amountSign * lineTotalWithoutVat(item), currency)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Dynamic bottom section: stretches cleanly to bottom of A4 when few items, compacts automatically when many */}
      <div className="mt-auto pt-4 space-y-4">
      {/* Statutory obligations & legal notices */}
      {(() => {
        const rawNotice = (
          invoice.legalNotice || (isReverseCharge ? REVERSE_CHARGE_LEGAL_TEXT : '')
        ).trim();
        if (!rawNotice) return null;
        const noticeLines = rawNotice
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean);
        return (
          <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-2.5 text-xs text-slate-700 space-y-1">
            {noticeLines.length === 1 ? (
              <p>
                <strong className="text-slate-900">Zákonná doložka: </strong>
                {noticeLines[0]}
              </p>
            ) : (
              <>
                <p className="font-semibold text-slate-900">Zákonné doložky a povinnosti:</p>
                <ul className="list-disc pl-4 space-y-0.5 text-slate-700">
                  {noticeLines.map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ul>
              </>
            )}
          </div>
        );
      })()}

      {/* VAT Summary + Grand total */}
      <div className="flex flex-col sm:flex-row justify-between gap-6 pt-4 border-t border-slate-200">
        <div className="flex-1 text-xs text-slate-600 space-y-3">
          {showVatColumns && totals.breakdown.length > 0 && (
            <table className="w-full max-w-sm text-left border-collapse">
              <thead>
                <tr className="text-[10px] uppercase text-slate-400 border-b border-slate-100">
                  <th className="py-1">Sazba</th>
                  <th className="py-1 text-right">Základ</th>
                  <th className="py-1 text-right">DPH</th>
                  <th className="py-1 text-right">Celkem s DPH</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50 tabular-nums">
                {totals.breakdown.map((row) => (
                  <tr key={row.rate}>
                    <td className="py-1">{row.rate} %</td>
                    <td className="py-1 text-right">
                      {formatCzk(amountSign * row.base, currency)}
                    </td>
                    <td className="py-1 text-right">
                      {formatCzk(amountSign * row.vat, currency)}
                    </td>
                    <td className="py-1 text-right font-medium text-slate-800">
                      {formatCzk(amountSign * row.total, currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {showFxCzkSummary && (
            <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 max-w-xs space-y-1 tabular-nums">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                Přepočet do CZK pro DPH (kurz {fxRate} Kč/{currency})
              </p>
              <div className="flex justify-between">
                <span>Základ v CZK:</span>
                <span className="font-medium text-slate-800">
                  {formatCzk(amountSign * round2(invoice.totalWithoutVat * fxRate), 'CZK')}
                </span>
              </div>
              {showVatColumns && (
                <div className="flex justify-between">
                  <span>DPH v CZK:</span>
                  <span className="font-medium text-slate-800">
                    {formatCzk(amountSign * round2(invoice.totalVat * fxRate), 'CZK')}
                  </span>
                </div>
              )}
              <div className="flex justify-between pt-1 border-t border-slate-200 font-semibold text-slate-900">
                <span>Celkem v CZK:</span>
                <span>{formatCzk(amountSign * round2(invoice.totalWithVat * fxRate), 'CZK')}</span>
              </div>
            </div>
          )}

          {invoice.note && (
            <p className="text-xs text-slate-600">
              <strong className="text-slate-800">Poznámka:</strong> {invoice.note}
            </p>
          )}
        </div>

        <div className="sm:w-64 space-y-1.5 text-sm tabular-nums">
          <div className="flex justify-between text-slate-600">
            <span>Základ bez DPH</span>
            <span>{formatCzk(amountSign * invoice.totalWithoutVat, currency)}</span>
          </div>
          {showVatColumns && (
            <div className="flex justify-between text-slate-600">
              <span>DPH celkem</span>
              <span>{formatCzk(amountSign * invoice.totalVat, currency)}</span>
            </div>
          )}
          <div
            className="flex justify-between pt-2 mt-2 border-t text-base font-bold"
            style={{ borderColor: palette.primary, color: palette.dark }}
          >
            <span>
              {isCreditNote ? 'Celkem k vrácení' : isQuote ? 'Celkem nabídka' : 'Celkem k úhradě'}
            </span>
            <span>{formatCzk(amountSign * invoice.totalWithVat, currency)}</span>
          </div>
          {invoice.status === 'PAID' && (
            <p className="text-xs font-medium text-emerald-700 text-right pt-1">
              {isCreditNote ? 'Vypořádáno' : 'Uhrazeno'}{' '}
              {invoice.paidDate ? formatDateCz(invoice.paidDate) : ''}
            </p>
          )}
          {invoice.status === 'CANCELLED' && (
            <p className="text-xs font-semibold text-red-700 text-right pt-1">STORNOVÁNO</p>
          )}
        </div>
      </div>
      </div>
    </div>
  );

  if (isSidebar) {
    return (
      <div className="print-invoice bg-white border border-slate-200 rounded-xl overflow-hidden flex print:border-0 print:rounded-none">
        <div
          style={{ backgroundColor: palette.dark }}
          className="w-3 sm:w-5 shrink-0"
          aria-hidden="true"
        />
        <div className="flex-1 p-6 sm:p-8">{bodyContent}</div>
      </div>
    );
  }

  return (
    <div className="print-invoice bg-white border border-slate-200 rounded-xl p-6 sm:p-8 print:border-0 print:rounded-none print:p-0">
      {bodyContent}
    </div>
  );
}

export function InvoicesView({
  initialCreateTrigger = 0,
  listResetTrigger = 0,
  prefillClient = null,
  onClearPrefillClient,
  initialAiDraft = null,
  onConsumeAiDraft,
}: InvoicesViewProps) {
  const {
    workspace,
    isCurrentUserAdmin,
    isReadOnlyAccountant,
    activeCompany,
    accessibleWarehouses,
    inventory,
    clients,
    invoices,
    lookupAres,
    checkVatDic,
    notify,
  } = useApp();

  const palette = getCompanyPalette(activeCompany?.accentIndex);

  const [mode, setMode] = useState<'LIST' | 'CREATE' | 'EDIT' | 'DETAIL'>('LIST');
  const [editingInvoice, setEditingInvoice] = useState<Invoice | null>(null);
  const [selectedInvoiceId, setSelectedInvoiceId] = useState<string | null>(null);
  const [deliveryNoteMode, setDeliveryNoteMode] = useState(false);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('ALL');
  const [sortBy, setSortBy] = useState<InvoiceSortKey>('NUMBER_DESC');
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);

  // Create form state
  const [documentType, setDocumentType] = useState<InvoiceDocumentType>('INVOICE');
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [invoiceNumberManuallyEdited, setInvoiceNumberManuallyEdited] = useState(false);
  const [variableSymbol, setVariableSymbol] = useState('');
  const [issueDate, setIssueDate] = useState(toIsoDate());
  const [taxDate, setTaxDate] = useState(toIsoDate());
  const [dueDate, setDueDate] = useState(addDaysIso(toIsoDate(), 14));
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('BANK_TRANSFER');
  const [invoiceTemplate, setInvoiceTemplate] = useState<InvoiceTemplateId>('CLASSIC');
  const [currency, setCurrency] = useState<string>('CZK');
  const [exchangeRate, setExchangeRate] = useState<string>('1');
  const [cnbBusy, setCnbBusy] = useState(false);
  const [cnbDate, setCnbDate] = useState('');
  const [reverseCharge, setReverseCharge] = useState(false);
  const [legalNotice, setLegalNotice] = useState('');
  const [relatedInvoiceNumber, setRelatedInvoiceNumber] = useState('');
  const [recurringInterval, setRecurringInterval] = useState<RecurringInterval>('NONE');
  const [deductFromStock, setDeductFromStock] = useState(true);
  const [markPaidImmediately, setMarkPaidImmediately] = useState(false);
  const [introText, setIntroText] = useState('');
  const [note, setNote] = useState('');

  const [clientId, setClientId] = useState('');
  const [clientName, setClientName] = useState('');
  const [clientIco, setClientIco] = useState('');
  const [clientDic, setClientDic] = useState('');
  const [clientStreet, setClientStreet] = useState('');
  const [clientCity, setClientCity] = useState('');
  const [clientZip, setClientZip] = useState('');
  const [clientEmail, setClientEmail] = useState('');
  const [clientSuggestOpen, setClientSuggestOpen] = useState(false);
  const [clientSuggestIndex, setClientSuggestIndex] = useState(0);
  const [saveClientOnIssue, setSaveClientOnIssue] = useState(false);
  const [savingClientInline, setSavingClientInline] = useState(false);

  const [items, setItems] = useState<InvoiceLineItem[]>([]);
  const [aresBusy, setAresBusy] = useState(false);
  const [vatBusy, setVatBusy] = useState(false);
  const [clientVatResult, setClientVatResult] = useState<VatCheckResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [markingPaidId, setMarkingPaidId] = useState<string | null>(null);
  const [deleteConfirmInvoice, setDeleteConfirmInvoice] = useState<Invoice | null>(null);
  const [deletingInvoice, setDeletingInvoice] = useState(false);
  const [selectedBulkIds, setSelectedBulkIds] = useState<Set<string>>(() => new Set());
  const [bulkEditOpen, setBulkEditOpen] = useState(false);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkZipBusy, setBulkZipBusy] = useState(false);
  const [fixingVatRounding, setFixingVatRounding] = useState(false);
  const [negativeStockWarning, setNegativeStockWarning] = useState<NegativeStockWarningItem[] | null>(null);
  const [showLiveDraftPreview, setShowLiveDraftPreview] = useState(true);
  const [draftPreviewModalOpen, setDraftPreviewModalOpen] = useState(false);
  const [emailModalState, setEmailModalState] = useState<{
    invoice: Invoice;
    isReminder: boolean;
  } | null>(null);

  const accessibleItems = useMemo(() => {
    const whIds = new Set(accessibleWarehouses.map((w) => w.id));
    return inventory.filter((i) => whIds.has(i.warehouseId));
  }, [inventory, accessibleWarehouses]);

  const companyInvoices = useMemo(
    () => (activeCompany ? invoices.filter((i) => i.companyId === activeCompany.id) : []),
    [invoices, activeCompany]
  );

  const selectedInvoice = useMemo(
    () => invoices.find((i) => i.id === selectedInvoiceId) || null,
    [invoices, selectedInvoiceId]
  );

  const nextSequentialInvoiceNumber = useMemo(
    () =>
      activeCompany
        ? computeNextSequentialInvoiceNumber(activeCompany, companyInvoices)
        : '20260001',
    [activeCompany, companyInvoices]
  );

  const duplicateInvoiceConflict = useMemo(
    () =>
      findDuplicateInvoiceNumber(
        invoiceNumber,
        companyInvoices,
        mode === 'EDIT' ? editingInvoice?.id : undefined
      ),
    [invoiceNumber, companyInvoices, mode, editingInvoice]
  );

  const matchedExistingClient = useMemo(() => {
    if (clientId) {
      const byId = clients.find((c) => c.id === clientId);
      if (byId) return byId;
    }
    const cleanIco = clientIco.replace(/\D/g, '');
    if (cleanIco.length >= 6) {
      const byIco = clients.find((c) => c.ico.replace(/\D/g, '') === cleanIco);
      if (byIco) return byIco;
    }
    const cleanName = clientName.trim().toLowerCase();
    if (cleanName) {
      const byName = clients.find((c) => c.name.trim().toLowerCase() === cleanName);
      if (byName) return byName;
    }
    return null;
  }, [clients, clientId, clientIco, clientName]);

  const suggestNumberForType = (type: InvoiceDocumentType, refNum?: string) => {
    if (type === 'INVOICE') return nextSequentialInvoiceNumber;
    const used = new Set(
      companyInvoices.map((i) => (i.invoiceNumber || '').trim().toLowerCase()).filter(Boolean)
    );
    const stamp = toIsoDate().replace(/-/g, '').slice(2);
    const prefix =
      type === 'SIMPLIFIED'
        ? `PRO-${stamp}-`
        : type === 'PROFORMA'
          ? `ZAL-${stamp}-`
          : type === 'QUOTE'
            ? `NAB-${stamp}-`
            : `DOB-${stamp}-`;
    if (type === 'CREDIT_NOTE' && refNum) {
      const direct = `DOB-${refNum}`;
      if (!used.has(direct.toLowerCase())) return direct;
    }
    let counter = companyInvoices.length + 1;
    let candidate = `${prefix}${String(counter).padStart(3, '0')}`;
    while (used.has(candidate.toLowerCase()) && counter < 9999) {
      counter += 1;
      candidate = `${prefix}${String(counter).padStart(3, '0')}`;
    }
    return candidate;
  };

  const fetchCnbRate = async (targetCurrency: string) => {
    const code = targetCurrency.toUpperCase();
    if (code === 'CZK') {
      setExchangeRate('1');
      setCnbDate('');
      return;
    }
    setCnbBusy(true);
    try {
      const resp = await apiFetch('/api/cnb-rates');
      const data = await resp.json();
      if (!resp.ok || !data?.rates?.[code]) {
        throw new Error(data?.error || `Kurz pro ${code} nebyl nalezen.`);
      }
      setExchangeRate(String(data.rates[code]));
      setCnbDate(data.date || '');
      notify(`Kurz ČNB (${data.date || 'dnes'}): 1 ${code} = ${data.rates[code]} Kč.`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Načtení kurzu ČNB selhalo.', 'error');
    } finally {
      setCnbBusy(false);
    }
  };

  const handleCurrencyChange = (nextCurrency: string) => {
    setCurrency(nextCurrency);
    if (nextCurrency === 'CZK') {
      setExchangeRate('1');
      setCnbDate('');
    } else {
      fetchCnbRate(nextCurrency);
    }
  };

  const handleDocumentTypeChange = (nextType: InvoiceDocumentType) => {
    setDocumentType(nextType);
    if (mode === 'CREATE') {
      const num = suggestNumberForType(nextType, relatedInvoiceNumber || undefined);
      setInvoiceNumber(num);
      setInvoiceNumberManuallyEdited(false);
      setVariableSymbol(num.replace(/\D/g, ''));
      setDeductFromStock(
        nextType === 'INVOICE' || nextType === 'CREDIT_NOTE' || nextType === 'SIMPLIFIED'
      );
      if (nextType === 'SIMPLIFIED') {
        setPaymentMethod('CASH');
        setDueDate(issueDate);
        setMarkPaidImmediately(true);
        if (!clientName.trim()) setClientName('Konečný zákazník (Prodejka)');
      } else {
        setMarkPaidImmediately(false);
        if (clientName === 'Konečný zákazník (Prodejka)') setClientName('');
      }
    }
  };

  const startNewInvoice = (
    client?: Client | null,
    initialType: InvoiceDocumentType = 'INVOICE'
  ) => {
    if (isReadOnlyAccountant) return;
    const today = toIsoDate();
    const isSimplifiedInit = initialType === 'SIMPLIFIED';
    const nextNum = suggestNumberForType(initialType);
    setDocumentType(initialType);
    setInvoiceNumber(nextNum);
    setInvoiceNumberManuallyEdited(false);
    setVariableSymbol(nextNum.replace(/\D/g, ''));
    setIssueDate(today);
    setTaxDate(today);
    setDueDate(isSimplifiedInit ? today : addDaysIso(today, 14));
    setPaymentMethod(isSimplifiedInit ? 'CASH' : 'BANK_TRANSFER');
    setInvoiceTemplate(activeCompany?.invoiceTemplate || 'CLASSIC');
    setCurrency('CZK');
    setExchangeRate('1');
    setCnbDate('');
    setReverseCharge(false);
    setLegalNotice('');
    setRelatedInvoiceNumber('');
    setRecurringInterval('NONE');
    setDeductFromStock(
      initialType === 'INVOICE' || initialType === 'CREDIT_NOTE' || initialType === 'SIMPLIFIED'
    );
    setMarkPaidImmediately(isSimplifiedInit);
    setIntroText('');
    setNote('');
    setSaveClientOnIssue(false);

    if (client) {
      setClientId(client.id);
      setClientName(client.name);
      setClientIco(client.ico);
      setClientDic(client.dic);
      setClientStreet(client.street);
      setClientCity(client.city);
      setClientZip(client.zip);
      setClientEmail(client.email || '');
    } else {
      setClientId('');
      setClientName(isSimplifiedInit ? 'Konečný zákazník (Prodejka)' : '');
      setClientIco('');
      setClientDic('');
      setClientStreet('');
      setClientCity('');
      setClientZip('');
      setClientEmail('');
    }

    setItems([
      {
        inventoryItemId: '',
        warehouseId: '',
        sku: '',
        name: '',
        quantity: 1,
        unit: 'ks',
        unitPrice: 0,
        vatRate: activeCompany?.vatPayer ? 21 : 0,
        discountPercent: 0,
      },
    ]);
    setEditingInvoice(null);
    setDeliveryNoteMode(false);
    setMode('CREATE');
  };

  const populateFromInvoice = (
    source: Invoice,
    overrides: {
      docType: InvoiceDocumentType;
      invNum: string;
      issue: string;
      due: string;
      related?: string;
      deduct: boolean;
      recurring?: RecurringInterval;
    }
  ) => {
    setDocumentType(overrides.docType);
    setInvoiceNumber(overrides.invNum);
    setInvoiceNumberManuallyEdited(false);
    setVariableSymbol(overrides.invNum.replace(/\D/g, ''));
    setIssueDate(overrides.issue);
    setTaxDate(overrides.issue);
    setDueDate(overrides.due);
    setPaymentMethod(source.paymentMethod || 'BANK_TRANSFER');
    setInvoiceTemplate(source.invoiceTemplate || activeCompany?.invoiceTemplate || 'CLASSIC');
    setCurrency(source.currency || 'CZK');
    setExchangeRate(String(source.exchangeRate && source.exchangeRate > 0 ? source.exchangeRate : 1));
    setCnbDate('');
    setReverseCharge(Boolean(source.reverseCharge));
    setLegalNotice(source.legalNotice || '');
    setRelatedInvoiceNumber(overrides.related ?? '');
    setRecurringInterval(overrides.recurring ?? 'NONE');
    setDeductFromStock(overrides.deduct);
    setIntroText(source.introText || '');
    setNote(source.note || '');
    setSaveClientOnIssue(false);
    setClientId(source.clientId || '');
    setClientName(source.clientName || '');
    setClientIco(source.clientIco || '');
    setClientDic(source.clientDic || '');
    setClientStreet(source.clientStreet || '');
    setClientCity(source.clientCity || '');
    setClientZip(source.clientZip || '');
    const matchedClient = clients.find(
      (c) => c.id === source.clientId || (source.clientIco && c.ico === source.clientIco)
    );
    setClientEmail(source.clientEmail || matchedClient?.email || '');
    setItems(source.items.map((l) => ({ ...l })));
    setEditingInvoice(null);
    setDeliveryNoteMode(false);
    setMode('CREATE');
  };

  const startDuplicateInvoice = (source: Invoice) => {
    const today = toIsoDate();
    const docType: InvoiceDocumentType = source.documentType || 'INVOICE';
    // Storno nastaví deductedFromStock=false; u kopie stornované faktury se výchozí odpis
    // odvodí z toho, zda má skladové položky.
    const sourceMovedStock =
      source.status === 'CANCELLED'
        ? (source.items || []).some((i) => Boolean(i.inventoryItemId))
        : source.deductedFromStock;
    populateFromInvoice(source, {
      docType,
      invNum: suggestNumberForType(docType),
      issue: today,
      due: addDaysIso(today, 14),
      deduct: docType === 'INVOICE' ? sourceMovedStock : docType === 'CREDIT_NOTE',
      recurring: source.recurringInterval || 'NONE',
    });
  };

  const startConvertToInvoice = (source: Invoice) => {
    const today = toIsoDate();
    populateFromInvoice(source, {
      docType: 'INVOICE',
      invNum: suggestNumberForType('INVOICE'),
      issue: today,
      due: addDaysIso(today, 14),
      related: source.invoiceNumber,
      deduct: true,
      recurring: 'NONE',
    });
    notify(`Připravena ostrá faktura z dokladu ${source.invoiceNumber}.`, 'info');
  };

  const startCreditNote = (source: Invoice) => {
    const today = toIsoDate();
    populateFromInvoice(source, {
      docType: 'CREDIT_NOTE',
      invNum: suggestNumberForType('CREDIT_NOTE', source.invoiceNumber),
      issue: today,
      due: addDaysIso(today, 14),
      related: source.invoiceNumber,
      deduct: source.deductedFromStock,
      recurring: 'NONE',
    });
    notify(`Připraven dobropis k faktuře ${source.invoiceNumber}.`, 'info');
  };

  const startNextRecurringPeriod = (source: Invoice) => {
    const interval = source.recurringInterval || 'MONTHLY';
    const months = interval === 'YEARLY' ? 12 : interval === 'QUARTERLY' ? 3 : 1;
    const baseIssue = source.issueDate || toIsoDate();
    const nextIssue = addMonthsIso(baseIssue, months);
    const origDueOffset =
      source.issueDate && source.dueDate
        ? Math.max(
            1,
            Math.round(
              (new Date(`${source.dueDate}T00:00:00`).getTime() -
                new Date(`${source.issueDate}T00:00:00`).getTime()) /
                86400000
            )
          )
        : 14;
    const nextDue = addDaysIso(nextIssue, origDueOffset);
    const docType: InvoiceDocumentType = source.documentType || 'INVOICE';

    populateFromInvoice(source, {
      docType,
      invNum: suggestNumberForType(docType),
      issue: nextIssue,
      due: nextDue,
      related: source.invoiceNumber,
      deduct: source.deductedFromStock,
      recurring: interval,
    });
    notify(
      `Předvyplněno další období (${getRecurringLabel(interval).toLowerCase()}) od ${formatDateCz(nextIssue)}.`,
      'info'
    );
  };

  const startEditInvoice = (source: Invoice) => {
    setDocumentType(source.documentType || 'INVOICE');
    setInvoiceNumber(source.invoiceNumber);
    setVariableSymbol(source.variableSymbol);
    setIssueDate(source.issueDate);
    setTaxDate(source.taxDate || source.issueDate);
    setDueDate(source.dueDate);
    setPaymentMethod(source.paymentMethod || 'BANK_TRANSFER');
    setInvoiceTemplate(source.invoiceTemplate || activeCompany?.invoiceTemplate || 'CLASSIC');
    setCurrency(source.currency || 'CZK');
    setExchangeRate(String(source.exchangeRate && source.exchangeRate > 0 ? source.exchangeRate : 1));
    setCnbDate('');
    setReverseCharge(Boolean(source.reverseCharge));
    setLegalNotice(source.legalNotice || '');
    setRelatedInvoiceNumber(source.relatedInvoiceNumber || '');
    setRecurringInterval(source.recurringInterval || 'NONE');
    setDeductFromStock(source.deductedFromStock);
    setIntroText(source.introText || '');
    setNote(source.note || '');
    setSaveClientOnIssue(false);
    setClientId(source.clientId || '');
    setClientName(source.clientName || '');
    setClientIco(source.clientIco || '');
    setClientDic(source.clientDic || '');
    setClientStreet(source.clientStreet || '');
    setClientCity(source.clientCity || '');
    setClientZip(source.clientZip || '');
    setClientEmail(source.clientEmail || '');
    setItems(source.items.map((l) => ({ ...l })));
    setEditingInvoice(source);
    setDeliveryNoteMode(false);
    setMode('EDIT');
  };

  const applyAiInvoiceDraft = (draft: AiInvoiceDraft) => {
    if (isReadOnlyAccountant) return;
    const docType: InvoiceDocumentType = draft.documentType || 'INVOICE';
    const nextNum = suggestNumberForType(docType);
    const today = toIsoDate();
    const issue = draft.issueDate || today;
    const due = draft.dueDate || (docType === 'SIMPLIFIED' ? issue : addDaysIso(issue, 14));
    const cur = (draft.currency || 'CZK').toUpperCase();
    const fx = cur === 'CZK' ? 1 : draft.exchangeRate > 0 ? draft.exchangeRate : 1;
    const isRc = Boolean(draft.reverseCharge) && (activeCompany?.vatPayer ?? true);

    setDocumentType(docType);
    setInvoiceNumber(nextNum);
    setInvoiceNumberManuallyEdited(false);
    setVariableSymbol(nextNum.replace(/\D/g, ''));
    setIssueDate(issue);
    setTaxDate(issue);
    setDueDate(due);
    setPaymentMethod(draft.paymentMethod || (docType === 'SIMPLIFIED' ? 'CASH' : 'BANK_TRANSFER'));
    setInvoiceTemplate(activeCompany?.invoiceTemplate || 'CLASSIC');
    setCurrency(cur);
    setExchangeRate(String(fx));
    setCnbDate('');
    setReverseCharge(isRc);
    setLegalNotice(isRc ? REVERSE_CHARGE_LEGAL_TEXT : '');
    setRelatedInvoiceNumber('');
    setRecurringInterval('NONE');
    setMarkPaidImmediately(docType === 'SIMPLIFIED');
    setIntroText('');
    setNote(draft.note || '');
    setSaveClientOnIssue(false);

    const matchedClient =
      clients.find((c) => draft.matchedClientId && c.id === draft.matchedClientId) ||
      clients.find((c) => draft.clientIco && c.ico.replace(/\D/g, '') === draft.clientIco.replace(/\D/g, '')) ||
      null;

    if (matchedClient) {
      setClientId(matchedClient.id);
      setClientName(matchedClient.name);
      setClientIco(matchedClient.ico);
      setClientDic(matchedClient.dic);
      setClientStreet(matchedClient.street);
      setClientCity(matchedClient.city);
      setClientZip(matchedClient.zip);
      setClientEmail(matchedClient.email || draft.clientEmail || '');
    } else {
      setClientId('');
      setClientName(
        draft.clientName || (docType === 'SIMPLIFIED' ? 'Konečný zákazník (Prodejka)' : '')
      );
      setClientIco(draft.clientIco || '');
      setClientDic(draft.clientDic || '');
      setClientStreet(draft.clientStreet || '');
      setClientCity(draft.clientCity || '');
      setClientZip(draft.clientZip || '');
      setClientEmail(draft.clientEmail || '');
    }

    const nextItems: InvoiceLineItem[] =
      Array.isArray(draft.items) && draft.items.length > 0
        ? draft.items.map((line) => ({
            inventoryItemId: line.inventoryItemId || '',
            warehouseId: line.warehouseId || '',
            sku: line.sku || '',
            name: line.name || '',
            quantity: line.quantity > 0 ? line.quantity : 1,
            unit: line.unit || 'ks',
            unitPrice: Number(line.unitPrice || 0),
            vatRate: activeCompany?.vatPayer && !isRc ? Number(line.vatRate ?? 21) : 0,
            discountPercent: Number(line.discountPercent || 0),
          }))
        : [
            {
              inventoryItemId: '',
              warehouseId: '',
              sku: '',
              name: '',
              quantity: 1,
              unit: 'ks',
              unitPrice: 0,
              vatRate: activeCompany?.vatPayer && !isRc ? 21 : 0,
              discountPercent: 0,
            },
          ];

    setItems(nextItems);
    const hasStockItems = nextItems.some((l) => Boolean(l.inventoryItemId));
    setDeductFromStock(
      hasStockItems || docType === 'INVOICE' || docType === 'CREDIT_NOTE' || docType === 'SIMPLIFIED'
    );
    setClientVatResult(null);
    setEditingInvoice(null);
    setDeliveryNoteMode(false);
    setMode('CREATE');

    const resolvedDic = matchedClient?.dic || draft.clientDic || '';
    if (resolvedDic) {
      checkVatDic(resolvedDic)
        .then((res) => setClientVatResult(res))
        .catch(() => {});
    }

    const targetLabel = matchedClient?.name || draft.clientName || 'nového odběratele';
    notify(
      `AI připravilo návrh dokladu pro ${targetLabel} (${nextItems.length} ${
        nextItems.length === 1 ? 'položka' : nextItems.length < 5 ? 'položky' : 'položek'
      })${draft.aresEnriched ? ' + doplněno z ARES' : ''}. Zkontrolujte a vystavte.`
    );
  };

  useEffect(() => {
    if (initialCreateTrigger > 0) {
      startNewInvoice(prefillClient);
      onClearPrefillClient?.();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialCreateTrigger]);

  useEffect(() => {
    if (initialAiDraft) {
      applyAiInvoiceDraft(initialAiDraft);
      onConsumeAiDraft?.();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialAiDraft]);

  useEffect(() => {
    if (listResetTrigger > 0) {
      setEditingInvoice(null);
      setSelectedInvoiceId(null);
      setDeliveryNoteMode(false);
      setMode('LIST');
    }
  }, [listResetTrigger]);

  useEffect(() => {
    setSelectedBulkIds(new Set());
    if (mode === 'CREATE') {
      setInvoiceNumberManuallyEdited(false);
      setInvoiceTemplate(activeCompany?.invoiceTemplate || 'CLASSIC');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeCompany?.id]);

  useEffect(() => {
    if (mode === 'CREATE' && documentType === 'INVOICE' && !invoiceNumberManuallyEdited) {
      setInvoiceNumber(nextSequentialInvoiceNumber);
      setVariableSymbol(nextSequentialInvoiceNumber.replace(/\D/g, ''));
    }
  }, [mode, documentType, nextSequentialInvoiceNumber, invoiceNumberManuallyEdited]);

  const filteredInvoices = useMemo(() => {
    const q = deferredSearch.trim();
    const filtered = companyInvoices.filter((inv) => {
      if (statusFilter === 'OVERDUE' && !isInvoiceOverdue(inv)) return false;
      if (
        statusFilter === 'RECURRING' &&
        (!inv.recurringInterval || inv.recurringInterval === 'NONE')
      ) {
        return false;
      }
      if (statusFilter === 'SIMPLIFIED' && inv.documentType !== 'SIMPLIFIED') {
        return false;
      }
      if (
        statusFilter === 'NON_TAX' &&
        inv.documentType !== 'QUOTE' &&
        inv.documentType !== 'PROFORMA' &&
        inv.documentType !== 'CREDIT_NOTE'
      ) {
        return false;
      }
      if (
        statusFilter !== 'ALL' &&
        statusFilter !== 'OVERDUE' &&
        statusFilter !== 'RECURRING' &&
        statusFilter !== 'NON_TAX' &&
        statusFilter !== 'SIMPLIFIED' &&
        inv.status !== statusFilter
      ) {
        return false;
      }
      if (!q) return true;
      const itemsText = (inv.items || [])
        .map((it) => `${it.name || ''} ${it.sku || ''}`)
        .join(' ');
      return matchesFulltextQuery(
        [
          inv.invoiceNumber,
          inv.variableSymbol,
          inv.clientName,
          inv.clientIco,
          inv.clientDic,
          inv.clientCity,
          inv.clientStreet,
          inv.clientEmail,
          inv.note,
          inv.introText,
          inv.relatedInvoiceNumber,
          inv.issueDate,
          inv.totalWithVat,
          itemsText,
        ],
        q
      );
    });

    return [...filtered].sort((a, b) => {
      switch (sortBy) {
        case 'NUMBER_ASC':
          return compareInvoicesByNumber(a, b, 'asc');
        case 'DATE_DESC':
          return (
            (b.issueDate || '').localeCompare(a.issueDate || '') ||
            compareInvoicesByNumber(a, b, 'desc')
          );
        case 'DATE_ASC':
          return (
            (a.issueDate || '').localeCompare(b.issueDate || '') ||
            compareInvoicesByNumber(a, b, 'asc')
          );
        case 'AMOUNT_DESC':
          return b.totalWithVat - a.totalWithVat || compareInvoicesByNumber(a, b, 'desc');
        case 'AMOUNT_ASC':
          return a.totalWithVat - b.totalWithVat || compareInvoicesByNumber(a, b, 'asc');
        case 'NUMBER_DESC':
        default:
          return compareInvoicesByNumber(a, b, 'desc');
      }
    });
  }, [companyInvoices, statusFilter, deferredSearch, sortBy]);

  const selectedBulkInvoices = useMemo(
    () => companyInvoices.filter((inv) => selectedBulkIds.has(inv.id)),
    [companyInvoices, selectedBulkIds]
  );

  const allFilteredInvoicesSelected =
    filteredInvoices.length > 0 && filteredInvoices.every((inv) => selectedBulkIds.has(inv.id));

  const toggleSelectInvoice = (id: string) => {
    setSelectedBulkIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAllFilteredInvoices = () => {
    setSelectedBulkIds((prev) => {
      const next = new Set(prev);
      if (allFilteredInvoicesSelected) {
        filteredInvoices.forEach((inv) => next.delete(inv.id));
      } else {
        filteredInvoices.forEach((inv) => next.add(inv.id));
      }
      return next;
    });
  };

  const handleBulkApplyInvoiceEdit = async (patch: BulkInvoicePatch) => {
    if (!workspace || selectedBulkInvoices.length === 0 || bulkBusy) return;
    setBulkBusy(true);
    try {
      await bulkUpdateInvoices(workspace.id, selectedBulkInvoices, patch);
      setBulkEditOpen(false);
      setSelectedBulkIds(new Set());
      notify(`Hromadně upraveno ${selectedBulkInvoices.length} faktur.`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Hromadná úprava faktur selhala.', 'error');
    } finally {
      setBulkBusy(false);
    }
  };

  const handleBulkMarkInvoicesPaid = async () => {
    if (!workspace || selectedBulkInvoices.length === 0 || bulkBusy) return;
    const targets = selectedBulkInvoices.filter(
      (i) => i.status !== 'PAID' && i.status !== 'CANCELLED'
    );
    if (targets.length === 0) {
      notify('Všechny vybrané faktury jsou již uhrazené nebo stornované.', 'info');
      return;
    }
    setBulkBusy(true);
    try {
      await bulkUpdateInvoices(workspace.id, targets, { status: 'PAID', paidDate: toIsoDate() });
      setSelectedBulkIds(new Set());
      notify(`Označeno ${targets.length} faktur jako uhrazené.`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Hromadné označení úhrady selhalo.', 'error');
    } finally {
      setBulkBusy(false);
    }
  };

  const handleBulkCancelInvoices = async () => {
    if (!workspace || selectedBulkInvoices.length === 0 || bulkBusy) return;
    const targets = selectedBulkInvoices.filter((i) => i.status !== 'CANCELLED');
    if (targets.length === 0) {
      notify('Všechny vybrané faktury jsou již stornované.', 'info');
      return;
    }
    setBulkBusy(true);
    try {
      await bulkUpdateInvoices(workspace.id, targets, { status: 'CANCELLED' });
      setSelectedBulkIds(new Set());
      notify(`Stornováno ${targets.length} dokladů.`, 'info');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Hromadné stornování selhalo.', 'error');
    } finally {
      setBulkBusy(false);
    }
  };

  const handleBulkConfirmDeleteInvoices = async () => {
    if (!workspace || selectedBulkInvoices.length === 0 || bulkBusy) return;
    setBulkBusy(true);
    try {
      const deletedIds = selectedBulkInvoices
        .filter((i) => i.status === 'CANCELLED')
        .map((i) => i.id);
      const { deletedCount, skippedCount } = await bulkDeleteInvoices(
        workspace.id,
        selectedBulkInvoices
      );
      if (selectedInvoiceId && deletedIds.includes(selectedInvoiceId)) {
        setSelectedInvoiceId(null);
      }
      setBulkDeleteOpen(false);
      setSelectedBulkIds(new Set());
      notify(
        skippedCount > 0
          ? `Trvale smazáno ${deletedCount} stornovaných dokladů. Přeskočeno ${skippedCount} nestornovaných (smazat lze jen stornované doklady).`
          : `Trvale smazáno ${deletedCount} dokladů.`,
        'info'
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Hromadné smazání faktur selhalo.', 'error');
    } finally {
      setBulkBusy(false);
    }
  };

  const handleBulkDownloadInvoicesPdfZip = async () => {
    if (!activeCompany || selectedBulkInvoices.length === 0 || bulkZipBusy) return;
    setBulkZipBusy(true);
    try {
      const { generateInvoicePdfBytes } = await import('../lib/pdfExport');
      const entries: ZipEntryInput[] = [];
      const usedNames = new Set<string>();
      const sanitize = (text: string) =>
        (text || '')
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .replace(/[^a-zA-Z0-9._-]+/g, '_')
          .replace(/_+/g, '_')
          .replace(/^_|_$/g, '');

      for (const inv of selectedBulkInvoices) {
        const pdfBytes = await generateInvoicePdfBytes(inv, activeCompany, palette);
        const num = sanitize(inv.invoiceNumber || inv.id);
        const client = sanitize(inv.clientName || 'odberatel').slice(0, 28);
        let fileName = `${num}_${client}.pdf`;
        let dup = 2;
        while (usedNames.has(fileName)) {
          fileName = `${num}_${client}_${dup++}.pdf`;
        }
        usedNames.add(fileName);
        entries.push({ name: fileName, data: pdfBytes });
      }

      const zipBlob = buildZipBlob(entries);
      downloadBlob(zipBlob, `faktury_pdf_${toIsoDate()}.zip`);
      notify(`Staženo ${entries.length} faktur v ZIP archivu.`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Vytvoření ZIP archivu selhalo.', 'error');
    } finally {
      setBulkZipBusy(false);
    }
  };

  const effectiveDraftVatPayer = (activeCompany?.vatPayer ?? true) && !reverseCharge;
  const draftTotals = useMemo(
    () => calculateInvoiceTotals(items, effectiveDraftVatPayer),
    [items, effectiveDraftVatPayer]
  );

  const draftPreviewInvoice = useMemo<Invoice>(() => {
    const fxVal = currency === 'CZK' ? 1 : Number(exchangeRate.replace(',', '.')) || 1;
    const isSimplifiedDraft = documentType === 'SIMPLIFIED';
    const previewItems: InvoiceLineItem[] = items.filter(
      (i) => i.name.trim().length > 0 || i.unitPrice > 0
    );
    const resolvedLegal = reverseCharge
      ? toggleLegalClause(legalNotice, REVERSE_CHARGE_LEGAL_TEXT, true)
      : legalNotice.trim();
    const resolvedStatus: InvoiceStatus =
      mode === 'EDIT' && editingInvoice
        ? editingInvoice.status
        : markPaidImmediately
          ? 'PAID'
          : 'ISSUED';

    return {
      id: editingInvoice?.id || 'draft-preview',
      workspaceId: workspace?.id || '',
      memberEmails: workspace?.memberEmails || [],
      companyId: activeCompany?.id || '',
      companyName: activeCompany?.name || 'Dodavatel',
      companyIco: activeCompany?.ico || '',
      companyDic: activeCompany?.dic || '',
      companyAddress: activeCompany ? formatCompanyAddress(activeCompany) : '',
      companyBankAccount: activeCompany?.bankAccount || '',
      companyIban:
        activeCompany?.iban?.trim() ||
        (activeCompany?.bankAccount ? czechAccountToIban(activeCompany.bankAccount) || '' : ''),
      invoiceNumber: invoiceNumber.trim() || nextSequentialInvoiceNumber,
      variableSymbol: variableSymbol.trim() || invoiceNumber.replace(/\D/g, ''),
      documentType,
      reverseCharge,
      relatedInvoiceNumber: relatedInvoiceNumber.trim(),
      recurringInterval,
      clientEmail: clientEmail.trim(),
      issueDate,
      taxDate,
      dueDate,
      paymentMethod,
      status: resolvedStatus,
      clientId: matchedExistingClient?.id || clientId,
      clientName:
        clientName.trim() ||
        (isSimplifiedDraft ? 'Konečný zákazník (Prodejka)' : 'Název odběratele'),
      clientIco: clientIco.trim(),
      clientDic: clientDic.trim(),
      clientStreet: clientStreet.trim(),
      clientCity: clientCity.trim(),
      clientZip: clientZip.trim(),
      currency,
      exchangeRate: fxVal,
      legalNotice: resolvedLegal,
      totalWithoutVat: draftTotals.totalWithoutVat,
      totalVat: draftTotals.totalVat,
      totalWithVat: draftTotals.totalWithVat,
      paidAmount: resolvedStatus === 'PAID' ? draftTotals.totalWithVat : 0,
      paidDate: resolvedStatus === 'PAID' ? issueDate : '',
      matchedTransactionId: editingInvoice?.matchedTransactionId || '',
      introText: introText.trim(),
      note: note.trim(),
      deductedFromStock: deductFromStock,
      exportedToPohoda: false,
      invoiceTemplate,
      items:
        previewItems.length > 0
          ? previewItems
          : [
              {
                inventoryItemId: '',
                warehouseId: '',
                sku: '',
                name: 'Zatím bez položek — vyplňte řádek výše',
                quantity: 1,
                unit: 'ks',
                unitPrice: 0,
                vatRate: effectiveDraftVatPayer ? 21 : 0,
                discountPercent: 0,
              },
            ],
    };
  }, [
    workspace,
    activeCompany,
    editingInvoice,
    mode,
    invoiceNumber,
    nextSequentialInvoiceNumber,
    variableSymbol,
    documentType,
    reverseCharge,
    relatedInvoiceNumber,
    recurringInterval,
    clientEmail,
    issueDate,
    taxDate,
    dueDate,
    paymentMethod,
    markPaidImmediately,
    matchedExistingClient,
    clientId,
    clientName,
    clientIco,
    clientDic,
    clientStreet,
    clientCity,
    clientZip,
    currency,
    exchangeRate,
    legalNotice,
    draftTotals,
    introText,
    note,
    deductFromStock,
    invoiceTemplate,
    items,
    effectiveDraftVatPayer,
  ]);

  type ClientSuggestionEntry = {
    key: string;
    clientId: string;
    name: string;
    ico: string;
    dic: string;
    street: string;
    city: string;
    zip: string;
    email: string;
    source: 'SAVED' | 'INVOICE';
  };

  const clientAutocompletePool = useMemo<ClientSuggestionEntry[]>(() => {
    const list: ClientSuggestionEntry[] = [];
    const seenIco = new Set<string>();
    const seenName = new Set<string>();

    for (const c of clients) {
      const cleanName = (c.name || '').trim();
      if (!cleanName) continue;
      const cleanIco = (c.ico || '').replace(/\D/g, '');
      const nameKey = normalizeSearchText(cleanName);
      if (cleanIco.length >= 6) seenIco.add(cleanIco);
      if (nameKey) seenName.add(nameKey);
      list.push({
        key: `saved:${c.id}`,
        clientId: c.id,
        name: cleanName,
        ico: c.ico || '',
        dic: c.dic || '',
        street: c.street || '',
        city: c.city || '',
        zip: c.zip || '',
        email: c.email || '',
        source: 'SAVED',
      });
    }

    for (const inv of invoices) {
      if (inv.documentType === 'SIMPLIFIED') continue;
      const cleanName = (inv.clientName || '').trim();
      if (!cleanName || /^kone[čc]n[ýy]\s+z[áa]kazn[íi]k/i.test(cleanName)) continue;
      const cleanIco = (inv.clientIco || '').replace(/\D/g, '');
      const nameKey = normalizeSearchText(cleanName);
      if ((cleanIco.length >= 6 && seenIco.has(cleanIco)) || (nameKey && seenName.has(nameKey))) {
        continue;
      }
      if (cleanIco.length >= 6) seenIco.add(cleanIco);
      if (nameKey) seenName.add(nameKey);
      list.push({
        key: `inv:${inv.id}`,
        clientId: '',
        name: cleanName,
        ico: inv.clientIco || '',
        dic: inv.clientDic || '',
        street: inv.clientStreet || '',
        city: inv.clientCity || '',
        zip: inv.clientZip || '',
        email: inv.clientEmail || '',
        source: 'INVOICE',
      });
    }

    return list;
  }, [clients, invoices]);

  const clientSuggestions = useMemo(() => {
    const q = clientName.trim();
    if (!q) return clientAutocompletePool.slice(0, 8);
    const normQ = normalizeSearchText(q);
    return clientAutocompletePool
      .filter((entry) =>
        matchesFulltextQuery(
          [entry.name, entry.ico, entry.dic, entry.city, entry.street, entry.email],
          q
        )
      )
      .sort((a, b) => {
        const aName = normalizeSearchText(a.name);
        const bName = normalizeSearchText(b.name);
        const aStarts = aName.startsWith(normQ) ? 1 : 0;
        const bStarts = bName.startsWith(normQ) ? 1 : 0;
        if (bStarts !== aStarts) return bStarts - aStarts;
        if (a.source !== b.source) return a.source === 'SAVED' ? -1 : 1;
        return a.name.localeCompare(b.name, 'cs');
      })
      .slice(0, 8);
  }, [clientAutocompletePool, clientName]);

  const applyClientSuggestion = (entry: ClientSuggestionEntry) => {
    setClientId(entry.clientId);
    setClientName(entry.name);
    setClientIco(entry.ico);
    setClientDic(entry.dic);
    setClientStreet(entry.street);
    setClientCity(entry.city);
    setClientZip(entry.zip);
    setClientEmail(entry.email);
    setClientVatResult(null);
    setSaveClientOnIssue(false);
    setClientSuggestOpen(false);
    setClientSuggestIndex(0);
  };

  const handleSelectClient = (id: string) => {
    setClientId(id);
    setSaveClientOnIssue(false);
    setClientSuggestOpen(false);
    const c = clients.find((x) => x.id === id);
    if (!c) return;
    setClientName(c.name);
    setClientIco(c.ico);
    setClientDic(c.dic);
    setClientStreet(c.street);
    setClientCity(c.city);
    setClientZip(c.zip);
    setClientEmail(c.email || '');
  };

  const runClientVatCheck = async (dicInput: string) => {
    const clean = dicInput.replace(/\s+/g, '').toUpperCase();
    if (!/^[A-Z]{2}[A-Z0-9]{2,14}$/.test(clean)) {
      notify('Zadejte platné DIČ odběratele (např. CZ27082440).', 'error');
      return;
    }
    setVatBusy(true);
    try {
      const res = await checkVatDic(clean);
      setClientVatResult(res);
      if (res.adis?.status === 'UNRELIABLE') {
        notify(`POZOR: Odběratel ${clean} je NESPOLEHLIVÝ PLÁTCE DPH!`, 'error');
      } else if (res.adis?.status === 'RELIABLE' || res.vies?.valid) {
        notify(`DIČ odběratele ${clean} ověřeno v ADIS / VIES.`);
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lustrace DIČ selhala.', 'error');
    } finally {
      setVatBusy(false);
    }
  };

  const handleInlineAres = async () => {
    const clean = clientIco.replace(/\D/g, '');
    if (clean.length !== 8) {
      notify('Zadejte 8místné IČO odběratele.', 'error');
      return;
    }
    setAresBusy(true);
    setClientVatResult(null);
    try {
      const s = await lookupAres(clean);
      const nextDic = s.dic || clientDic;
      const existingByIco = clients.find((c) => c.ico.replace(/\D/g, '') === s.ico.replace(/\D/g, ''));
      setClientId(existingByIco ? existingByIco.id : '');
      setClientIco(s.ico);
      setClientDic(nextDic);
      setClientName(s.name || clientName);
      setClientStreet(s.street || clientStreet);
      setClientCity(s.city || clientCity);
      setClientZip(s.zip || clientZip);
      if (existingByIco && !clientEmail.trim() && existingByIco.email) {
        setClientEmail(existingByIco.email);
      }
      setSaveClientOnIssue(!existingByIco);
      notify(
        existingByIco
          ? `Načteno z ARES: ${s.name} (již uložen mezi klienty)`
          : `Načteno z ARES: ${s.name} — můžete uložit mezi klienty.`
      );
      if (nextDic && /^[A-Z]{2}[A-Z0-9]{2,14}$/.test(nextDic.replace(/\s+/g, '').toUpperCase())) {
        void runClientVatCheck(nextDic);
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Dotaz na ARES selhal.', 'error');
    } finally {
      setAresBusy(false);
    }
  };

  const handleSaveClientInline = async () => {
    if (!workspace || isReadOnlyAccountant || savingClientInline) return;
    const cleanName = clientName.trim();
    if (!cleanName) {
      notify('Vyplňte název odběratele před uložením mezi klienty.', 'error');
      return;
    }
    setSavingClientInline(true);
    try {
      const savedId = await saveClient(workspace, {
        name: cleanName,
        ico: clientIco.trim(),
        dic: clientDic.trim(),
        street: clientStreet.trim(),
        city: clientCity.trim(),
        zip: clientZip.trim(),
        country: 'Česká republika',
        email: clientEmail.trim(),
        phone: '',
        bankAccount: '',
        notes: 'Uloženo z formuláře faktury',
      });
      setClientId(savedId);
      setSaveClientOnIssue(false);
      notify(`Odběratel ${cleanName} byl uložen mezi klienty.`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Uložení klienta selhalo.', 'error');
    } finally {
      setSavingClientInline(false);
    }
  };

  const addStockItemLine = (stockItemId: string) => {
    const stock = accessibleItems.find((i) => i.id === stockItemId);
    if (!stock) return;
    setItems((prev) => {
      const cleaned = prev.filter((l) => l.name.trim().length > 0 || l.unitPrice > 0);
      return [
        ...cleaned,
        {
          inventoryItemId: stock.id,
          warehouseId: stock.warehouseId,
          sku: stock.sku,
          name: stock.name,
          quantity: 1,
          unit: stock.unit || 'ks',
          unitPrice: stock.salePrice,
          vatRate: activeCompany?.vatPayer ? stock.vatRate : 0,
          discountPercent: 0,
        },
      ];
    });
  };

  const updateLine = (idx: number, patch: Partial<InvoiceLineItem>) => {
    setItems((prev) => prev.map((line, i) => (i === idx ? { ...line, ...patch } : line)));
  };

  const executeSaveInvoice = async () => {
    if (!workspace || !activeCompany || isReadOnlyAccountant) return;
    const isSimplified = documentType === 'SIMPLIFIED';
    const resolvedClientName =
      clientName.trim() || (isSimplified ? 'Konečný zákazník (Prodejka)' : '');
    const parsedFx = currency === 'CZK' ? 1 : Number(exchangeRate.replace(',', '.')) || 0;

    setSaving(true);
    try {
      let resolvedClientId = matchedExistingClient?.id || clientId;
      if (
        !matchedExistingClient &&
        saveClientOnIssue &&
        !isSimplified &&
        resolvedClientName
      ) {
        try {
          resolvedClientId = await saveClient(workspace, {
            name: resolvedClientName,
            ico: clientIco.trim(),
            dic: clientDic.trim(),
            street: clientStreet.trim(),
            city: clientCity.trim(),
            zip: clientZip.trim(),
            country: 'Česká republika',
            email: clientEmail.trim(),
            phone: '',
            bankAccount: '',
            notes: 'Uloženo při vystavení faktury',
          });
          setClientId(resolvedClientId);
          setSaveClientOnIssue(false);
        } catch (clientErr) {
          console.warn('Auto save client on issue failed:', clientErr);
        }
      }

      const payload = {
        company: activeCompany,
        documentType,
        invoiceNumber,
        variableSymbol,
        issueDate,
        taxDate,
        dueDate,
        paymentMethod,
        currency,
        exchangeRate: parsedFx,
        reverseCharge,
        legalNotice: reverseCharge
          ? toggleLegalClause(legalNotice, REVERSE_CHARGE_LEGAL_TEXT, true)
          : legalNotice.trim(),
        relatedInvoiceNumber: relatedInvoiceNumber.trim(),
        recurringInterval,
        clientId: resolvedClientId,
        clientName: resolvedClientName,
        clientIco,
        clientDic,
        clientStreet,
        clientCity,
        clientZip,
        clientEmail: clientEmail.trim(),
        introText: introText.trim(),
        note,
        deductFromStock:
          documentType === 'QUOTE' || documentType === 'PROFORMA' ? false : deductFromStock,
        markPaidImmediately: mode === 'CREATE' && markPaidImmediately,
        invoiceTemplate,
        items,
      };

      const label = getDocumentTypeShortLabel(documentType);

      if (mode === 'EDIT' && editingInvoice) {
        const updatedId = await editInvoice({
          workspace,
          originalInvoice: editingInvoice,
          inventory,
          isAdmin: isCurrentUserAdmin,
          payload,
          existingCompanyInvoices: companyInvoices,
        });
        notify(`Změny na dokladu ${invoiceNumber} byly uloženy.`);
        setEditingInvoice(null);
        setSelectedInvoiceId(updatedId);
        setDeliveryNoteMode(false);
        setMode('DETAIL');
      } else {
        const newId = await issueInvoice({
          workspace,
          inventory,
          payload,
          existingCompanyInvoices: companyInvoices,
        });
        notify(
          `${label} ${invoiceNumber} byla vystavena${markPaidImmediately ? ' a označena jako uhrazená' : ''}.`
        );
        setSelectedInvoiceId(newId);
        setDeliveryNoteMode(false);
        setMode('DETAIL');
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Uložení dokladu selhalo.', 'error');
    } finally {
      setSaving(false);
      setNegativeStockWarning(null);
    }
  };

  const handleIssueInvoice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!workspace || !activeCompany || isReadOnlyAccountant) return;
    const isSimplified = documentType === 'SIMPLIFIED';
    const resolvedClientName =
      clientName.trim() || (isSimplified ? 'Konečný zákazník (Prodejka)' : '');
    if (!resolvedClientName) {
      notify('Vyplňte název odběratele.', 'error');
      return;
    }
    const parsedFx = currency === 'CZK' ? 1 : Number(exchangeRate.replace(',', '.')) || 0;
    if (currency !== 'CZK' && parsedFx <= 0) {
      notify('Zadejte platný směnný kurz v Kč nebo jej načtěte z ČNB.', 'error');
      return;
    }
    const totalWithVatCzk = round2(draftTotals.totalWithVat * parsedFx);
    if (isSimplified && totalWithVatCzk > 10000) {
      notify(
        'Prodejka (zjednodušený daňový doklad) může být dle § 30a ZDPH max. do 10 000 Kč s DPH. Přepněte typ na standardní fakturu.',
        'error'
      );
      return;
    }

    if (duplicateInvoiceConflict) {
      notify(
        duplicateInvoiceConflict.status === 'PAID'
          ? `Číslo faktury ${invoiceNumber.trim()} již existuje a je uhrazeno (${duplicateInvoiceConflict.clientName}). Nelze jej znovu použít.`
          : `Číslo dokladu ${invoiceNumber.trim()} již existuje (${duplicateInvoiceConflict.clientName}). Zvolte jiné číslo.`,
        'error'
      );
      return;
    }

    if (
      mode === 'CREATE' &&
      (documentType === 'INVOICE' || documentType === 'SIMPLIFIED') &&
      deductFromStock
    ) {
      const invMap = new Map(inventory.map((i) => [i.id, i]));
      const quantities = new Map<string, number>();
      for (const line of items) {
        if (line.name.trim().length === 0 || line.quantity <= 0) continue;
        if (line.inventoryItemId && invMap.has(line.inventoryItemId)) {
          quantities.set(
            line.inventoryItemId,
            round2((quantities.get(line.inventoryItemId) || 0) + round2(line.quantity))
          );
        }
      }
      const warnings: NegativeStockWarningItem[] = [];
      for (const [itemId, qty] of quantities.entries()) {
        const stockItem = invMap.get(itemId);
        if (!stockItem) continue;
        const available = round2(stockItem.quantity);
        const after = round2(available - qty);
        if (after < 0) {
          warnings.push({
            itemId,
            name: stockItem.name,
            sku: stockItem.sku,
            unit: stockItem.unit || 'ks',
            available,
            invoiced: qty,
            after,
          });
        }
      }
      if (warnings.length > 0) {
        setNegativeStockWarning(warnings);
        return;
      }
    }

    await executeSaveInvoice();
  };

  const handleSendEmail = (inv: Invoice, isReminder: boolean) => {
    setEmailModalState({ invoice: inv, isReminder });
  };

  const handleDownloadIsdoc = async (inv: Invoice) => {
    if (!activeCompany) return;
    try {
      const { generateIsdocXml } = await import('../lib/isdocAndTaxXml');
      const xml = generateIsdocXml(inv, activeCompany);
      downloadTextFile(xml, `${inv.invoiceNumber}.isdoc`, 'application/xml;charset=utf-8');
      notify(`Elektronická faktura ${inv.invoiceNumber}.isdoc (ISDOC 6.0.2) byla stažena.`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Generování ISDOC selhalo.', 'error');
    }
  };

  const handleMarkPaid = async (inv: Invoice) => {
    if (!workspace || markingPaidId) return;
    setMarkingPaidId(inv.id);
    try {
      await markInvoicePaid(workspace.id, inv);
      if (editingInvoice && editingInvoice.id === inv.id) {
        setEditingInvoice({
          ...editingInvoice,
          status: 'PAID',
          paidAmount: inv.totalWithVat,
          paidDate: toIsoDate(),
        });
      }
      notify(`Faktura ${inv.invoiceNumber} označena jako uhrazená.`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Akce se nezdařila.', 'error');
    } finally {
      setMarkingPaidId(null);
    }
  };

  const handleMarkUnpaid = async (inv: Invoice) => {
    if (!workspace || markingPaidId) return;
    setMarkingPaidId(inv.id);
    try {
      await markInvoiceUnpaid(workspace.id, inv);
      if (editingInvoice && editingInvoice.id === inv.id) {
        setEditingInvoice({
          ...editingInvoice,
          status: 'ISSUED',
          paidAmount: 0,
          paidDate: '',
          matchedTransactionId: '',
        });
      }
      notify(`Úhrada faktury ${inv.invoiceNumber} byla zrušena (stav: Neuhrazeno).`, 'info');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Zrušení úhrady se nezdařilo.', 'error');
    } finally {
      setMarkingPaidId(null);
    }
  };

  const handleCancel = async (inv: Invoice) => {
    if (!workspace) return;
    try {
      const result = await cancelInvoice(workspace.id, inv);
      if (result.alreadyCancelled) {
        notify(`Doklad ${inv.invoiceNumber} už byl stornován, nic se nezměnilo.`, 'info');
      } else {
        notify(
          `Faktura ${inv.invoiceNumber} byla stornována.` +
            (result.returnedItemCount > 0 ? ` Sklad upraven u ${result.returnedItemCount} položek.` : '') +
            (result.releasedTransactionCount > 0
              ? ` Uvolněno ${result.releasedTransactionCount} bankovních plateb k novému spárování.`
              : ''),
          'info'
        );
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Storno selhalo.', 'error');
    }
  };

  const handleConfirmDeleteCancelled = async () => {
    if (!workspace || !deleteConfirmInvoice) return;
    setDeletingInvoice(true);
    try {
      const num = deleteConfirmInvoice.invoiceNumber;
      const deletedId = deleteConfirmInvoice.id;
      await deleteCancelledInvoice(workspace.id, deleteConfirmInvoice);
      setDeleteConfirmInvoice(null);
      if (selectedInvoiceId === deletedId) {
        setSelectedInvoiceId(null);
        setMode('LIST');
      }
      notify(`Stornovaná faktura ${num} byla trvale smazána ze seznamu.`, 'info');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Smazání faktury selhalo.', 'error');
    } finally {
      setDeletingInvoice(false);
    }
  };

  const emailModalNode = emailModalState ? (
    <InvoiceEmailModal
      invoice={emailModalState.invoice}
      company={activeCompany}
      clients={clients}
      workspaceId={workspace?.id || ''}
      isReminder={emailModalState.isReminder}
      onClose={() => setEmailModalState(null)}
      onSent={(msg) => notify(msg)}
      onError={(msg) => notify(msg, 'error')}
    />
  ) : null;

  const deleteConfirmModal = deleteConfirmInvoice ? (
    <div className="no-print fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div className="flex items-center gap-2 text-red-700">
          <Trash2 className="w-4 h-4 shrink-0" />
          <h3 className="text-base font-semibold">
            Smazat stornovanou fakturu {deleteConfirmInvoice.invoiceNumber}?
          </h3>
        </div>
        <p className="text-sm text-slate-600">
          Faktura pro odběratele <strong>{deleteConfirmInvoice.clientName}</strong> bude trvale
          odstraněna ze seznamu i ze sdílené databáze. Tuto akci nelze vrátit zpět.
        </p>
        <div className="pt-2 flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={deletingInvoice}
            onClick={() => setDeleteConfirmInvoice(null)}
            className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-900"
          >
            Zrušit
          </button>
          <button
            type="button"
            disabled={deletingInvoice}
            onClick={handleConfirmDeleteCancelled}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-red-600 hover:bg-red-700 rounded-lg disabled:opacity-60"
          >
            {deletingInvoice && <Loader2 className="w-4 h-4 animate-spin" />}
            Trvale smazat
          </button>
        </div>
      </div>
    </div>
  ) : null;

  const handleChangeInvoiceTemplate = async (inv: Invoice, tpl: InvoiceTemplateId) => {
    if (!workspace || inv.status === 'CANCELLED') return;
    try {
      await updateInvoiceTemplate(workspace.id, inv.id, tpl);
      notify('Vizuální šablona faktury byla změněna.');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Změna šablony selhala.', 'error');
    }
  };

  const handleFixVatRounding = async (inv: Invoice) => {
    if (!workspace || !activeCompany || inv.status === 'CANCELLED') return;
    setFixingVatRounding(true);
    try {
      const updatedId = await editInvoice({
        workspace,
        originalInvoice: inv,
        inventory,
        isAdmin: isCurrentUserAdmin,
        payload: {
          company: activeCompany,
          documentType: inv.documentType || 'INVOICE',
          invoiceNumber: inv.invoiceNumber,
          variableSymbol: inv.variableSymbol,
          issueDate: inv.issueDate,
          taxDate: inv.taxDate || inv.issueDate,
          dueDate: inv.dueDate,
          paymentMethod: inv.paymentMethod || 'BANK_TRANSFER',
          currency: inv.currency || 'CZK',
          exchangeRate: inv.exchangeRate && inv.exchangeRate > 0 ? inv.exchangeRate : 1,
          reverseCharge: Boolean(inv.reverseCharge),
          legalNotice: inv.legalNotice || '',
          relatedInvoiceNumber: inv.relatedInvoiceNumber || '',
          recurringInterval: inv.recurringInterval || 'NONE',
          clientId: inv.clientId || '',
          clientName: inv.clientName || '',
          clientIco: inv.clientIco || '',
          clientDic: inv.clientDic || '',
          clientStreet: inv.clientStreet || '',
          clientCity: inv.clientCity || '',
          clientZip: inv.clientZip || '',
          clientEmail: inv.clientEmail || '',
          introText: inv.introText || '',
          note: inv.note || '',
          deductFromStock: Boolean(inv.deductedFromStock),
          invoiceTemplate: inv.invoiceTemplate || activeCompany.invoiceTemplate || 'CLASSIC',
          items: inv.items,
        },
        existingCompanyInvoices: companyInvoices,
      });
      setSelectedInvoiceId(updatedId);
      notify(`Zaokrouhlení DPH na dokladu ${inv.invoiceNumber} bylo přepočítáno dle § 37 ZDPH.`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Přepočet DPH se nezdařil.', 'error');
    } finally {
      setFixingVatRounding(false);
    }
  };

  // DETAIL VIEW
  if (mode === 'DETAIL' && selectedInvoice) {
    const isVatPayer = selectedInvoice.totalVat > 0 || (activeCompany?.vatPayer ?? true);
    const activeTpl: InvoiceTemplateId = selectedInvoice.invoiceTemplate || 'CLASSIC';
    const selDocType: InvoiceDocumentType = selectedInvoice.documentType || 'INVOICE';
    const selOverdue = isInvoiceOverdue(selectedInvoice);
    const canConvert = selDocType === 'QUOTE' || selDocType === 'PROFORMA';
    const canCreditNote = selDocType === 'INVOICE' && selectedInvoice.status !== 'CANCELLED';
    const hasRecurring =
      Boolean(selectedInvoice.recurringInterval) && selectedInvoice.recurringInterval !== 'NONE';

    return (
      <div className="space-y-5">
        <div className="no-print flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => {
                setDeliveryNoteMode(false);
                setMode('LIST');
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg"
            >
              <ArrowLeft className="w-4 h-4" />
              Zpět na seznam
            </button>
            <div>
              <h1 className="text-lg font-bold text-slate-900 font-mono">
                {getDocumentTypeShortLabel(selDocType)} {selectedInvoice.invoiceNumber}
              </h1>
              <p className="text-xs text-slate-500">
                {selectedInvoice.clientName} ·{' '}
                {selectedInvoice.exportedToPohoda ? 'Exportováno do POHODY' : 'Zatím neexportováno'}
                {selectedInvoice.sentAt && ` · Odesláno ${formatDateCz(selectedInvoice.sentAt)}`}
                {selectedInvoice.reminderCount && selectedInvoice.reminderCount > 0
                  ? ` · ${selectedInvoice.reminderCount}× upomínka`
                  : ''}
                {hasRecurring && ` · ${getRecurringLabel(selectedInvoice.recurringInterval)}`}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!isReadOnlyAccountant && canConvert && selectedInvoice.status !== 'CANCELLED' && (
              <button
                type="button"
                onClick={() => startConvertToInvoice(selectedInvoice)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-blue-800 bg-blue-50 border border-blue-200 hover:bg-blue-100 rounded-lg"
              >
                <ArrowRightLeft className="w-4 h-4" />
                Převést na fakturu
              </button>
            )}
            {!isReadOnlyAccountant && canCreditNote && (
              <button
                type="button"
                onClick={() => startCreditNote(selectedInvoice)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg"
              >
                <FileMinus2 className="w-4 h-4" />
                Dobropis
              </button>
            )}
            {!isReadOnlyAccountant && hasRecurring && (
              <button
                type="button"
                onClick={() => startNextRecurringPeriod(selectedInvoice)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg"
              >
                <CalendarClock className="w-4 h-4" />
                Další období
              </button>
            )}
            {!isReadOnlyAccountant && selectedInvoice.status !== 'CANCELLED' && (
              <button
                type="button"
                onClick={() => handleSendEmail(selectedInvoice, false)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg"
              >
                <Mail className="w-4 h-4" />
                E-mail
              </button>
            )}
            {!isReadOnlyAccountant && selOverdue && selDocType !== 'QUOTE' && (
              <button
                type="button"
                onClick={() => handleSendEmail(selectedInvoice, true)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-amber-800 bg-amber-50 border border-amber-200 hover:bg-amber-100 rounded-lg"
              >
                <BellRing className="w-4 h-4" />
                Upomínka{selectedInvoice.reminderCount ? ` (${selectedInvoice.reminderCount + 1}.)` : ''}
              </button>
            )}
            {!isReadOnlyAccountant && selectedInvoice.status !== 'CANCELLED' && (
              <button
                type="button"
                onClick={() => startEditInvoice(selectedInvoice)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg"
              >
                <Edit3 className="w-4 h-4" />
                Upravit
              </button>
            )}
            {!isReadOnlyAccountant && (
              <button
                type="button"
                onClick={() => startDuplicateInvoice(selectedInvoice)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg"
              >
                <Copy className="w-4 h-4" />
                Duplikovat
              </button>
            )}
            {!isReadOnlyAccountant && selectedInvoice.status === 'ISSUED' && (
              <>
                <button
                  type="button"
                  onClick={() => handleMarkPaid(selectedInvoice)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-emerald-800 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 rounded-lg"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  Uhrazeno
                </button>
                <button
                  type="button"
                  onClick={() => handleCancel(selectedInvoice)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-red-700 bg-white border border-slate-200 hover:bg-red-50 rounded-lg"
                >
                  <Ban className="w-4 h-4" />
                  Stornovat
                </button>
              </>
            )}
            {!isReadOnlyAccountant && selectedInvoice.status === 'CANCELLED' && isCurrentUserAdmin && (
              <button
                type="button"
                onClick={() => setDeleteConfirmInvoice(selectedInvoice)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-red-700 bg-red-50 border border-red-200 hover:bg-red-100 rounded-lg"
              >
                <Trash2 className="w-4 h-4" />
                Smazat ze seznamu
              </button>
            )}
            {!deliveryNoteMode && (
              <>
                <button
                  type="button"
                  onClick={() => handleDownloadIsdoc(selectedInvoice)}
                  title="Stáhnout elektronickou fakturu ve standardu ISDOC 6.0.2 (.isdoc)"
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg"
                >
                  <FileCode2 className="w-4 h-4" />
                  ISDOC
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const { downloadPdfBytes, generateInvoicePdfBytes } = await import(
                      '../lib/pdfExport'
                    );
                    const pdf = await generateInvoicePdfBytes(selectedInvoice, activeCompany, palette);
                    downloadPdfBytes(pdf, `${selectedInvoice.invoiceNumber}.pdf`);
                    notify(`PDF dokladu ${selectedInvoice.invoiceNumber} bylo staženo.`);
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg"
                >
                  <Download className="w-4 h-4" />
                  Stáhnout PDF
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => window.print()}
              style={{ backgroundColor: palette.primary }}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white rounded-lg hover:opacity-95"
            >
              <Printer className="w-4 h-4" />
              {deliveryNoteMode ? 'Tisk dodacího listu A4' : 'Tisk / PDF A4'}
            </button>
          </div>
        </div>

        {/* Live template & Delivery Note switcher */}
        <div className="no-print bg-white border border-slate-200 rounded-xl p-3 flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200">
            <button
              type="button"
              onClick={() => setDeliveryNoteMode(false)}
              className={`inline-flex items-center gap-1.5 px-3 py-1 text-xs font-medium rounded-md transition-colors ${
                !deliveryNoteMode
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <FileText className="w-3.5 h-3.5" />
              {getDocumentTypeShortLabel(selDocType)}
            </button>
            <button
              type="button"
              onClick={() => setDeliveryNoteMode(true)}
              className={`inline-flex items-center gap-1.5 px-3 py-1 text-xs font-medium rounded-md transition-colors ${
                deliveryNoteMode
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <ClipboardList className="w-3.5 h-3.5" />
              Dodací list (bez cen)
            </button>
          </div>

          {!deliveryNoteMode && selectedInvoice.status !== 'CANCELLED' && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-medium text-slate-500 mr-1">Šablona:</span>
              {INVOICE_TEMPLATES.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => handleChangeInvoiceTemplate(selectedInvoice, t.id)}
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors ${
                    activeTpl === t.id
                      ? 'bg-slate-900 text-white'
                      : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                  }`}
                >
                  {t.labelCz}
                </button>
              ))}
            </div>
          )}
        </div>

        {(() => {
          const effectiveDetailVat =
            isVatPayer && !selectedInvoice.reverseCharge && selDocType !== 'QUOTE';
          const statutoryTotals = calculateInvoiceTotals(selectedInvoice.items, effectiveDetailVat);
          const vatDiff = round2(statutoryTotals.totalVat - selectedInvoice.totalVat);
          if (Math.abs(vatDiff) < 0.01 || selectedInvoice.status === 'CANCELLED') return null;
          const curr = (selectedInvoice.currency || 'CZK').toUpperCase();
          return (
            <div className="no-print bg-amber-50 border border-amber-300 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-start gap-2.5 text-xs text-amber-950">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold">
                    Zjištěn rozdíl v zaokrouhlení DPH (
                    {vatDiff > 0 ? '+' : ''}
                    {formatCzk(vatDiff, curr)}) oproti výpočtu dle § 37 zák. o DPH
                  </p>
                  <p className="text-amber-800 mt-0.5">
                    Doklad byl dříve uložen s řádkovým zaokrouhlením DPH ({formatCzk(selectedInvoice.totalVat, curr)}).
                    Dle § 37 odst. 1 písm. a) ZDPH a POHODY činí DPH ze součtu základu za sazbu{' '}
                    <strong>{formatCzk(statutoryTotals.totalVat, curr)}</strong> (celkem{' '}
                    <strong>{formatCzk(statutoryTotals.totalWithVat, curr)}</strong>).
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={fixingVatRounding}
                onClick={() => handleFixVatRounding(selectedInvoice)}
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-amber-600 hover:bg-amber-700 rounded-lg whitespace-nowrap shrink-0 disabled:opacity-60"
              >
                {fixingVatRounding && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Opravit zaokrouhlení DPH
              </button>
            </div>
          );
        })()}

        <InvoiceDocumentPreview
          invoice={selectedInvoice}
          company={activeCompany}
          palette={palette}
          vatPayer={isVatPayer}
          deliveryNoteMode={deliveryNoteMode}
        />
        {deleteConfirmModal}
        {emailModalNode}
      </div>
    );
  }

  // CREATE / EDIT VIEW
  if (mode === 'CREATE' || mode === 'EDIT') {
    const isEditing = mode === 'EDIT' && editingInvoice !== null;
    const fxNum = currency === 'CZK' ? 1 : Number(exchangeRate.replace(',', '.')) || 0;
    const isNonStockDoc = documentType === 'QUOTE' || documentType === 'PROFORMA';

    return (
      <form onSubmit={handleIssueInvoice} className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => {
                if (isEditing && editingInvoice) {
                  setSelectedInvoiceId(editingInvoice.id);
                  setEditingInvoice(null);
                  setMode('DETAIL');
                } else {
                  setMode('LIST');
                }
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg"
            >
              <ArrowLeft className="w-4 h-4" />
              Zpět
            </button>
            <div>
              <h1 className="text-xl font-bold text-slate-900">
                {isEditing
                  ? `Úprava dokladu ${editingInvoice.invoiceNumber}`
                  : `Nový doklad · ${getDocumentTypeShortLabel(documentType)}`}
              </h1>
              <p className="text-xs text-slate-500">
                {isEditing
                  ? 'Případná změna množství u skladových položek automaticky dorovná stav skladu.'
                  : `Vystavitel: ${activeCompany?.name} (${activeCompany?.vatPayer ? 'Plátce DPH' : 'Neplátce DPH'})`}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setDraftPreviewModalOpen(true)}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg whitespace-nowrap"
            >
              <Eye className="w-4 h-4" />
              Náhled faktury
            </button>
            <button
              type="submit"
              disabled={saving}
              style={{ backgroundColor: palette.primary }}
              className="inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-medium text-white rounded-lg hover:opacity-95 disabled:opacity-60 whitespace-nowrap"
            >
              {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <FilePlus2 className="w-4 h-4" />}
              {isEditing ? 'Uložit změny' : `Vystavit (${getDocumentTypeShortLabel(documentType)})`} ·{' '}
              {formatCzk(
                (documentType === 'CREDIT_NOTE' ? -1 : 1) * draftTotals.totalWithVat,
                currency
              )}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Document metadata */}
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-900">Údaje dokladu</h2>
              {relatedInvoiceNumber && (
                <span className="text-[11px] font-mono text-slate-600 bg-slate-100 px-2 py-0.5 rounded">
                  K dokladu {relatedInvoiceNumber}
                </span>
              )}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="col-span-2">
                <label className="block text-xs font-medium text-slate-700 mb-1">Typ dokladu</label>
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-1.5">
                  {(
                    [
                      ['INVOICE', 'Faktura'],
                      ['SIMPLIFIED', 'Prodejka'],
                      ['PROFORMA', 'Záloha'],
                      ['QUOTE', 'Nabídka'],
                      ['CREDIT_NOTE', 'Dobropis'],
                    ] as [InvoiceDocumentType, string][]
                  ).map(([tId, tLabel]) => (
                    <button
                      key={tId}
                      type="button"
                      onClick={() => handleDocumentTypeChange(tId)}
                      className={`px-2 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                        documentType === tId
                          ? 'bg-slate-900 border-slate-900 text-white'
                          : 'bg-white border-slate-200 text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      {tLabel}
                    </button>
                  ))}
                </div>
                {documentType === 'SIMPLIFIED' && (
                  <p className="text-[11px] text-emerald-700 mt-1.5">
                    Rychlý prodej na prodejně (zjednodušený daňový doklad dle § 30a ZDPH do 10 000 Kč s DPH) — odběratele není potřeba vyplňovat.
                  </p>
                )}
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Číslo dokladu *</label>
                <input
                  type="text"
                  required
                  value={invoiceNumber}
                  onChange={(e) => {
                    setInvoiceNumber(e.target.value);
                    setInvoiceNumberManuallyEdited(true);
                    setVariableSymbol(e.target.value.replace(/\D/g, ''));
                  }}
                  className={`w-full px-3 py-2 text-sm font-mono border rounded-lg ${
                    duplicateInvoiceConflict
                      ? 'border-red-400 bg-red-50/50 text-red-900 focus:outline-none focus:border-red-500'
                      : 'border-slate-200'
                  }`}
                />
                {duplicateInvoiceConflict && (
                  <p className="mt-1 text-[11px] font-medium text-red-600 leading-snug">
                    {duplicateInvoiceConflict.status === 'PAID'
                      ? `Číslo ${duplicateInvoiceConflict.invoiceNumber} již bylo uhrazeno (${duplicateInvoiceConflict.clientName}) — nelze jej znovu použít.`
                      : `Číslo ${duplicateInvoiceConflict.invoiceNumber} již existuje (${duplicateInvoiceConflict.clientName}) — zvolte jiné číslo.`}
                  </p>
                )}
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Variabilní symbol</label>
                <input
                  type="text"
                  value={variableSymbol}
                  onChange={(e) => setVariableSymbol(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Datum vystavení</label>
                <input
                  type="date"
                  value={issueDate}
                  onChange={(e) => {
                    setIssueDate(e.target.value);
                    setTaxDate(e.target.value);
                    setDueDate(addDaysIso(e.target.value, 14));
                  }}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  {documentType === 'QUOTE' ? 'Platnost nabídky do' : 'Datum splatnosti'}
                </label>
                <input
                  type="date"
                  value={dueDate}
                  onChange={(e) => setDueDate(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">DUZP</label>
                <input
                  type="date"
                  value={taxDate}
                  onChange={(e) => setTaxDate(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Způsob úhrady</label>
                <select
                  value={paymentMethod}
                  onChange={(e) => setPaymentMethod(e.target.value as PaymentMethod)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                >
                  <option value="BANK_TRANSFER">Bankovní převod</option>
                  <option value="CASH">Hotově</option>
                  <option value="CARD">Platební karta</option>
                </select>
              </div>

              {/* Currency + ČNB Exchange Rate */}
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Měna dokladu</label>
                <div className="relative">
                  <Globe className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <select
                    value={currency}
                    onChange={(e) => handleCurrencyChange(e.target.value)}
                    className="w-full pl-8 pr-3 py-2 text-sm font-medium border border-slate-200 rounded-lg bg-white"
                  >
                    {SUPPORTED_CURRENCIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Opakovaná fakturace
                </label>
                <select
                  value={recurringInterval}
                  onChange={(e) => setRecurringInterval(e.target.value as RecurringInterval)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                >
                  <option value="NONE">Jednorázová</option>
                  <option value="MONTHLY">Měsíčně</option>
                  <option value="QUARTERLY">Čtvrtletně</option>
                  <option value="YEARLY">Ročně</option>
                </select>
              </div>

              {currency !== 'CZK' && (
                <div className="col-span-2 bg-slate-50 border border-slate-200 rounded-lg p-3 flex flex-wrap items-end gap-2">
                  <div className="flex-1 min-w-[140px]">
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Kurz (1 {currency} = Kč){cnbDate ? ` · ČNB ${cnbDate}` : ''}
                    </label>
                    <input
                      type="number"
                      step="any"
                      min="0.0001"
                      value={exchangeRate}
                      onChange={(e) => setExchangeRate(e.target.value)}
                      className="w-full px-3 py-1.5 text-sm font-mono border border-slate-200 rounded-lg bg-white tabular-nums"
                    />
                  </div>
                  <button
                    type="button"
                    disabled={cnbBusy}
                    onClick={() => fetchCnbRate(currency)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg whitespace-nowrap"
                  >
                    {cnbBusy ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="w-3.5 h-3.5" />
                    )}
                    Načíst kurz ČNB
                  </button>
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Šablona PDF</label>
                <select
                  value={invoiceTemplate}
                  onChange={(e) => setInvoiceTemplate(e.target.value as InvoiceTemplateId)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                >
                  {INVOICE_TEMPLATES.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.labelCz}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Vázaný doklad č.
                </label>
                <input
                  type="text"
                  value={relatedInvoiceNumber}
                  onChange={(e) => setRelatedInvoiceNumber(e.target.value)}
                  placeholder="Volitelné (např. ZAL / původní FA)"
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                />
              </div>

              <div className="col-span-2 flex flex-wrap items-center gap-x-6 gap-y-2 pt-1">
                <label
                  className={`inline-flex items-center gap-2 text-xs font-medium cursor-pointer ${
                    isNonStockDoc ? 'text-slate-400' : 'text-slate-700'
                  }`}
                >
                  <input
                    type="checkbox"
                    disabled={isNonStockDoc}
                    checked={isNonStockDoc ? false : deductFromStock}
                    onChange={(e) => setDeductFromStock(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  {documentType === 'CREDIT_NOTE'
                    ? 'Vrátit zboží zpět na sklad'
                    : isNonStockDoc
                      ? 'Nabídky a zálohy neodepisují sklad'
                      : 'Automaticky odepsat ze skladu'}
                </label>

                {mode === 'CREATE' && (documentType === 'SIMPLIFIED' || paymentMethod === 'CASH' || paymentMethod === 'CARD') && (
                  <label className="inline-flex items-center gap-2 text-xs font-medium text-emerald-800 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={markPaidImmediately}
                      onChange={(e) => setMarkPaidImmediately(e.target.checked)}
                      className="rounded border-emerald-400"
                    />
                    Uhrazeno ihned na místě ({paymentMethod === 'CARD' ? 'kartou' : 'hotově'})
                  </label>
                )}

                {activeCompany?.vatPayer && (
                  <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={reverseCharge}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setReverseCharge(checked);
                        setLegalNotice((prev) =>
                          toggleLegalClause(prev, REVERSE_CHARGE_LEGAL_TEXT, checked)
                        );
                      }}
                      className="rounded border-slate-300"
                    />
                    Přenesená daňová povinnost (Reverse Charge)
                  </label>
                )}
              </div>

              {isEditing &&
                editingInvoice &&
                editingInvoice.status !== 'CANCELLED' &&
                documentType !== 'QUOTE' && (
                  <div
                    className={`col-span-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${
                      editingInvoice.status === 'PAID'
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                        : 'bg-slate-50 border-slate-200 text-slate-700'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      {editingInvoice.status === 'PAID' ? (
                        <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                      ) : (
                        <DollarSign className="w-4 h-4 text-slate-400 shrink-0" />
                      )}
                      <span>
                        Stav úhrady:{' '}
                        <strong>
                          {editingInvoice.status === 'PAID'
                            ? documentType === 'CREDIT_NOTE'
                              ? 'Vypořádáno'
                              : 'Uhrazeno'
                            : 'Neuhrazeno'}
                        </strong>
                        {editingInvoice.status === 'PAID' && editingInvoice.paidDate
                          ? ` (${formatDateCz(editingInvoice.paidDate)})`
                          : ''}
                      </span>
                    </div>
                    {editingInvoice.status === 'PAID' ? (
                      <button
                        type="button"
                        disabled={markingPaidId === editingInvoice.id}
                        onClick={() => handleMarkUnpaid(editingInvoice)}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-amber-800 bg-white border border-amber-300 hover:bg-amber-50 rounded-md disabled:opacity-60"
                      >
                        {markingPaidId === editingInvoice.id ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Undo2 className="w-3.5 h-3.5" />
                        )}
                        Zrušit úhradu
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={markingPaidId === editingInvoice.id}
                        onClick={() => handleMarkPaid(editingInvoice)}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-emerald-800 bg-white border border-emerald-300 hover:bg-emerald-50 rounded-md disabled:opacity-60"
                      >
                        {markingPaidId === editingInvoice.id ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <CheckCircle2 className="w-3.5 h-3.5" />
                        )}
                        Označit jako uhrazeno
                      </button>
                    )}
                  </div>
                )}
            </div>
          </div>

          {/* Client details with picker + ARES */}
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-900">Odběratel</h2>
              <select
                value={clientId}
                onChange={(e) => handleSelectClient(e.target.value)}
                className="max-w-[220px] px-2.5 py-1 text-xs border border-slate-200 rounded-lg bg-slate-50"
              >
                <option value="">Vybrat z adresáře…</option>
                {clients.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} {c.ico ? `(${c.ico})` : ''}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="col-span-2 flex items-end gap-2">
                <div className="flex-1">
                  <label className="block text-xs font-medium text-slate-700 mb-1">IČO odběratele</label>
                  <input
                    type="text"
                    value={clientIco}
                    onChange={(e) => setClientIco(e.target.value)}
                    placeholder="8místné IČO"
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                  />
                </div>
                <button
                  type="button"
                  onClick={handleInlineAres}
                  disabled={aresBusy}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap"
                >
                  {aresBusy ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Building2 className="w-3.5 h-3.5" />
                  )}
                  ARES
                </button>
              </div>

              <div className="col-span-2 relative">
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  {documentType === 'SIMPLIFIED'
                    ? 'Název odběratele (u prodejky volitelné)'
                    : 'Název odběratele *'}
                </label>
                <input
                  type="text"
                  required={documentType !== 'SIMPLIFIED'}
                  autoComplete="off"
                  value={clientName}
                  onFocus={() => {
                    if (clientAutocompletePool.length > 0) {
                      setClientSuggestOpen(true);
                      setClientSuggestIndex(0);
                    }
                  }}
                  onBlur={() => {
                    window.setTimeout(() => setClientSuggestOpen(false), 150);
                  }}
                  onChange={(e) => {
                    setClientName(e.target.value);
                    setClientId('');
                    setClientSuggestOpen(true);
                    setClientSuggestIndex(0);
                  }}
                  onKeyDown={(e) => {
                    if (!clientSuggestOpen || clientSuggestions.length === 0) return;
                    if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      setClientSuggestIndex((i) => (i + 1) % clientSuggestions.length);
                    } else if (e.key === 'ArrowUp') {
                      e.preventDefault();
                      setClientSuggestIndex(
                        (i) => (i - 1 + clientSuggestions.length) % clientSuggestions.length
                      );
                    } else if (e.key === 'Enter' && clientName.trim().length > 0) {
                      const picked = clientSuggestions[clientSuggestIndex];
                      if (picked && normalizeSearchText(picked.name) !== normalizeSearchText(clientName)) {
                        e.preventDefault();
                        applyClientSuggestion(picked);
                      }
                    } else if (e.key === 'Escape') {
                      setClientSuggestOpen(false);
                    }
                  }}
                  placeholder={
                    documentType === 'SIMPLIFIED'
                      ? 'Konečný zákazník (Prodejka)'
                      : 'Začněte psát název, IČO nebo město…'
                  }
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-slate-400"
                />

                {clientSuggestOpen && clientSuggestions.length > 0 && (
                  <div className="absolute left-0 right-0 top-full mt-1 z-30 bg-white border border-slate-200 rounded-lg shadow-lg overflow-hidden max-h-64 overflow-y-auto divide-y divide-slate-100">
                    {clientSuggestions.map((entry, idx) => {
                      const active = idx === clientSuggestIndex;
                      return (
                        <button
                          key={entry.key}
                          type="button"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            applyClientSuggestion(entry);
                          }}
                          onMouseEnter={() => setClientSuggestIndex(idx)}
                          className={`w-full px-3 py-2 text-left transition-colors flex items-center justify-between gap-2 ${
                            active ? 'bg-slate-100' : 'hover:bg-slate-50'
                          }`}
                        >
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-slate-900 truncate">
                              {entry.name}
                            </p>
                            <p className="text-[11px] text-slate-500 truncate tabular-nums">
                              {[
                                entry.ico ? `IČO ${entry.ico}` : '',
                                entry.city,
                                entry.email,
                              ]
                                .filter(Boolean)
                                .join(' · ') || 'Bez dalších údajů'}
                            </p>
                          </div>
                          <span
                            className={`shrink-0 text-[10px] font-medium px-1.5 py-0.5 rounded ${
                              entry.source === 'SAVED'
                                ? 'bg-emerald-50 text-emerald-700'
                                : 'bg-slate-100 text-slate-600'
                            }`}
                          >
                            {entry.source === 'SAVED' ? 'Uložený' : 'Z faktury'}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-xs font-medium text-slate-700">DIČ</label>
                  <button
                    type="button"
                    disabled={vatBusy || !clientDic.trim()}
                    onClick={() => runClientVatCheck(clientDic)}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-700 hover:text-slate-900 disabled:opacity-40"
                  >
                    {vatBusy ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <ShieldCheck className="w-3 h-3 text-emerald-700" />
                    )}
                    ADIS / VIES
                  </button>
                </div>
                <input
                  type="text"
                  value={clientDic}
                  onChange={(e) => setClientDic(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  E-mail odběratele
                </label>
                <input
                  type="email"
                  value={clientEmail}
                  onChange={(e) => setClientEmail(e.target.value)}
                  placeholder="fakturace@klient.cz"
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>

              {clientVatResult && (
                <div className="col-span-2">
                  <VatCheckPanel result={clientVatResult} compact />
                </div>
              )}

              <div className="col-span-2">
                <label className="block text-xs font-medium text-slate-700 mb-1">Ulice</label>
                <input
                  type="text"
                  value={clientStreet}
                  onChange={(e) => setClientStreet(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Město</label>
                <input
                  type="text"
                  value={clientCity}
                  onChange={(e) => setClientCity(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">PSČ</label>
                <input
                  type="text"
                  value={clientZip}
                  onChange={(e) => setClientZip(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                />
              </div>
            </div>

            {documentType !== 'SIMPLIFIED' && clientName.trim().length > 0 && (
              <div className="pt-2 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2">
                {matchedExistingClient ? (
                  <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    Odběratel je uložen v databázi klientů
                  </span>
                ) : (
                  <>
                    <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={saveClientOnIssue}
                        onChange={(e) => setSaveClientOnIssue(e.target.checked)}
                        className="rounded border-slate-300"
                      />
                      Uložit mezi klienty při vystavení
                    </label>
                    <button
                      type="button"
                      disabled={savingClientInline}
                      onClick={handleSaveClientInline}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg disabled:opacity-60 whitespace-nowrap"
                    >
                      {savingClientInline ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <UserPlus className="w-3.5 h-3.5" />
                      )}
                      Uložit mezi klienty
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Statutory obligations & legal clauses */}
        {(() => {
          const isVatCompany = Boolean(activeCompany?.vatPayer);
          const visibleClauses = STATUTORY_CLAUSES.filter((c) => {
            if (c.requiresVatPayer && !isVatCompany) return false;
            if (c.requiresNonVatPayer && isVatCompany) return false;
            return true;
          });
          const activeCount = visibleClauses.filter((c) =>
            c.isReverseCharge ? reverseCharge : hasLegalClause(legalNotice, c.text)
          ).length;

          return (
            <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-slate-600" />
                  <div>
                    <h2 className="text-sm font-semibold text-slate-900">
                      Zákonné povinnosti a doložky na faktuře
                    </h2>
                    <p className="text-xs text-slate-500">
                      Zaškrtnuté povinnosti se automaticky propíšou na vystavený doklad a PDF.
                    </p>
                  </div>
                </div>
                <span className="text-xs font-medium text-slate-600 self-start sm:self-auto">
                  {activeCount > 0 ? `Vybráno: ${activeCount}` : 'Žádná nevybrána'}
                </span>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
                {visibleClauses.map((clause) => {
                  const checked = clause.isReverseCharge
                    ? reverseCharge
                    : hasLegalClause(legalNotice, clause.text);
                  return (
                    <label
                      key={clause.id}
                      className={`flex items-start gap-2.5 p-3 rounded-lg border cursor-pointer transition-colors ${
                        checked
                          ? 'bg-emerald-50/70 border-emerald-300'
                          : 'bg-slate-50/60 border-slate-200 hover:bg-slate-100/70'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => {
                          const next = e.target.checked;
                          if (clause.isReverseCharge) {
                            setReverseCharge(next);
                          }
                          setLegalNotice((prev) => toggleLegalClause(prev, clause.text, next));
                        }}
                        className="mt-0.5 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                      />
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-slate-900 leading-snug">
                          {clause.label}
                        </p>
                        <p className="text-[11px] text-slate-500 mt-0.5 leading-snug">
                          {clause.hint}
                        </p>
                      </div>
                    </label>
                  );
                })}
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-xs font-medium text-slate-700">
                    Text zákonných doložek propsaný na fakturu (lze libovolně upravit nebo doplnit)
                  </label>
                  {legalNotice.trim() && (
                    <button
                      type="button"
                      onClick={() => {
                        setLegalNotice('');
                        if (reverseCharge) setReverseCharge(false);
                      }}
                      className="text-[11px] font-medium text-slate-500 hover:text-red-600"
                    >
                      Vymazat vše
                    </button>
                  )}
                </div>
                <textarea
                  rows={legalNotice.includes('\n') ? 3 : 2}
                  value={legalNotice}
                  onChange={(e) => setLegalNotice(e.target.value)}
                  placeholder="Zaškrtněte povinnosti výše nebo napište vlastní zákonnou doložku…"
                  className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-slate-50 focus:bg-white"
                />
              </div>
            </div>
          );
        })()}

        {/* Line items */}
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <h2 className="text-sm font-semibold text-slate-900">Položky faktury</h2>
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex items-center gap-1.5">
                <Package className="w-4 h-4 text-slate-400" />
                <select
                  defaultValue=""
                  onChange={(e) => {
                    if (e.target.value) {
                      addStockItemLine(e.target.value);
                      e.target.value = '';
                    }
                  }}
                  className="px-3 py-1.5 text-xs border border-slate-200 rounded-lg bg-slate-50 max-w-xs"
                >
                  <option value="">+ Přidat položku ze skladu…</option>
                  {accessibleItems.map((stock) => (
                    <option key={stock.id} value={stock.id}>
                      {stock.name} ({formatQty(stock.quantity)} {stock.unit} · {formatCzk(stock.salePrice)})
                    </option>
                  ))}
                </select>
              </div>
              <button
                type="button"
                onClick={() =>
                  setItems((prev) => [
                    ...prev,
                    {
                      inventoryItemId: '',
                      warehouseId: '',
                      sku: '',
                      name: '',
                      quantity: 1,
                      unit: 'ks',
                      unitPrice: 0,
                      vatRate: activeCompany?.vatPayer ? 21 : 0,
                      discountPercent: 0,
                    },
                  ])
                }
                className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg"
              >
                <Plus className="w-3.5 h-3.5" />
                Volný řádek
              </button>
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Text nad položkami (volitelný)
            </label>
            <input
              type="text"
              maxLength={500}
              value={introText}
              onChange={(e) => setIntroText(e.target.value)}
              placeholder="např. Fakturujeme vám za: Tvorba grafiky pro Choco Bonté - divize dárky"
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-slate-50 focus:bg-white focus:outline-none focus:border-slate-400"
            />
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-[11px] uppercase tracking-wider text-slate-500">
                  <th className="py-2 pr-2">Název položky</th>
                  <th className="py-2 px-2 w-24 text-right">Množství</th>
                  <th className="py-2 px-2 w-20">MJ</th>
                  <th className="py-2 px-2 w-32 text-right">Cena bez DPH</th>
                  <th className="py-2 px-2 w-20 text-right">Sleva %</th>
                  {effectiveDraftVatPayer && <th className="py-2 px-2 w-20">DPH</th>}
                  <th className="py-2 pl-2 w-32 text-right">
                    {effectiveDraftVatPayer ? 'Celkem bez DPH' : 'Celkem'}
                  </th>
                  <th className="py-2 pl-2 w-8"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {items.map((line, idx) => (
                    <tr key={idx}>
                      <td className="py-2 pr-2 min-w-[200px]">
                        <input
                          type="text"
                          required
                          value={line.name}
                          onChange={(e) => updateLine(idx, { name: e.target.value })}
                          placeholder="Název zboží nebo služby"
                          className="w-full px-2.5 py-1.5 text-sm border border-slate-200 rounded-md bg-white"
                        />
                        {line.inventoryItemId && (
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-0.5">
                            <span className="text-[11px] text-emerald-700">
                              Sklad ({line.sku})
                            </span>
                          </div>
                        )}
                      </td>
                      <td className="py-2 px-2">
                        <QtyInput
                          value={line.quantity}
                          onValueChange={(cleaned) =>
                            updateLine(idx, { quantity: parseQtyNumber(cleaned) })
                          }
                          className="w-20 px-2 py-1.5 text-sm text-right border border-slate-200 rounded-md tabular-nums bg-white"
                        />
                      </td>
                      <td className="py-2 px-2">
                        <input
                          type="text"
                          value={line.unit}
                          onChange={(e) => updateLine(idx, { unit: e.target.value })}
                          className="w-16 px-2 py-1.5 text-xs border border-slate-200 rounded-md bg-white"
                        />
                      </td>
                      <td className="py-2 px-2">
                        <QtyInput
                          value={line.unitPrice}
                          onValueChange={(cleaned) =>
                            updateLine(idx, { unitPrice: parseQtyNumber(cleaned) })
                          }
                          className="w-28 px-2 py-1.5 text-sm text-right border border-slate-200 rounded-md tabular-nums bg-white"
                        />
                      </td>
                      <td className="py-2 px-2">
                        <QtyInput
                          value={line.discountPercent}
                          onValueChange={(cleaned) =>
                            updateLine(idx, {
                              discountPercent: Math.min(100, Math.max(0, parseQtyNumber(cleaned))),
                            })
                          }
                          className="w-16 px-2 py-1.5 text-sm text-right border border-slate-200 rounded-md tabular-nums bg-white"
                        />
                      </td>
                      {effectiveDraftVatPayer && (
                        <td className="py-2 px-2">
                          <select
                            value={line.vatRate}
                            onChange={(e) => updateLine(idx, { vatRate: Number(e.target.value) })}
                            className="px-2 py-1.5 text-xs border border-slate-200 rounded-md bg-white"
                          >
                            <option value={21}>21 %</option>
                            <option value={12}>12 %</option>
                            <option value={0}>0 %</option>
                          </select>
                        </td>
                      )}
                      <td className="py-2 pl-2 text-right font-semibold tabular-nums whitespace-nowrap">
                        {formatCzk(lineTotalWithoutVat(line), currency)}
                      </td>
                      <td className="py-2 pl-2 text-right">
                        <button
                          type="button"
                          onClick={() =>
                            setItems((prev) =>
                              prev.length > 1 ? prev.filter((_, i) => i !== idx) : prev
                            )
                          }
                          className="p-1 text-slate-400 hover:text-red-600"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </td>
                    </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Below-cost warning or § 30a limit warning */}
          {documentType === 'SIMPLIFIED' && round2(draftTotals.totalWithVat * (fxNum || 1)) > 10000 && (
            <div className="bg-red-50 border border-red-300 rounded-lg p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-red-900">
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold">
                    Překročen zákonný limit 10 000 Kč s DPH pro zjednodušený daňový doklad (§ 30a ZDPH)
                  </p>
                  <p className="mt-0.5 text-red-800">
                    Částka dokladu přesahuje 10 000 Kč s DPH. Pro vystavení přepněte doklad na běžnou fakturu s údaji odběratele.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => handleDocumentTypeChange('INVOICE')}
                className="px-3 py-1.5 font-semibold text-white bg-red-600 hover:bg-red-700 rounded-lg whitespace-nowrap"
              >
                Přepnout na fakturu
              </button>
            </div>
          )}

          <div className="pt-4 border-t border-slate-100 flex flex-col sm:flex-row justify-between gap-4">
            <div className="flex-1 max-w-md space-y-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Poznámka na dokladu
                </label>
                <input
                  type="text"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Volitelná poznámka pro odběratele"
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>
            </div>

            <div className="sm:w-80 space-y-1 text-sm tabular-nums">
              <div className="flex justify-between text-slate-600">
                <span>Celkem bez DPH</span>
                <span>{formatCzk(draftTotals.totalWithoutVat, currency)}</span>
              </div>
              {effectiveDraftVatPayer &&
                draftTotals.breakdown
                  .filter((r) => r.rate > 0)
                  .map((r) => (
                    <div key={r.rate} className="flex justify-between text-xs text-slate-500">
                      <span>
                        DPH {r.rate} % (ze základu {formatCzk(r.base, currency)})
                      </span>
                      <span>{formatCzk(r.vat, currency)}</span>
                    </div>
                  ))}
              {effectiveDraftVatPayer && (
                <div className="flex justify-between text-slate-600">
                  <span>DPH celkem (dle § 37 ZDPH)</span>
                  <span>{formatCzk(draftTotals.totalVat, currency)}</span>
                </div>
              )}
              <div className="flex justify-between text-base font-bold text-slate-900 pt-1.5 border-t border-slate-200">
                <span>
                  {documentType === 'CREDIT_NOTE' ? 'Celkem k vrácení' : 'Celkem k úhradě'}
                </span>
                <span>
                  {formatCzk(
                    (documentType === 'CREDIT_NOTE' ? -1 : 1) * draftTotals.totalWithVat,
                    currency
                  )}
                </span>
              </div>
              {currency !== 'CZK' && fxNum > 0 && (
                <div className="flex justify-between text-xs text-slate-500 pt-1">
                  <span>Přepočet CZK (kurz {fxNum})</span>
                  <span>{formatCzk(round2(draftTotals.totalWithVat * fxNum), 'CZK')}</span>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Live A4 Invoice Preview */}
        <div className="space-y-3">
          <div className="bg-white border border-slate-200 rounded-xl px-5 py-3.5 flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <Eye className="w-4 h-4 text-slate-600 shrink-0" />
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  Živý náhled faktury (A4)
                </h2>
                <p className="text-xs text-slate-500">
                  Aktualizuje se automaticky podle údajů vyplněných výše
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200">
                {INVOICE_TEMPLATES.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setInvoiceTemplate(t.id)}
                    className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                      invoiceTemplate === t.id
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {t.labelCz}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => setDraftPreviewModalOpen(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg whitespace-nowrap"
              >
                <Eye className="w-3.5 h-3.5" />
                Otevřít v okně
              </button>
              <button
                type="button"
                onClick={() => setShowLiveDraftPreview((v) => !v)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap"
              >
                {showLiveDraftPreview ? (
                  <>
                    <EyeOff className="w-3.5 h-3.5" />
                    Skrýt náhled
                  </>
                ) : (
                  <>
                    <Eye className="w-3.5 h-3.5" />
                    Zobrazit náhled
                  </>
                )}
              </button>
            </div>
          </div>

          {showLiveDraftPreview && (
            <div className="max-w-4xl mx-auto">
              <InvoiceDocumentPreview
                invoice={draftPreviewInvoice}
                company={activeCompany}
                palette={palette}
                vatPayer={Boolean(activeCompany?.vatPayer)}
              />
            </div>
          )}
        </div>

        {/* Full-size Preview Modal */}
        {draftPreviewModalOpen && (
          <div
            className="fixed inset-0 z-50 bg-slate-900/60 overflow-y-auto p-4 sm:p-6"
            onClick={() => setDraftPreviewModalOpen(false)}
          >
            <div
              className="max-w-4xl mx-auto space-y-4 my-2"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="sticky top-0 z-10 bg-white border border-slate-200 rounded-xl px-4 py-3 shadow-sm flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Eye className="w-4 h-4 text-slate-600" />
                  <span className="text-sm font-semibold text-slate-900">
                    Náhled dokladu {draftPreviewInvoice.invoiceNumber}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="inline-flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200">
                    {INVOICE_TEMPLATES.map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => setInvoiceTemplate(t.id)}
                        className={`px-2 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                          invoiceTemplate === t.id
                            ? 'bg-white text-slate-900 shadow-xs'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {t.labelCz}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={() => setDraftPreviewModalOpen(false)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg"
                  >
                    <X className="w-3.5 h-3.5" />
                    Zavřít
                  </button>
                </div>
              </div>

              <InvoiceDocumentPreview
                invoice={draftPreviewInvoice}
                company={activeCompany}
                palette={palette}
                vatPayer={Boolean(activeCompany?.vatPayer)}
              />
            </div>
          </div>
        )}

        {/* Negative stock confirmation dialog */}
        {negativeStockWarning && (
          <div
            className="no-print fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
            onClick={() => {
              if (!saving) setNegativeStockWarning(null);
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="negative-stock-dialog-title"
              className="w-full max-w-2xl bg-white border border-slate-200 rounded-xl p-6 space-y-4 shadow-xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start gap-2.5 text-amber-700">
                <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5" />
                <div>
                  <h3 id="negative-stock-dialog-title" className="text-base font-semibold text-slate-900">
                    Nedostatek zboží na skladu
                  </h3>
                  <p className="text-sm text-slate-600 mt-1">
                    Po vystavení tohoto dokladu by u následujících položek došlo k zápornému stavu skladu. Opravdu chcete pokračovat?
                  </p>
                </div>
              </div>

              <div className="border border-slate-200 rounded-lg overflow-hidden max-h-72 overflow-y-auto">
                <table className="w-full text-sm">
                  <thead className="bg-slate-50 border-b border-slate-200 text-[11px] uppercase tracking-wider text-slate-500 sticky top-0">
                    <tr>
                      <th className="text-left font-medium px-3 py-2">Název</th>
                      <th className="text-right font-medium px-3 py-2 whitespace-nowrap">Skladem</th>
                      <th className="text-right font-medium px-3 py-2 whitespace-nowrap">Fakturováno</th>
                      <th className="text-right font-medium px-3 py-2 whitespace-nowrap">Po vystavení</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {negativeStockWarning.map((row) => (
                      <tr key={row.itemId}>
                        <td className="px-3 py-2 text-slate-900">
                          <div className="font-medium">{row.name}</div>
                          {row.sku && <div className="text-[11px] font-mono text-slate-400">{row.sku}</div>}
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                          {formatQty(row.available)} {row.unit}
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-900 whitespace-nowrap">
                          {formatQty(row.invoiced)} {row.unit}
                        </td>
                        <td className="px-3 py-2 text-right font-mono font-semibold tabular-nums text-red-700 whitespace-nowrap">
                          {formatQty(row.after)} {row.unit}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setNegativeStockWarning(null)}
                  className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-900 disabled:opacity-60"
                >
                  Zrušit
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void executeSaveInvoice()}
                  className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-amber-600 hover:bg-amber-700 rounded-lg disabled:opacity-60"
                >
                  {saving && <Loader2 className="w-4 h-4 animate-spin" />}
                  Vystavit i tak
                </button>
              </div>
            </div>
          </div>
        )}
      </form>
    );
  }

  // LIST VIEW
  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div>
          <p className="text-xs font-medium uppercase tracking-wider text-slate-500">
            Vydané doklady · {activeCompany?.name}
          </p>
          <h1 className="text-2xl font-bold text-slate-900 mt-1">Faktury</h1>
          <p className="text-sm text-slate-500 mt-0.5 tabular-nums">
            {companyInvoices.length} vystavených dokladů · Číselná řada firmy:{' '}
            <span className="font-mono font-medium text-slate-700">
              {activeCompany ? nextSequentialInvoiceNumber : '—'}
            </span>
          </p>
        </div>

        {!isReadOnlyAccountant && (
          <div className="flex flex-wrap items-center gap-2 self-start md:self-auto">
            <button
              type="button"
              onClick={() => startNewInvoice(null, 'SIMPLIFIED')}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-emerald-800 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 rounded-lg whitespace-nowrap"
            >
              <Receipt className="w-3.5 h-3.5" />
              + Prodejka (&lt;10 tis.)
            </button>
            <button
              type="button"
              onClick={() => startNewInvoice(null, 'QUOTE')}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg whitespace-nowrap"
            >
              + Nabídka
            </button>
            <button
              type="button"
              onClick={() => startNewInvoice(null, 'PROFORMA')}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg whitespace-nowrap"
            >
              + Záloha
            </button>
            <button
              type="button"
              onClick={() => startNewInvoice(null, 'INVOICE')}
              style={{ backgroundColor: palette.primary }}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white rounded-lg hover:opacity-95 whitespace-nowrap"
            >
              <FilePlus2 className="w-4 h-4" />
              Nová faktura
            </button>
          </div>
        )}
      </div>

      {!isReadOnlyAccountant && (
        <QuickAiInvoiceBar
          accentPrimary={palette.primary}
          onDraftReady={applyAiInvoiceDraft}
        />
      )}

      {/* Filters */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="inline-flex flex-wrap items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200 self-start">
          {(
            [
              ['ALL', 'Vše'],
              ['ISSUED', 'Neuhrazené'],
              ['OVERDUE', 'Po splatnosti'],
              ['PAID', 'Uhrazené'],
              ['SIMPLIFIED', 'Prodejky'],
              ['NON_TAX', 'Nabídky / Zálohy / Dobropisy'],
              ['RECURRING', 'Opakované'],
              ['CANCELLED', 'Stornované'],
            ] as [StatusFilter, string][]
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setStatusFilter(id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                statusFilter === id
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 lg:max-w-md w-full lg:w-auto">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Fulltext: číslo, klient, IČO, položka, poznámka…"
              className="w-full pl-9 pr-3 py-1.5 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-slate-400"
            />
          </div>
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as InvoiceSortKey)}
            aria-label="Řazení faktur"
            className="px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-slate-400 cursor-pointer"
          >
            <option value="NUMBER_DESC">Číslo (nejvyšší první)</option>
            <option value="NUMBER_ASC">Číslo (nejnižší první)</option>
            <option value="DATE_DESC">Datum vystavení (nejnovější)</option>
            <option value="DATE_ASC">Datum vystavení (nejstarší)</option>
            <option value="AMOUNT_DESC">Částka (nejvyšší)</option>
            <option value="AMOUNT_ASC">Částka (nejnižší)</option>
          </select>
        </div>
      </div>

      {/* Bulk Action Bar */}
      {selectedBulkInvoices.length > 0 && (
        <div className="bg-slate-900 text-white rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 text-sm">
            <span className="font-semibold tabular-nums">
              Vybráno {selectedBulkInvoices.length} faktur
            </span>
            <button
              type="button"
              onClick={() => setSelectedBulkIds(new Set())}
              className="text-xs text-slate-300 hover:text-white underline underline-offset-2"
            >
              Zrušit výběr
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={bulkZipBusy}
              onClick={handleBulkDownloadInvoicesPdfZip}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-900 bg-white hover:bg-slate-100 rounded-lg disabled:opacity-60"
            >
              {bulkZipBusy ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Archive className="w-3.5 h-3.5" />
              )}
              Stáhnout PDF (ZIP · {selectedBulkInvoices.length})
            </button>
            {!isReadOnlyAccountant && (
              <>
                <button
                  type="button"
                  disabled={bulkBusy}
                  onClick={() => setBulkEditOpen(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-900 bg-white hover:bg-slate-100 rounded-lg disabled:opacity-60"
                >
                  <Edit3 className="w-3.5 h-3.5" />
                  Hromadně upravit
                </button>
                <button
                  type="button"
                  disabled={bulkBusy}
                  onClick={handleBulkMarkInvoicesPaid}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-emerald-950 bg-emerald-300 hover:bg-emerald-200 rounded-lg disabled:opacity-60"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  Označit uhrazené
                </button>
                <button
                  type="button"
                  disabled={bulkBusy}
                  onClick={handleBulkCancelInvoices}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-100 bg-slate-700 hover:bg-slate-600 rounded-lg disabled:opacity-60"
                >
                  <Ban className="w-3.5 h-3.5" />
                  Stornovat
                </button>
                {isCurrentUserAdmin && (
                  <button
                    type="button"
                    disabled={bulkBusy}
                    onClick={() => setBulkDeleteOpen(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-lg disabled:opacity-60"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Smazat ({selectedBulkInvoices.length})
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* Invoices table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {filteredInvoices.length === 0 ? (
          <div className="p-12 text-center">
            <FileText className="w-8 h-8 text-slate-300 mx-auto" />
            <p className="mt-3 text-sm font-medium text-slate-900">Žádné doklady</p>
            <p className="mt-1 text-xs text-slate-500">
              Vystavte fakturu, zálohu nebo cenovou nabídku s QR platbou a automatickým skladem.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  <th className="py-3 pl-4 pr-2 w-9">
                    <input
                      type="checkbox"
                      checked={allFilteredInvoicesSelected}
                      onChange={toggleSelectAllFilteredInvoices}
                      aria-label="Vybrat všechny zobrazené faktury"
                      className="rounded border-slate-300 cursor-pointer"
                    />
                  </th>
                  <th className="py-3 px-4">
                    <button
                      type="button"
                      onClick={() =>
                        setSortBy((prev) => (prev === 'NUMBER_DESC' ? 'NUMBER_ASC' : 'NUMBER_DESC'))
                      }
                      className="inline-flex items-center gap-1 uppercase tracking-wider hover:text-slate-900 transition-colors cursor-pointer"
                    >
                      Číslo / Typ
                      {sortBy === 'NUMBER_DESC' ? (
                        <ArrowDown className="w-3.5 h-3.5 text-slate-900" />
                      ) : sortBy === 'NUMBER_ASC' ? (
                        <ArrowUp className="w-3.5 h-3.5 text-slate-900" />
                      ) : (
                        <ArrowUpDown className="w-3 h-3 text-slate-400" />
                      )}
                    </button>
                  </th>
                  <th className="py-3 px-4">Odběratel</th>
                  <th className="py-3 px-4">
                    <button
                      type="button"
                      onClick={() =>
                        setSortBy((prev) => (prev === 'DATE_DESC' ? 'DATE_ASC' : 'DATE_DESC'))
                      }
                      className="inline-flex items-center gap-1 uppercase tracking-wider hover:text-slate-900 transition-colors cursor-pointer"
                    >
                      Vystaveno / Splatnost
                      {sortBy === 'DATE_DESC' ? (
                        <ArrowDown className="w-3.5 h-3.5 text-slate-900" />
                      ) : sortBy === 'DATE_ASC' ? (
                        <ArrowUp className="w-3.5 h-3.5 text-slate-900" />
                      ) : (
                        <ArrowUpDown className="w-3 h-3 text-slate-400" />
                      )}
                    </button>
                  </th>
                  <th className="py-3 px-4 text-right">
                    <button
                      type="button"
                      onClick={() =>
                        setSortBy((prev) => (prev === 'AMOUNT_DESC' ? 'AMOUNT_ASC' : 'AMOUNT_DESC'))
                      }
                      className="inline-flex items-center gap-1 uppercase tracking-wider hover:text-slate-900 transition-colors cursor-pointer ml-auto"
                    >
                      Částka s DPH
                      {sortBy === 'AMOUNT_DESC' ? (
                        <ArrowDown className="w-3.5 h-3.5 text-slate-900" />
                      ) : sortBy === 'AMOUNT_ASC' ? (
                        <ArrowUp className="w-3.5 h-3.5 text-slate-900" />
                      ) : (
                        <ArrowUpDown className="w-3 h-3 text-slate-400" />
                      )}
                    </button>
                  </th>
                  <th className="py-3 px-4">Stav</th>
                  <th className="py-3 px-4 text-right">Akce</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {filteredInvoices.map((inv) => {
                  const overdue = isInvoiceOverdue(inv);
                  const diff = daysUntilDue(inv.dueDate);
                  const rowDocType: InvoiceDocumentType = inv.documentType || 'INVOICE';
                  const isRowCredit = rowDocType === 'CREDIT_NOTE';
                  const canRowConvert =
                    (rowDocType === 'QUOTE' || rowDocType === 'PROFORMA') &&
                    inv.status !== 'CANCELLED';
                  const isRowRecurring =
                    Boolean(inv.recurringInterval) && inv.recurringInterval !== 'NONE';
                  const isSelected = selectedBulkIds.has(inv.id);
                  return (
                    <tr
                      key={inv.id}
                      onClick={() => {
                        setSelectedInvoiceId(inv.id);
                        setDeliveryNoteMode(false);
                        setMode('DETAIL');
                      }}
                      className={`${isSelected ? 'bg-slate-50' : 'hover:bg-slate-50/80'} cursor-pointer transition-colors`}
                    >
                      <td
                        className="py-3 pl-4 pr-2 w-9"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleSelectInvoice(inv.id)}
                          aria-label={`Vybrat fakturu ${inv.invoiceNumber}`}
                          className="rounded border-slate-300 cursor-pointer"
                        />
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <span className="font-semibold text-slate-900">{inv.invoiceNumber}</span>
                          {rowDocType !== 'INVOICE' && (
                            <span
                              className={`font-sans text-[10px] font-semibold px-1.5 py-0.5 rounded ${
                                rowDocType === 'CREDIT_NOTE'
                                  ? 'bg-red-50 text-red-700'
                                  : rowDocType === 'SIMPLIFIED'
                                    ? 'bg-emerald-50 text-emerald-700'
                                    : rowDocType === 'PROFORMA'
                                      ? 'bg-blue-50 text-blue-700'
                                      : 'bg-slate-100 text-slate-700'
                              }`}
                            >
                              {getDocumentTypeShortLabel(rowDocType)}
                            </span>
                          )}
                          {isRowRecurring && (
                            <span className="font-sans text-[10px] font-medium px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700">
                              {getRecurringLabel(inv.recurringInterval)}
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-slate-500">
                          VS {inv.variableSymbol}
                          {inv.reverseCharge && ' · PDP'}
                          {inv.currency && inv.currency !== 'CZK' && ` · ${inv.currency}`}
                        </p>
                      </td>
                      <td className="py-3 px-4">
                        <p className="font-medium text-slate-900">{inv.clientName}</p>
                        <p className="text-xs text-slate-500 tabular-nums">
                          {inv.clientIco ? `IČO ${inv.clientIco}` : rowDocType === 'SIMPLIFIED' ? 'Prodejna (§ 30a)' : '—'}
                          {inv.exportedToPohoda && ' · POHODA ✓'}
                          {inv.sentAt && ' · E-mail ✓'}
                          {inv.reminderCount && inv.reminderCount > 0
                            ? ` · ${inv.reminderCount}× upomínka`
                            : ''}
                        </p>
                      </td>
                      <td className="py-3 px-4 text-xs text-slate-600 tabular-nums whitespace-nowrap">
                        <p>{formatDateCz(inv.issueDate)}</p>
                        <p className={overdue ? 'text-red-600 font-medium' : 'text-slate-500'}>
                          {rowDocType === 'QUOTE' ? 'Platnost' : 'Splatnost'}{' '}
                          {formatDateCz(inv.dueDate)}
                          {overdue && diff !== null && ` (${Math.abs(diff)} d)`}
                        </p>
                      </td>
                      <td
                        className={`py-3 px-4 text-right font-semibold tabular-nums whitespace-nowrap ${
                          isRowCredit ? 'text-red-700' : 'text-slate-900'
                        }`}
                      >
                        <p>{formatCzk((isRowCredit ? -1 : 1) * inv.totalWithVat, inv.currency)}</p>
                      </td>
                      <td className="py-3 px-4 text-xs font-medium whitespace-nowrap">
                        {inv.status === 'PAID' ? (
                          <span className="text-emerald-700">
                            {isRowCredit ? 'Vypořádáno' : 'Uhrazeno'}
                          </span>
                        ) : inv.status === 'CANCELLED' ? (
                          <span className="text-slate-400">Stornováno</span>
                        ) : overdue && rowDocType !== 'QUOTE' ? (
                          <span className="text-red-600">Po splatnosti</span>
                        ) : (
                          <span className="text-amber-700">Vystaveno</span>
                        )}
                      </td>
                      <td
                        className="py-3 px-4 text-right whitespace-nowrap"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div className="inline-flex items-center gap-1">
                          {!isReadOnlyAccountant &&
                            inv.status === 'ISSUED' &&
                            rowDocType !== 'QUOTE' && (
                              <button
                                type="button"
                                disabled={markingPaidId === inv.id}
                                onClick={() => handleMarkPaid(inv)}
                                title={
                                  isRowCredit
                                    ? 'Označit dobropis jako vypořádaný'
                                    : 'Označit fakturu jako uhrazenou'
                                }
                                aria-label={
                                  isRowCredit
                                    ? `Označit dobropis ${inv.invoiceNumber} jako vypořádaný`
                                    : `Označit fakturu ${inv.invoiceNumber} jako uhrazenou`
                                }
                                className="inline-flex items-center justify-center w-7 h-7 rounded-full bg-emerald-50 border border-emerald-300 text-emerald-600 hover:bg-emerald-600 hover:text-white hover:border-emerald-600 transition-colors disabled:opacity-60"
                              >
                                {markingPaidId === inv.id ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                ) : (
                                  <DollarSign className="w-3.5 h-3.5 stroke-[2.5]" />
                                )}
                              </button>
                            )}
                          <button
                            type="button"
                            onClick={async () => {
                              const { downloadPdfBytes, generateInvoicePdfBytes } = await import(
                                '../lib/pdfExport'
                              );
                              const pdf = await generateInvoicePdfBytes(inv, activeCompany, palette);
                              downloadPdfBytes(pdf, `${inv.invoiceNumber}.pdf`);
                              notify(`PDF dokladu ${inv.invoiceNumber} bylo staženo.`);
                            }}
                            title="Stáhnout PDF dokladu"
                            className="p-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-md"
                          >
                            <Download className="w-4 h-4" />
                          </button>
                          {!isReadOnlyAccountant && canRowConvert && (
                            <button
                              type="button"
                              onClick={() => startConvertToInvoice(inv)}
                              title="Převést na ostrou fakturu"
                              className="p-1.5 text-blue-600 hover:text-blue-800 hover:bg-blue-50 rounded-md"
                            >
                              <ArrowRightLeft className="w-4 h-4" />
                            </button>
                          )}
                          {!isReadOnlyAccountant && isRowRecurring && inv.status !== 'CANCELLED' && (
                            <button
                              type="button"
                              onClick={() => startNextRecurringPeriod(inv)}
                              title="Vystavit fakturu pro další období"
                              className="p-1.5 text-emerald-600 hover:text-emerald-800 hover:bg-emerald-50 rounded-md"
                            >
                              <CalendarClock className="w-4 h-4" />
                            </button>
                          )}
                          {!isReadOnlyAccountant && overdue && rowDocType !== 'QUOTE' && (
                            <button
                              type="button"
                              onClick={() => handleSendEmail(inv, true)}
                              title="Odeslat upomínku e-mailem"
                              className="p-1.5 text-amber-600 hover:text-amber-800 hover:bg-amber-50 rounded-md"
                            >
                              <BellRing className="w-4 h-4" />
                            </button>
                          )}
                          {!isReadOnlyAccountant && inv.status !== 'CANCELLED' && (
                            <button
                              type="button"
                              onClick={() => startEditInvoice(inv)}
                              title="Upravit doklad"
                              className="p-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-md"
                            >
                              <Edit3 className="w-4 h-4" />
                            </button>
                          )}
                          {!isReadOnlyAccountant && (
                            <button
                              type="button"
                              onClick={() => startDuplicateInvoice(inv)}
                              title="Duplikovat doklad"
                              className="p-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-md"
                            >
                              <Copy className="w-4 h-4" />
                            </button>
                          )}
                          {!isReadOnlyAccountant && inv.status === 'CANCELLED' && isCurrentUserAdmin && (
                            <button
                              type="button"
                              onClick={() => setDeleteConfirmInvoice(inv)}
                              title="Trvale smazat stornovanou fakturu"
                              className="p-1.5 text-red-500 hover:text-red-700 hover:bg-red-50 rounded-md"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {deleteConfirmModal}
      {emailModalNode}
      {bulkEditOpen && (
        <InvoiceBulkEditModal
          selectedCount={selectedBulkInvoices.length}
          accentColor={palette.primary}
          busy={bulkBusy}
          onClose={() => setBulkEditOpen(false)}
          onApply={handleBulkApplyInvoiceEdit}
        />
      )}
      {bulkDeleteOpen && (
        <InvoiceBulkDeleteModal
          selectedInvoices={selectedBulkInvoices}
          busy={bulkBusy}
          onClose={() => setBulkDeleteOpen(false)}
          onConfirm={handleBulkConfirmDeleteInvoices}
        />
      )}
    </div>
  );
}
