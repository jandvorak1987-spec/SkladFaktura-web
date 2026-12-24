import React, { useState } from 'react';
import { Edit3, Loader2, Trash2, X } from 'lucide-react';
import type { BulkInvoicePatch } from '../lib/firestoreService';
import { formatCzk, toIsoDate } from '../lib/format';
import {
  INVOICE_TEMPLATES,
  type Invoice,
  type InvoiceStatus,
  type InvoiceTemplateId,
  type PaymentMethod,
} from '../types';

interface InvoiceBulkEditModalProps {
  selectedCount: number;
  accentColor: string;
  busy: boolean;
  onClose: () => void;
  onApply: (patch: BulkInvoicePatch) => Promise<void>;
}

export function InvoiceBulkEditModal({
  selectedCount,
  accentColor,
  busy,
  onClose,
  onApply,
}: InvoiceBulkEditModalProps) {
  const [status, setStatus] = useState<'' | InvoiceStatus>('');
  const [paidDate, setPaidDate] = useState(toIsoDate());
  const [paymentMethod, setPaymentMethod] = useState<'' | PaymentMethod>('');
  const [dueMode, setDueMode] = useState<'' | 'EXACT' | 'SHIFT'>('');
  const [dueDate, setDueDate] = useState(toIsoDate());
  const [dueShiftDays, setDueShiftDays] = useState('7');
  const [invoiceTemplate, setInvoiceTemplate] = useState<'' | InvoiceTemplateId>('');
  const [exportedToPohoda, setExportedToPohoda] = useState<'' | 'YES' | 'NO'>('');
  const [note, setNote] = useState('');
  const [appendNote, setAppendNote] = useState(true);

  const hasAnyChange =
    status !== '' ||
    paymentMethod !== '' ||
    (dueMode === 'EXACT' && Boolean(dueDate)) ||
    (dueMode === 'SHIFT' && Number(dueShiftDays) !== 0 && Number.isFinite(Number(dueShiftDays))) ||
    invoiceTemplate !== '' ||
    exportedToPohoda !== '' ||
    note.trim() !== '';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hasAnyChange || busy) return;
    const patch: BulkInvoicePatch = {};
    if (status) {
      patch.status = status;
      if (status === 'PAID') patch.paidDate = paidDate || toIsoDate();
    }
    if (paymentMethod) patch.paymentMethod = paymentMethod;
    if (dueMode === 'EXACT' && dueDate) {
      patch.dueDate = dueDate;
    } else if (dueMode === 'SHIFT') {
      const shift = Math.round(Number(dueShiftDays));
      if (Number.isFinite(shift) && shift !== 0) {
        patch.dueDateShiftDays = shift;
      }
    }
    if (invoiceTemplate) patch.invoiceTemplate = invoiceTemplate;
    if (exportedToPohoda !== '') patch.exportedToPohoda = exportedToPohoda === 'YES';
    if (note.trim() !== '') {
      patch.note = note.trim();
      patch.appendNote = appendNote;
    }
    await onApply(patch);
  };

  return (
    <div
      className="no-print fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4 overflow-y-auto"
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
              Hromadná úprava faktur ({selectedCount})
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Změní se pouze pole, u kterých vyberete novou hodnotu. Ostatní údaje zůstanou zachovány.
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
            <label className="block text-xs font-medium text-slate-700 mb-1">Stav dokladu</label>
            <select
              value={status}
              onChange={(e) => setStatus(e.target.value as '' | InvoiceStatus)}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
            >
              <option value="">— Beze změny —</option>
              <option value="PAID">Uhrazeno</option>
              <option value="ISSUED">Vystaveno (neuhrazeno)</option>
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
                <option value="CASH">Hotově</option>
                <option value="CARD">Platební karta</option>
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
                <option value="CASH">Hotově</option>
                <option value="CARD">Platební karta</option>
              </select>
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Úprava splatnosti</label>
            <select
              value={dueMode}
              onChange={(e) => setDueMode(e.target.value as '' | 'EXACT' | 'SHIFT')}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
            >
              <option value="">— Beze změny —</option>
              <option value="EXACT">Nastavit stejné datum splatnosti</option>
              <option value="SHIFT">Posunout splatnost o +/- dní</option>
            </select>
          </div>

          {dueMode === 'EXACT' && (
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Nové datum splatnosti</label>
              <input
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
              />
            </div>
          )}

          {dueMode === 'SHIFT' && (
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Posun ve dnech (např. +7 nebo -7)
              </label>
              <input
                type="number"
                value={dueShiftDays}
                onChange={(e) => setDueShiftDays(e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
              />
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Šablona PDF</label>
            <select
              value={invoiceTemplate}
              onChange={(e) => setInvoiceTemplate(e.target.value as '' | InvoiceTemplateId)}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
            >
              <option value="">— Beze změny —</option>
              {INVOICE_TEMPLATES.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.labelCz}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Export POHODA</label>
            <select
              value={exportedToPohoda}
              onChange={(e) => setExportedToPohoda(e.target.value as '' | 'YES' | 'NO')}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
            >
              <option value="">— Beze změny —</option>
              <option value="YES">Označit jako exportováno do POHODA</option>
              <option value="NO">Zrušit příznak POHODA</option>
            </select>
          </div>

          <div className="sm:col-span-2">
            <label className="block text-xs font-medium text-slate-700 mb-1">Poznámka na faktuře</label>
            <textarea
              rows={2}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Volitelná poznámka ke všem vybraným fakturám…"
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
                Připojit pod stávající poznámku (neodškrtnuto = přepsat)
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

interface InvoiceBulkDeleteModalProps {
  selectedInvoices: Invoice[];
  busy: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}

export function InvoiceBulkDeleteModal({
  selectedInvoices,
  busy,
  onClose,
  onConfirm,
}: InvoiceBulkDeleteModalProps) {
  const nonCancelledCount = selectedInvoices.filter((i) => i.status !== 'CANCELLED').length;
  const deletableCount = selectedInvoices.length - nonCancelledCount;
  // Nové storno vrací sklad a nastaví deductedFromStock=false; stornovaný doklad s
  // deductedFromStock=true je historické storno, které zboží na sklad nevrátilo.
  const stockDeductedCount = selectedInvoices.filter(
    (i) => i.status === 'CANCELLED' && i.deductedFromStock
  ).length;

  return (
    <div
      className="no-print fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
      onClick={() => !busy && onClose()}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md bg-white border border-slate-200 rounded-xl p-6 space-y-4"
      >
        <div className="flex items-center gap-2 text-red-700">
          <Trash2 className="w-4 h-4 shrink-0" />
          <h3 className="text-base font-semibold">
            Trvale smazat {selectedInvoices.length} vybraných faktur?
          </h3>
        </div>
        <p className="text-sm text-slate-600">
          Vybrané doklady budou trvale odstraněny ze seznamu i ze sdílené databáze. Tuto akci nelze
          vrátit zpět.
        </p>
        {(nonCancelledCount > 0 || stockDeductedCount > 0) && (
          <div className="bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 text-xs text-amber-900 space-y-1">
            {nonCancelledCount > 0 && (
              <p>
                • <strong>{nonCancelledCount}</strong> nestornovaných dokladů bude přeskočeno.
                Smazat lze jen stornované doklady.
              </p>
            )}
            {stockDeductedCount > 0 && (
              <p>
                • U <strong>{stockDeductedCount}</strong> dokladů došlo k vyskladnění a storno
                proběhlo dřív, než se zboží vracelo na sklad (smazání faktury skladové pohyby nevrátí).
              </p>
            )}
          </div>
        )}
        <div className="max-h-40 overflow-y-auto bg-slate-50 border border-slate-200 rounded-lg divide-y divide-slate-200/70 text-xs">
          {selectedInvoices.slice(0, 12).map((inv) => (
            <div key={inv.id} className="px-3 py-1.5 flex items-center justify-between gap-2">
              <span className="truncate text-slate-800 font-medium">
                <span className="font-mono">{inv.invoiceNumber}</span> · {inv.clientName}
              </span>
              <span className="tabular-nums text-slate-600 shrink-0">
                {formatCzk(inv.totalWithVat, inv.currency)}
              </span>
            </div>
          ))}
          {selectedInvoices.length > 12 && (
            <div className="px-3 py-1.5 text-slate-500">
              … a dalších {selectedInvoices.length - 12} dokladů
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
            disabled={busy || deletableCount === 0}
            onClick={onConfirm}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-red-600 hover:bg-red-700 rounded-lg disabled:opacity-60"
          >
            {busy && <Loader2 className="w-4 h-4 animate-spin" />}
            Trvale smazat ({deletableCount})
          </button>
        </div>
      </div>
    </div>
  );
}
