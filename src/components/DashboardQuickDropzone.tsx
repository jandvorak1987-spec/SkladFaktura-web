import React, { useRef, useState } from 'react';
import {
  CheckCircle2,
  FileCode2,
  Files,
  FileText,
  Landmark,
  Loader2,
  Package,
  Receipt,
  Upload,
  X,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { saveExpenseAttachment } from '../lib/expenseArchive';
import { saveExpenseRecord, type SaveExpenseInput } from '../lib/expenseService';
import { formatCzk, formatDateCz } from '../lib/format';
import type { ParsedIsdocExpense } from '../lib/isdocAndTaxXml';
import type { AppSection } from '../types';

export type DropRouteTarget = 'expenses' | 'smart-stock-in' | 'bank-matching';

interface DashboardQuickDropzoneProps {
  accentPrimary: string;
  onRouteFiles: (files: File[], target: DropRouteTarget) => void;
  onNavigate: (section: AppSection) => void;
}

type PendingPrompt =
  | { kind: 'DOCUMENT_CHOICE'; file: File }
  | { kind: 'XML_CHOICE'; file: File }
  | { kind: 'ISDOC_READY'; file: File; parsed: ParsedIsdocExpense }
  | { kind: 'MULTI_CHOICE'; files: File[] };

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function DashboardQuickDropzone({
  accentPrimary,
  onRouteFiles,
  onNavigate,
}: DashboardQuickDropzoneProps) {
  const { workspace, activeCompany, expensesStorageMode, setLocalExpensesState, notify } = useApp();
  const inputRef = useRef<HTMLInputElement | null>(null);

  const [dragActive, setDragActive] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [savingIsdoc, setSavingIsdoc] = useState(false);
  const [pending, setPending] = useState<PendingPrompt | null>(null);

  const inspectFile = async (file: File) => {
    const lower = file.name.toLowerCase();

    // 1. Direct bank statement formats -> open BankMatchingView immediately
    if (
      lower.endsWith('.gpc') ||
      lower.endsWith('.abo') ||
      lower.endsWith('.sta') ||
      lower.endsWith('.mt940') ||
      lower.endsWith('.csv')
    ) {
      setPending(null);
      notify(`Načítám bankovní výpis ${file.name} do párování plateb…`, 'info');
      onRouteFiles([file], 'bank-matching');
      return;
    }

    // 2. ISDOC / XML inspection (CAMT.053 vs ISDOC vs Pohoda/stock XML)
    if (lower.endsWith('.isdoc') || lower.endsWith('.xml')) {
      setInspecting(true);
      try {
        const text = await file.text();
        const head = text.slice(0, 3000);

        if (
          head.includes('BkToCstmrStmt') ||
          head.includes('camt.053') ||
          head.includes('urn:iso:std:iso:20022')
        ) {
          setPending(null);
          notify(`Rozpoznán bankovní výpis CAMT.053 (${file.name}) — otevírám párování plateb.`, 'info');
          onRouteFiles([file], 'bank-matching');
          return;
        }

        if (lower.endsWith('.isdoc') || head.includes('isdoc.cz') || /<Invoice[\s>]/i.test(head)) {
          const { parseIsdocXmlToExpense } = await import('../lib/isdocAndTaxXml');
          const parsed = parseIsdocXmlToExpense(text);
          if (parsed) {
            setPending({ kind: 'ISDOC_READY', file, parsed });
            return;
          }
        }

        // Other XML (e.g. Pohoda XML / supplier XML delivery note)
        setPending({ kind: 'XML_CHOICE', file });
      } catch {
        notify('Nepodařilo se přečíst obsah souboru.', 'error');
      } finally {
        setInspecting(false);
      }
      return;
    }

    // 3. PDF, images, or text -> ask whether to book as Expense or Stock-In
    setPending({ kind: 'DOCUMENT_CHOICE', file });
  };

  const handleSelectedFiles = (fileList: File[]) => {
    if (fileList.length === 0) return;
    if (fileList.length === 1) {
      void inspectFile(fileList[0]);
      return;
    }
    setPending({ kind: 'MULTI_CHOICE', files: fileList });
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    const files = Array.from(e.dataTransfer.files || []);
    handleSelectedFiles(files);
  };

  const handleFileInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    handleSelectedFiles(files);
  };

  const handleSaveIsdocNow = async () => {
    if (!workspace || !activeCompany || pending?.kind !== 'ISDOC_READY') return;
    setSavingIsdoc(true);
    try {
      const draft: SaveExpenseInput = {
        ...pending.parsed,
        companyId: activeCompany.id,
        category: 'SLUZBY',
        status: 'UNPAID',
        deductibleVat: Boolean(activeCompany.vatPayer),
        paidDate: '',
        note: 'Rychlý import z ISDOC XML na Přehledu (bez OCR)',
        sourceFileName: pending.file.name,
      };
      const { expense, savedToCloud } = await saveExpenseRecord(
        workspace,
        draft,
        expensesStorageMode === 'local'
      );
      if (!savedToCloud) {
        setLocalExpensesState((prev) =>
          [expense, ...prev.filter((item) => item.id !== expense.id)].sort((a, b) =>
            (b.issueDate || '').localeCompare(a.issueDate || '')
          )
        );
      }
      await saveExpenseAttachment({
        expenseId: expense.id,
        workspaceId: workspace.id,
        companyId: expense.companyId,
        documentNumber: expense.documentNumber || '',
        supplierName: expense.supplierName || '',
        fileName: pending.file.name,
        mimeType: pending.file.type || 'application/xml',
        fileSize: pending.file.size,
        fileBlob: pending.file,
      }).catch(() => {});
      notify(
        `ISDOC doklad ${pending.parsed.documentNumber || pending.parsed.supplierName} uložen do Nákladů.`
      );
      setPending(null);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Uložení ISDOC dokladu selhalo.', 'error');
    } finally {
      setSavingIsdoc(false);
    }
  };

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        if (!dragActive) setDragActive(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setDragActive(false);
        }
      }}
      onDrop={handleDrop}
      className={`bg-white rounded-xl border transition-colors ${
        dragActive
          ? 'border-slate-900 bg-slate-50'
          : pending
            ? 'border-slate-300'
            : 'border-dashed border-slate-300 hover:border-slate-400'
      }`}
    >
      <input
        ref={inputRef}
        type="file"
        multiple
        accept=".pdf,.jpg,.jpeg,.png,.webp,.isdoc,.xml,.gpc,.abo,.csv,.sta,.mt940,.txt"
        onChange={handleFileInput}
        className="hidden"
      />

      {inspecting ? (
        <div className="px-5 py-4 flex items-center gap-3 text-sm text-slate-600">
          <Loader2 className="w-4 h-4 animate-spin text-slate-700 shrink-0" />
          <span>Rozpoznávám typ dokladu…</span>
        </div>
      ) : pending?.kind === 'ISDOC_READY' ? (
        <div className="px-5 py-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-emerald-50 text-emerald-700 flex items-center justify-center shrink-0">
              <FileCode2 className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <p className="text-sm font-semibold text-slate-900 truncate">
                Rozpoznána elektronická faktura ISDOC · {pending.parsed.supplierName || pending.file.name}
              </p>
              <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                Č. <span className="font-mono text-slate-700">{pending.parsed.documentNumber || '—'}</span>
                {' · '}
                Splatnost {formatDateCz(pending.parsed.dueDate)}
                {' · '}
                <strong className="text-slate-900">
                  {formatCzk(pending.parsed.totalWithVat, pending.parsed.currency)}
                </strong>
                {' '}(DPH {formatCzk(pending.parsed.vatAmount, pending.parsed.currency)})
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={savingIsdoc}
              onClick={handleSaveIsdocNow}
              style={{ backgroundColor: accentPrimary }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white rounded-lg hover:opacity-95 disabled:opacity-60 whitespace-nowrap"
            >
              {savingIsdoc ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <CheckCircle2 className="w-3.5 h-3.5" />
              )}
              Uložit ihned do Nákladů
            </button>
            <button
              type="button"
              onClick={() => {
                const file = pending.file;
                setPending(null);
                onRouteFiles([file], 'expenses');
              }}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg whitespace-nowrap"
            >
              Upravit před uložením
            </button>
            <button
              type="button"
              onClick={() => setPending(null)}
              aria-label="Zrušit"
              className="p-2 text-slate-400 hover:text-slate-700 rounded-lg"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      ) : pending?.kind === 'MULTI_CHOICE' ? (
        <div className="px-5 py-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-slate-100 text-slate-700 flex items-center justify-center shrink-0">
              <Files className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <p className="text-sm font-semibold text-slate-900 tabular-nums">
                Vybráno {pending.files.length} souborů (
                {formatFileSize(pending.files.reduce((sum, f) => sum + f.size, 0))})
              </p>
              <p className="text-xs text-slate-500 truncate">
                {pending.files
                  .slice(0, 3)
                  .map((f) => f.name)
                  .join(', ')}
                {pending.files.length > 3 ? ` +${pending.files.length - 3} dalších` : ''}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                const files = pending.files;
                setPending(null);
                onRouteFiles(files, 'expenses');
              }}
              style={{ backgroundColor: accentPrimary }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white rounded-lg hover:opacity-95 whitespace-nowrap tabular-nums"
            >
              <Receipt className="w-3.5 h-3.5" />
              Hromadně do Nákladů ({pending.files.length})
            </button>
            <button
              type="button"
              onClick={() => {
                const files = pending.files;
                setPending(null);
                onRouteFiles(files, 'smart-stock-in');
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg whitespace-nowrap tabular-nums"
            >
              <Package className="w-3.5 h-3.5" />
              Hromadně naskladnit ({pending.files.length})
            </button>
            <button
              type="button"
              onClick={() => setPending(null)}
              aria-label="Zrušit"
              className="p-2 text-slate-400 hover:text-slate-700 rounded-lg"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      ) : pending?.kind === 'DOCUMENT_CHOICE' || pending?.kind === 'XML_CHOICE' ? (
        <div className="px-5 py-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-slate-100 text-slate-700 flex items-center justify-center shrink-0">
              <FileText className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <p className="text-sm font-semibold text-slate-900 truncate">{pending.file.name}</p>
              <p className="text-xs text-slate-500 tabular-nums">
                {formatFileSize(pending.file.size)} · Vyberte, jak doklad zpracovat
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                const file = pending.file;
                setPending(null);
                onRouteFiles([file], 'expenses');
              }}
              style={{ backgroundColor: accentPrimary }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white rounded-lg hover:opacity-95 whitespace-nowrap"
            >
              <Receipt className="w-3.5 h-3.5" />
              Zaúčtovat jako Náklad
            </button>
            <button
              type="button"
              onClick={() => {
                const file = pending.file;
                setPending(null);
                onRouteFiles([file], 'smart-stock-in');
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg whitespace-nowrap"
            >
              <Package className="w-3.5 h-3.5" />
              Naskladnit (Příjemka)
            </button>
            <button
              type="button"
              onClick={() => setPending(null)}
              aria-label="Zrušit"
              className="p-2 text-slate-400 hover:text-slate-700 rounded-lg"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      ) : (
        <div className="px-5 py-4 flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-center gap-3.5 min-w-0">
            <div className="w-10 h-10 rounded-lg bg-slate-100 text-slate-700 flex items-center justify-center shrink-0">
              <Upload className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <p className="text-sm font-semibold text-slate-900">
                Přetáhněte sem 1 nebo více dokladů
              </p>
              <p className="text-xs text-slate-500 mt-0.5">
                Přijaté faktury nebo účtenky (PDF, foto, ISDOC) i hromadně, nebo bankovní výpis (GPC, CSV, MT940, CAMT.053)
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap"
            >
              <Upload className="w-3.5 h-3.5" />
              Vybrat soubory
            </button>
            <button
              type="button"
              onClick={() => onNavigate('expenses')}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-600 hover:text-slate-900 rounded-lg transition-colors whitespace-nowrap"
            >
              <Receipt className="w-3.5 h-3.5" />
              Náklady
            </button>
            <button
              type="button"
              onClick={() => onNavigate('bank-matching')}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-600 hover:text-slate-900 rounded-lg transition-colors whitespace-nowrap"
            >
              <Landmark className="w-3.5 h-3.5" />
              Banka
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
