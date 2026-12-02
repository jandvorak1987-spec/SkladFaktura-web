import React, { useMemo, useState } from 'react';
import {
  CheckCircle2,
  Edit3,
  Loader2,
  Paperclip,
  Trash2,
  X,
} from 'lucide-react';
import {
  EXPENSE_CATEGORIES,
  EXPENSE_DOC_TYPES,
  type BulkExpensePatch,
} from '../lib/expenseService';
import { formatFileSize } from '../lib/expenseArchive';
import { formatCzk, formatDateCz, toIsoDate } from '../lib/format';
import type {
  Expense,
  ExpenseCategory,
  ExpenseDocumentType,
  ExpenseStatus,
  PaymentMethod,
} from '../types';

function normalizeToken(text: string): string {
  return (text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function stripExt(name: string): string {
  return name.replace(/\.[^.]+$/, '');
}

function autoMatchFilesToExpenses(
  files: File[],
  expenses: Expense[],
  existingAttachmentIds: Set<string>
): Record<number, string> {
  const result: Record<number, string> = {};
  const claimedIds = new Set<string>();

  files.forEach((file, idx) => {
    const fileLower = file.name.trim().toLowerCase();
    const fileBaseNorm = normalizeToken(stripExt(file.name));
    const fileFullNorm = normalizeToken(file.name);

    let bestId = '';
    let bestScore = 0;

    for (const exp of expenses) {
      let score = 0;
      const srcLower = (exp.sourceFileName || '').trim().toLowerCase();
      if (srcLower && srcLower === fileLower) {
        score = 100;
      } else if (srcLower && normalizeToken(stripExt(srcLower)) === fileBaseNorm && fileBaseNorm.length >= 3) {
        score = 88;
      } else {
        const docNorm = normalizeToken(exp.documentNumber || '');
        const vsNorm = normalizeToken(exp.variableSymbol || '');
        if (docNorm.length >= 4 && fileFullNorm.includes(docNorm)) {
          score = Math.max(score, 78);
        }
        if (vsNorm.length >= 4 && fileFullNorm.includes(vsNorm)) {
          score = Math.max(score, 68);
        }
        const supplierTokens = (exp.supplierName || '')
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter((w) => w.length >= 4 && !['spol', 'sro', 'as', 'ltd', 'gmbh', 'czech'].includes(w));
        if (supplierTokens.length > 0 && supplierTokens.some((tok) => fileFullNorm.includes(tok))) {
          score = Math.max(score, 45);
        }
      }

      if (score > 0) {
        // Slightly prefer expenses that don't yet have an attachment and haven't been claimed in this batch
        if (!existingAttachmentIds.has(exp.id)) score += 6;
        if (!claimedIds.has(exp.id)) score += 4;
        if (score > bestScore) {
          bestScore = score;
          bestId = exp.id;
        }
      }
    }

    if (bestId && bestScore >= 45) {
      result[idx] = bestId;
      claimedIds.add(bestId);
    }
  });

  return result;
}

interface ExpenseBulkEditModalProps {
  selectedCount: number;
  accentColor: string;
  busy: boolean;
  onClose: () => void;
  onApply: (patch: BulkExpensePatch) => Promise<void>;
}

export function ExpenseBulkEditModal({
  selectedCount,
  accentColor,
  busy,
  onClose,
  onApply,
}: ExpenseBulkEditModalProps) {
  const [category, setCategory] = useState<'' | ExpenseCategory>('');
  const [documentType, setDocumentType] = useState<'' | ExpenseDocumentType>('');
  const [status, setStatus] = useState<'' | ExpenseStatus>('');
  const [paidDate, setPaidDate] = useState(toIsoDate());
  const [paymentMethod, setPaymentMethod] = useState<'' | PaymentMethod>('');
  const [vatRate, setVatRate] = useState<string>('');
  const [vatRecalcMode, setVatRecalcMode] = useState<'KEEP_TOTAL' | 'KEEP_NET'>('KEEP_TOTAL');
  const [deductibleVat, setDeductibleVat] = useState<'' | 'YES' | 'NO'>('');
  const [currency, setCurrency] = useState<string>('');
  const [exchangeRate, setExchangeRate] = useState<string>('');
  const [note, setNote] = useState('');
  const [appendNote, setAppendNote] = useState(true);

  const hasAnyChange =
    category !== '' ||
    documentType !== '' ||
    status !== '' ||
    paymentMethod !== '' ||
    vatRate !== '' ||
    deductibleVat !== '' ||
    currency !== '' ||
    note.trim() !== '';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hasAnyChange || busy) return;
    const patch: BulkExpensePatch = {};
    if (category) patch.category = category;
    if (documentType) patch.documentType = documentType;
    if (status) {
      patch.status = status;
      if (status === 'PAID') patch.paidDate = paidDate || toIsoDate();
    }
    if (paymentMethod) patch.paymentMethod = paymentMethod;
    if (vatRate !== '') {
      patch.vatRate = Number(vatRate);
      patch.vatRecalcMode = vatRecalcMode;
    }
    if (deductibleVat !== '') patch.deductibleVat = deductibleVat === 'YES';
    if (currency) {
      patch.currency = currency;
      if (currency !== 'CZK' && Number(exchangeRate) > 0) {
        patch.exchangeRate = Number(exchangeRate);
      }
    }
    if (note.trim() !== '') {
      patch.note = note.trim();
      patch.appendNote = appendNote;
    }
    await onApply(patch);
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4 overflow-y-auto"
      onClick={() => !busy && onClose()}
    >
      <form
        onSubmit={handleSubmit}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xl bg-white border border-slate-200 rounded-xl p-6 space-y-4 my-8"
      >
        <div className="flex items-center justify-between border-b border-slate-100 pb-3">
          <div>
            <h3 className="text-base font-semibold text-slate-900 flex items-center gap-2">
              <Edit3 className="w-4 h-4 text-slate-700" />
              Hromadná úprava nákladů ({selectedCount})
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Změní se pouze pole, u kterých vyberete novou hodnotu. Ostatní zůstanou beze změny.
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-700"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Kategorie nákladu</label>
            <select
              value={category}
              onChange={(e) => setCategory(e.target.value as '' | ExpenseCategory)}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
            >
              <option value="">— Beze změny —</option>
              {EXPENSE_CATEGORIES.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Typ dokladu</label>
            <select
              value={documentType}
              onChange={(e) => setDocumentType(e.target.value as '' | ExpenseDocumentType)}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
            >
              <option value="">— Beze změny —</option>
              {EXPENSE_DOC_TYPES.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Stav úhrady</label>
            <select
              value={status}
              onChange={(e) => setStatus(e.target.value as '' | ExpenseStatus)}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
            >
              <option value="">— Beze změny —</option>
              <option value="PAID">Uhrazeno</option>
              <option value="UNPAID">Neuhrazeno</option>
              <option value="CANCELLED">Stornováno</option>
            </select>
          </div>

          {status === 'PAID' ? (
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Datum úhrady</label>
              <input
                type="date"
                value={paidDate}
                onChange={(e) => setPaidDate(e.target.value)}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
              />
            </div>
          ) : (
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Způsob úhrady</label>
              <select
                value={paymentMethod}
                onChange={(e) => setPaymentMethod(e.target.value as '' | PaymentMethod)}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
              >
                <option value="">— Beze změny —</option>
                <option value="BANK_TRANSFER">Bankovní převod</option>
                <option value="CARD">Platební karta</option>
                <option value="CASH">Hotově (pokladna)</option>
              </select>
            </div>
          )}

          {status === 'PAID' && (
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Způsob úhrady</label>
              <select
                value={paymentMethod}
                onChange={(e) => setPaymentMethod(e.target.value as '' | PaymentMethod)}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
              >
                <option value="">— Beze změny —</option>
                <option value="BANK_TRANSFER">Bankovní převod</option>
                <option value="CARD">Platební karta</option>
                <option value="CASH">Hotově (pokladna)</option>
              </select>
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Odpočet DPH</label>
            <select
              value={deductibleVat}
              onChange={(e) => setDeductibleVat(e.target.value as '' | 'YES' | 'NO')}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
            >
              <option value="">— Beze změny —</option>
              <option value="YES">Ano (uplatnit odpočet DPH)</option>
              <option value="NO">Ne (bez odpočtu DPH)</option>
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Sazba DPH</label>
            <select
              value={vatRate}
              onChange={(e) => setVatRate(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
            >
              <option value="">— Beze změny —</option>
              <option value="21">21 %</option>
              <option value="12">12 %</option>
              <option value="0">0 % / Bez DPH</option>
            </select>
          </div>

          {vatRate !== '' && (
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Přepočet částek</label>
              <select
                value={vatRecalcMode}
                onChange={(e) => setVatRecalcMode(e.target.value as 'KEEP_TOTAL' | 'KEEP_NET')}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
              >
                <option value="KEEP_TOTAL">Zachovat Celkem s DPH</option>
                <option value="KEEP_NET">Zachovat Základ bez DPH</option>
              </select>
            </div>
          )}

          <div className="sm:col-span-2 grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Měna</label>
              <select
                value={currency}
                onChange={(e) => setCurrency(e.target.value)}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
              >
                <option value="">— Beze změny —</option>
                <option value="CZK">CZK</option>
                <option value="EUR">EUR</option>
                <option value="GBP">GBP</option>
                <option value="USD">USD</option>
                <option value="PLN">PLN</option>
                <option value="CHF">CHF</option>
              </select>
            </div>
            {currency && currency !== 'CZK' && (
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Kurz ({currency} → CZK)
                </label>
                <input
                  type="number"
                  step="0.001"
                  value={exchangeRate}
                  onChange={(e) => setExchangeRate(e.target.value)}
                  placeholder="Např. 25.2"
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                />
              </div>
            )}
          </div>

          <div className="sm:col-span-2">
            <label className="block text-xs font-medium text-slate-700 mb-1">Poznámka</label>
            <input
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Volitelná poznámka ke všem vybraným dokladům…"
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
            />
            {note.trim() && (
              <label className="mt-1.5 inline-flex items-center gap-2 text-xs text-slate-600 cursor-pointer">
                <input
                  type="checkbox"
                  checked={appendNote}
                  onChange={(e) => setAppendNote(e.target.checked)}
                  className="rounded border-slate-300"
                />
                Připojit za stávající poznámku (neodškrtnuto = přepsat)
              </label>
            )}
          </div>
        </div>

        <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-900"
          >
            Zrušit
          </button>
          <button
            type="submit"
            disabled={busy || !hasAnyChange}
            style={{ backgroundColor: accentColor }}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white rounded-lg disabled:opacity-50"
          >
            {busy && <Loader2 className="w-4 h-4 animate-spin" />}
            Uložit změny ({selectedCount})
          </button>
        </div>
      </form>
    </div>
  );
}

interface ExpenseBulkDeleteModalProps {
  selectedExpenses: Expense[];
  busy: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}

export function ExpenseBulkDeleteModal({
  selectedExpenses,
  busy,
  onClose,
  onConfirm,
}: ExpenseBulkDeleteModalProps) {
  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
      onClick={() => !busy && onClose()}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md bg-white border border-slate-200 rounded-xl p-6 space-y-4"
      >
        <div className="flex items-center gap-2 text-red-700">
          <Trash2 className="w-4 h-4 shrink-0" />
          <h3 className="text-base font-semibold">
            Smazat {selectedExpenses.length} vybraných nákladů?
          </h3>
        </div>
        <p className="text-sm text-slate-600">
          Vybrané nákladové doklady včetně jejich přiložených souborů budou trvale odstraněny. Tuto
          akci nelze vrátit zpět.
        </p>
        <div className="max-h-40 overflow-y-auto bg-slate-50 border border-slate-200 rounded-lg divide-y divide-slate-200/70 text-xs">
          {selectedExpenses.slice(0, 12).map((exp) => (
            <div key={exp.id} className="px-3 py-1.5 flex items-center justify-between gap-2">
              <span className="truncate text-slate-800 font-medium">
                {exp.supplierName}
                {exp.documentNumber ? ` (${exp.documentNumber})` : ''}
              </span>
              <span className="tabular-nums text-slate-600 shrink-0">
                {formatCzk(exp.totalWithVat, exp.currency)}
              </span>
            </div>
          ))}
          {selectedExpenses.length > 12 && (
            <div className="px-3 py-1.5 text-slate-500">
              … a dalších {selectedExpenses.length - 12} dokladů
            </div>
          )}
        </div>
        <div className="pt-2 flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-900"
          >
            Zrušit
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-red-600 hover:bg-red-700 rounded-lg disabled:opacity-60"
          >
            {busy && <Loader2 className="w-4 h-4 animate-spin" />}
            Trvale smazat ({selectedExpenses.length})
          </button>
        </div>
      </div>
    </div>
  );
}

interface ExpenseBulkAttachModalProps {
  files: File[];
  expenses: Expense[];
  existingAttachmentIds: Set<string>;
  accentColor: string;
  busy: boolean;
  onClose: () => void;
  onCommit: (pairs: Array<{ expense: Expense; file: File }>) => Promise<void>;
}

export function ExpenseBulkAttachModal({
  files,
  expenses,
  existingAttachmentIds,
  accentColor,
  busy,
  onClose,
  onCommit,
}: ExpenseBulkAttachModalProps) {
  const [mapping, setMapping] = useState<Record<number, string>>(() =>
    autoMatchFilesToExpenses(files, expenses, existingAttachmentIds)
  );

  const expenseMap = useMemo(() => new Map(expenses.map((e) => [e.id, e])), [expenses]);

  const sortedExpenses = useMemo(
    () =>
      [...expenses].sort((a, b) => {
        const aHas = existingAttachmentIds.has(a.id) ? 1 : 0;
        const bHas = existingAttachmentIds.has(b.id) ? 1 : 0;
        if (aHas !== bHas) return aHas - bHas;
        return (b.issueDate || '').localeCompare(a.issueDate || '');
      }),
    [expenses, existingAttachmentIds]
  );

  const matchedPairs = useMemo(() => {
    const out: Array<{ expense: Expense; file: File }> = [];
    files.forEach((file, idx) => {
      const expId = mapping[idx];
      const exp = expId ? expenseMap.get(expId) : undefined;
      if (exp) out.push({ expense: exp, file });
    });
    return out;
  }, [files, mapping, expenseMap]);

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4 overflow-y-auto"
      onClick={() => !busy && onClose()}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-4xl bg-white border border-slate-200 rounded-xl p-6 space-y-4 my-8"
      >
        <div className="flex items-center justify-between border-b border-slate-100 pb-3">
          <div>
            <h3 className="text-base font-semibold text-slate-900 flex items-center gap-2">
              <Paperclip className="w-4 h-4 text-slate-700" />
              Hromadné připojení souborů k již uloženým nákladům ({files.length})
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Automaticky jsme spárovali soubory podle názvu souboru, čísla dokladu a dodavatele.
              Před uložením můžete přiřazení kdykoliv upravit.
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-700"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="max-h-[55vh] overflow-y-auto border border-slate-200 rounded-lg divide-y divide-slate-100">
          {files.map((file, idx) => {
            const selectedId = mapping[idx] || '';
            const isMatched = Boolean(selectedId && expenseMap.has(selectedId));
            return (
              <div
                key={`${file.name}_${idx}`}
                className="p-3 flex flex-col md:flex-row md:items-center gap-3 bg-white hover:bg-slate-50/50"
              >
                <div className="md:w-2/5 min-w-0">
                  <div className="flex items-center gap-1.5">
                    {isMatched ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                    ) : (
                      <Paperclip className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                    )}
                    <p className="text-xs font-medium text-slate-900 truncate" title={file.name}>
                      {file.name}
                    </p>
                  </div>
                  <p className="text-[11px] text-slate-400 mt-0.5 tabular-nums pl-5">
                    {formatFileSize(file.size)}
                  </p>
                </div>

                <div className="md:w-3/5">
                  <select
                    value={selectedId}
                    onChange={(e) =>
                      setMapping((prev) => ({
                        ...prev,
                        [idx]: e.target.value,
                      }))
                    }
                    className={`w-full px-2.5 py-1.5 text-xs border rounded-lg bg-white ${
                      isMatched
                        ? 'border-emerald-300 text-slate-900'
                        : 'border-amber-300 text-slate-700'
                    }`}
                  >
                    <option value="">— Nepřipojovat / vyberte uložený náklad —</option>
                    {sortedExpenses.map((exp) => {
                      const hasAtt = existingAttachmentIds.has(exp.id);
                      return (
                        <option key={exp.id} value={exp.id}>
                          {hasAtt ? '[má přílohu] ' : ''}
                          {formatDateCz(exp.issueDate)} · {exp.supplierName}
                          {exp.documentNumber ? ` · č. ${exp.documentNumber}` : ''} ·{' '}
                          {formatCzk(exp.totalWithVat, exp.currency)}
                        </option>
                      );
                    })}
                  </select>
                </div>
              </div>
            );
          })}
        </div>

        <div className="pt-3 border-t border-slate-100 flex items-center justify-between gap-3">
          <p className="text-xs text-slate-500 tabular-nums">
            Spárováno <strong className="text-slate-900">{matchedPairs.length}</strong> z{' '}
            {files.length} souborů
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-900"
            >
              Zrušit
            </button>
            <button
              type="button"
              disabled={busy || matchedPairs.length === 0}
              onClick={() => onCommit(matchedPairs)}
              style={{ backgroundColor: accentColor }}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white rounded-lg disabled:opacity-50"
            >
              {busy && <Loader2 className="w-4 h-4 animate-spin" />}
              Připojit soubory ({matchedPairs.length})
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
