import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Building2,
  Camera,
  CheckCircle2,
  Cpu,
  Download,
  Edit3,
  Eye,
  FileCode2,
  Files,
  Loader2,
  Paperclip,
  Plus,
  Receipt,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { apiFetch } from '../lib/apiFetch';
import { useApp } from '../context/AppContext';
import {
  deleteExpenseAttachment,
  downloadExpenseAttachment,
  formatFileSize,
  getExpenseAttachment,
  listExpenseAttachmentsWithCloud,
  saveExpenseAttachment,
  type ArchivedExpenseAttachment,
} from '../lib/expenseArchive';
import {
  bulkDeleteExpenses,
  bulkUpdateExpenses,
  deleteExpenseRecord,
  EXPENSE_CATEGORIES,
  EXPENSE_DOC_TYPES,
  getExpenseCategoryLabel,
  getExpenseDocTypeLabel,
  isExpenseOverdue,
  markExpensePaidRecord,
  saveExpenseRecord,
  type BulkExpensePatch,
  type SaveExpenseInput,
} from '../lib/expenseService';
import { formatCzk, formatDateCz, getCompanyPalette, round2, toIsoDate } from '../lib/format';
import { matchesFulltextQuery } from '../lib/priceBreakdown';
import { buildZipBlob, downloadBlob, type ZipEntryInput } from '../lib/zipBuilder';
import type {
  Expense,
  ExpenseCategory,
  ExpenseDocumentType,
  ExpenseStatus,
  PaymentMethod,
  VatCheckResult,
} from '../types';
import { ExpenseAttachmentModal } from './ExpenseAttachmentModal';
import {
  ExpenseBulkAttachModal,
  ExpenseBulkDeleteModal,
  ExpenseBulkEditModal,
} from './ExpenseBulkModals';
import { VatCheckPanel } from './VatCheckBadge';

type StatusFilter = 'ALL' | 'UNPAID' | 'OVERDUE' | 'PAID';

function emptyExpenseForm(companyId: string): SaveExpenseInput {
  const today = toIsoDate();
  return {
    companyId,
    documentType: 'RECEIVED_INVOICE',
    category: 'SLUZBY',
    documentNumber: '',
    variableSymbol: '',
    supplierName: '',
    supplierIco: '',
    supplierDic: '',
    supplierBankAccount: '',
    issueDate: today,
    taxDate: today,
    dueDate: today,
    paymentMethod: 'BANK_TRANSFER',
    status: 'UNPAID',
    currency: 'CZK',
    exchangeRate: 1,
    amountWithoutVat: 0,
    vatRate: 21,
    vatAmount: 0,
    totalWithVat: 0,
    base21: 0,
    vat21: 0,
    base12: 0,
    vat12: 0,
    base0: 0,
    reverseCharge: false,
    deductibleVat: true,
    paidDate: '',
    description: '',
    note: '',
  };
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error('Nepodařilo se načíst soubor.'));
    reader.readAsDataURL(file);
  });
}

type ExtractionEngine = 'LOCAL' | 'GEMINI';

interface QueuedExpenseItem {
  queueId: string;
  file: File;
  fileName: string;
  selected: boolean;
  sourceLabel: string;
  status: 'READY' | 'ERROR';
  error?: string;
  draft?: SaveExpenseInput;
}

async function readJsonSafely<T>(resp: Response): Promise<T> {
  const raw = await resp.text();
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Server vrátil prázdnou odpověď (HTTP ${resp.status}).`);
  }
  if (trimmed.startsWith('<!') || trimmed.startsWith('<html') || trimmed.startsWith('<HTML')) {
    throw new Error(
      'AI endpoint není na této adrese dostupný (vrátil HTML). Použijte prosím Lokální čtečku bez AI.'
    );
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    throw new Error(`Neplatná odpověď serveru (HTTP ${resp.status}).`);
  }
}

interface ExpensesViewProps {
  initialFiles?: File[] | null;
  onConsumeInitialFiles?: () => void;
}

export function ExpensesView({ initialFiles, onConsumeInitialFiles }: ExpensesViewProps = {}) {
  const {
    workspace,
    activeCompany,
    isReadOnlyAccountant,
    expenses,
    expensesStorageMode,
    setLocalExpensesState,
    lookupAres,
    checkVatDic,
    notify,
  } = useApp();

  const palette = getCompanyPalette(activeCompany?.accentIndex);
  const ocrInputRef = useRef<HTMLInputElement | null>(null);
  const isdocInputRef = useRef<HTMLInputElement | null>(null);
  const rowAttachInputRef = useRef<HTMLInputElement | null>(null);
  const modalAttachInputRef = useRef<HTMLInputElement | null>(null);
  const bulkAttachInputRef = useRef<HTMLInputElement | null>(null);
  const attachTargetExpenseRef = useRef<Expense | null>(null);
  const consumedFilesRef = useRef<File[] | null>(null);

  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('ALL');
  const [categoryFilter, setCategoryFilter] = useState<'ALL' | ExpenseCategory>('ALL');

  const [engine, setEngine] = useState<ExtractionEngine>('LOCAL');
  const [dragActive, setDragActive] = useState(false);
  const [form, setForm] = useState<SaveExpenseInput | null>(null);
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [pendingAttachmentFile, setPendingAttachmentFile] = useState<File | null>(null);
  const [attachmentsMap, setAttachmentsMap] = useState<Map<string, ArchivedExpenseAttachment>>(
    () => new Map()
  );
  const [attachmentTick, setAttachmentTick] = useState(0);
  const [previewAttachment, setPreviewAttachment] = useState<ArchivedExpenseAttachment | null>(
    null
  );
  const [zipBusy, setZipBusy] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkEditOpen, setBulkEditOpen] = useState(false);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Expense | null>(null);
  const [deletingExpense, setDeletingExpense] = useState(false);
  const [bulkAttachFiles, setBulkAttachFiles] = useState<File[] | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [extractingAi, setExtractingAi] = useState(false);
  const [extractProgress, setExtractProgress] = useState('');
  const [lastExtractError, setLastExtractError] = useState<{ message: string; files: File[] } | null>(
    null
  );
  const [queuedItems, setQueuedItems] = useState<QueuedExpenseItem[]>([]);
  const [committingQueue, setCommittingQueue] = useState(false);
  const [aresBusy, setAresBusy] = useState(false);
  const [vatBusy, setVatBusy] = useState(false);
  const [vatResult, setVatResult] = useState<VatCheckResult | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!workspace?.id) {
      setAttachmentsMap(new Map());
      return;
    }
    listExpenseAttachmentsWithCloud(workspace.id)
      .then((rows) => {
        if (cancelled) return;
        const map = new Map<string, ArchivedExpenseAttachment>();
        for (const r of rows) {
          map.set(r.expenseId, r);
        }
        setAttachmentsMap(map);
      })
      .catch(() => {
        if (!cancelled) setAttachmentsMap(new Map());
      });
    return () => {
      cancelled = true;
    };
  }, [workspace?.id, attachmentTick]);

  const companyExpenses = useMemo(
    () => expenses.filter((e) => !activeCompany || e.companyId === activeCompany.id),
    [expenses, activeCompany]
  );

  const filtered = useMemo(() => {
    const q = deferredSearch.trim();
    return companyExpenses.filter((e) => {
      if (statusFilter === 'UNPAID' && e.status !== 'UNPAID') return false;
      if (statusFilter === 'PAID' && e.status !== 'PAID') return false;
      if (statusFilter === 'OVERDUE' && !isExpenseOverdue(e)) return false;
      if (categoryFilter !== 'ALL' && e.category !== categoryFilter) return false;
      if (!q) return true;
      return matchesFulltextQuery(
        [
          e.supplierName,
          e.documentNumber,
          e.variableSymbol,
          e.supplierIco,
          e.supplierDic,
          e.description,
          e.note,
          e.sourceFileName,
          e.issueDate,
          e.totalWithVat,
          getExpenseCategoryLabel(e.category),
          getExpenseDocTypeLabel(e.documentType),
        ],
        q
      );
    });
  }, [companyExpenses, deferredSearch, statusFilter, categoryFilter]);

  const stats = useMemo(() => {
    let totalNetCzk = 0;
    let totalDeductibleVatCzk = 0;
    let unpaidGrossCzk = 0;
    let overdueCount = 0;
    let paidGrossCzk = 0;

    for (const e of companyExpenses) {
      if (e.status === 'CANCELLED') continue;
      const fx = e.currency && e.currency !== 'CZK' ? e.exchangeRate || 1 : 1;
      const sign = e.documentType === 'CREDIT_NOTE' ? -1 : 1;
      totalNetCzk += e.amountWithoutVat * fx * sign;
      if (e.deductibleVat && e.documentType !== 'PROFORMA') {
        totalDeductibleVatCzk += e.vatAmount * fx * sign;
      }
      if (e.status === 'UNPAID') {
        unpaidGrossCzk += e.totalWithVat * fx * sign;
        if (isExpenseOverdue(e)) overdueCount += 1;
      } else if (e.status === 'PAID') {
        paidGrossCzk += e.totalWithVat * fx * sign;
      }
    }

    return {
      totalNetCzk: round2(totalNetCzk),
      totalDeductibleVatCzk: round2(totalDeductibleVatCzk),
      unpaidGrossCzk: round2(unpaidGrossCzk),
      overdueCount,
      paidGrossCzk: round2(paidGrossCzk),
    };
  }, [companyExpenses]);

  const recalcFromNet = (draft: SaveExpenseInput, net: number, rate: number): SaveExpenseInput => {
    const cleanNet = round2(net);
    const vat = rate > 0 ? round2(cleanNet * (rate / 100)) : 0;
    const total = round2(cleanNet + vat);
    return {
      ...draft,
      amountWithoutVat: cleanNet,
      vatRate: rate,
      vatAmount: vat,
      totalWithVat: total,
      base21: rate === 21 ? cleanNet : 0,
      vat21: rate === 21 ? vat : 0,
      base12: rate === 12 ? cleanNet : 0,
      vat12: rate === 12 ? vat : 0,
      base0: rate === 0 ? cleanNet : 0,
    };
  };

  const recalcFromTotal = (draft: SaveExpenseInput, total: number, rate: number): SaveExpenseInput => {
    const cleanTotal = round2(total);
    const net = rate > 0 ? round2(cleanTotal / (1 + rate / 100)) : cleanTotal;
    const vat = round2(cleanTotal - net);
    return {
      ...draft,
      amountWithoutVat: net,
      vatRate: rate,
      vatAmount: vat,
      totalWithVat: cleanTotal,
      base21: rate === 21 ? net : 0,
      vat21: rate === 21 ? vat : 0,
      base12: rate === 12 ? net : 0,
      vat12: rate === 12 ? vat : 0,
      base0: rate === 0 ? net : 0,
    };
  };

  const filteredWithAttachments = useMemo(
    () =>
      filtered
        .map((exp) => ({ exp, att: attachmentsMap.get(exp.id) }))
        .filter((x): x is { exp: Expense; att: ArchivedExpenseAttachment } => Boolean(x.att)),
    [filtered, attachmentsMap]
  );

  const selectedExpenses = useMemo(
    () => companyExpenses.filter((e) => selectedIds.has(e.id)),
    [companyExpenses, selectedIds]
  );

  const selectedWithAttachments = useMemo(
    () =>
      selectedExpenses
        .map((exp) => ({ exp, att: attachmentsMap.get(exp.id) }))
        .filter((x): x is { exp: Expense; att: ArchivedExpenseAttachment } => Boolean(x.att)),
    [selectedExpenses, attachmentsMap]
  );

  const allFilteredSelected =
    filtered.length > 0 && filtered.every((e) => selectedIds.has(e.id));

  const toggleSelectOne = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAllFiltered = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allFilteredSelected) {
        filtered.forEach((e) => next.delete(e.id));
      } else {
        filtered.forEach((e) => next.add(e.id));
      }
      return next;
    });
  };

  const handleBulkApplyEdit = async (patch: BulkExpensePatch) => {
    if (isReadOnlyAccountant) return;
    if (!workspace || selectedExpenses.length === 0 || bulkBusy) return;
    setBulkBusy(true);
    try {
      const { updated, savedToCloud } = await bulkUpdateExpenses(
        workspace,
        selectedExpenses,
        patch,
        expensesStorageMode === 'local'
      );
      if (!savedToCloud) {
        const map = new Map(updated.map((e) => [e.id, e]));
        setLocalExpensesState((prev) => prev.map((x) => map.get(x.id) || x));
      }
      setBulkEditOpen(false);
      setSelectedIds(new Set());
      notify(`Hromadně upraveno ${updated.length} nákladových dokladů.`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Hromadná úprava nákladů selhala.', 'error');
    } finally {
      setBulkBusy(false);
    }
  };

  const handleBulkQuickMarkPaid = async () => {
    if (isReadOnlyAccountant) return;
    if (!workspace || selectedExpenses.length === 0 || bulkBusy) return;
    const unpaid = selectedExpenses.filter((e) => e.status !== 'PAID');
    if (unpaid.length === 0) {
      notify('Všechny vybrané doklady jsou již označeny jako uhrazené.', 'info');
      return;
    }
    setBulkBusy(true);
    try {
      const { updated, savedToCloud } = await bulkUpdateExpenses(
        workspace,
        unpaid,
        { status: 'PAID', paidDate: toIsoDate() },
        expensesStorageMode === 'local'
      );
      if (!savedToCloud) {
        const map = new Map(updated.map((e) => [e.id, e]));
        setLocalExpensesState((prev) => prev.map((x) => map.get(x.id) || x));
      }
      setSelectedIds(new Set());
      notify(`Označeno ${updated.length} dokladů jako uhrazené.`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Hromadné označení úhrady selhalo.', 'error');
    } finally {
      setBulkBusy(false);
    }
  };

  const handleBulkConfirmDelete = async () => {
    if (isReadOnlyAccountant) return;
    if (!workspace || selectedExpenses.length === 0 || bulkBusy) return;
    setBulkBusy(true);
    try {
      const ids = selectedExpenses.map((e) => e.id);
      const { savedToCloud } = await bulkDeleteExpenses(
        workspace.id,
        ids,
        expensesStorageMode === 'local'
      );
      if (!savedToCloud) {
        const idSet = new Set(ids);
        setLocalExpensesState((prev) => prev.filter((x) => !idSet.has(x.id)));
      }
      await Promise.all(ids.map((id) => deleteExpenseAttachment(id).catch(() => {})));
      setAttachmentTick((t) => t + 1);
      setBulkDeleteOpen(false);
      setSelectedIds(new Set());
      notify(`Trvale smazáno ${ids.length} nákladových dokladů.`, 'info');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Hromadné smazání selhalo.', 'error');
    } finally {
      setBulkBusy(false);
    }
  };

  const handleBulkAttachCommit = async (pairs: Array<{ expense: Expense; file: File }>) => {
    if (isReadOnlyAccountant) return;
    if (!workspace || pairs.length === 0 || bulkBusy) return;
    setBulkBusy(true);
    try {
      for (const { expense, file } of pairs) {
        await saveExpenseAttachment({
          expenseId: expense.id,
          workspaceId: workspace.id,
          companyId: expense.companyId,
          documentNumber: expense.documentNumber || '',
          supplierName: expense.supplierName || '',
          fileName: file.name,
          mimeType: file.type || 'application/octet-stream',
          fileSize: file.size,
          fileBlob: file,
        });
      }
      setAttachmentTick((t) => t + 1);
      setBulkAttachFiles(null);
      notify(`Připojeno ${pairs.length} originálních souborů k uloženým nákladům.`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Hromadné připojení souborů selhalo.', 'error');
    } finally {
      setBulkBusy(false);
    }
  };

  const handleAttachFileToExpense = async (exp: Expense, file: File) => {
    if (isReadOnlyAccountant) return;
    if (!workspace) return;
    try {
      const saved = await saveExpenseAttachment({
        expenseId: exp.id,
        workspaceId: workspace.id,
        companyId: exp.companyId,
        documentNumber: exp.documentNumber || '',
        supplierName: exp.supplierName || '',
        fileName: file.name,
        mimeType: file.type || 'application/octet-stream',
        fileSize: file.size,
        fileBlob: file,
      });
      setAttachmentTick((t) => t + 1);
      if (previewAttachment?.expenseId === exp.id) {
        setPreviewAttachment(saved);
      }
      notify(`Soubor ${file.name} byl připojen k dokladu ${exp.documentNumber || exp.supplierName}.`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Připojení souboru selhalo.', 'error');
    }
  };

  const handleDownloadAttachmentsZip = async (
    items: Array<{ exp: Expense; att: ArchivedExpenseAttachment }>
  ) => {
    if (items.length === 0 || zipBusy) return;
    setZipBusy(true);
    try {
      const entries: ZipEntryInput[] = [];
      const usedNames = new Set<string>();
      const sanitizePart = (text: string) =>
        (text || '')
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .replace(/[^a-zA-Z0-9._-]+/g, '_')
          .replace(/_+/g, '_')
          .replace(/^_|_$/g, '');

      for (const { exp, att } of items) {
        if (!att.fileBlob) continue;
        const buf = new Uint8Array(await att.fileBlob.arrayBuffer());
        const orig = sanitizePart(att.fileName || 'doklad.pdf');
        const dateTag = sanitizePart(exp.issueDate || '');
        const refTag = sanitizePart(exp.documentNumber || exp.supplierName || '').slice(0, 32);
        const base =
          orig && refTag && !orig.toLowerCase().includes(refTag.toLowerCase())
            ? `${dateTag ? `${dateTag}_` : ''}${refTag}_${orig}`
            : `${dateTag ? `${dateTag}_` : ''}${orig || 'doklad.pdf'}`;
        let finalName = base;
        let dup = 2;
        while (usedNames.has(finalName)) {
          finalName = `${dup++}_${base}`;
        }
        usedNames.add(finalName);
        entries.push({ name: finalName, data: buf });
      }

      if (entries.length === 0) {
        notify('Žádné přílohy ke stažení.', 'error');
        return;
      }

      const zipBlob = buildZipBlob(entries);
      const companyTag = sanitizePart(activeCompany?.name || 'naklady').slice(0, 24) || 'naklady';
      downloadBlob(zipBlob, `naklady_doklady_${companyTag}_${toIsoDate()}.zip`);
      notify(`Staženo ${entries.length} přiložených dokladů v ZIP archivu.`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Vytvoření ZIP archivu selhalo.', 'error');
    } finally {
      setZipBusy(false);
    }
  };

  const openNewForm = () => {
    if (isReadOnlyAccountant) return;
    if (!activeCompany) return;
    setVatResult(null);
    setEditingQueueId(null);
    setPendingAttachmentFile(null);
    setForm(emptyExpenseForm(activeCompany.id));
  };

  const openEditForm = (exp: Expense) => {
    if (isReadOnlyAccountant) return;
    setVatResult(null);
    setEditingQueueId(null);
    setPendingAttachmentFile(null);
    setForm({ ...exp });
  };

  const extractSingleExpenseFile = async (
    file: File,
    selectedEngine: ExtractionEngine,
    onProgress?: (label: string) => void
  ): Promise<{ draft: SaveExpenseInput; sourceLabel: string }> => {
    if (!activeCompany) throw new Error('Není vybrána aktivní firma.');
    const lower = file.name.toLowerCase();

    // Always parse ISDOC XML directly without AI/OCR
    if (lower.endsWith('.isdoc') || lower.endsWith('.xml')) {
      const xmlText = await file.text();
      if (lower.endsWith('.isdoc') || xmlText.includes('isdoc.cz') || /<Invoice[\s>]/i.test(xmlText.slice(0, 3000))) {
        const { parseIsdocXmlToExpense } = await import('../lib/isdocAndTaxXml');
        const parsed = parseIsdocXmlToExpense(xmlText);
        if (parsed) {
          return {
            sourceLabel: 'ISDOC XML',
            draft: {
              ...emptyExpenseForm(activeCompany.id),
              ...parsed,
              companyId: activeCompany.id,
              category: 'SLUZBY',
              status: 'UNPAID',
              deductibleVat: Boolean(activeCompany.vatPayer),
              paidDate: '',
              note: 'Importováno přímo z ISDOC XML (bez OCR)',
              sourceFileName: file.name,
            },
          };
        }
      }
    }

    if (selectedEngine === 'LOCAL') {
      const { extractExpenseLocally } = await import('../lib/localExpenseParser');
      const res = await extractExpenseLocally(file, {
        companyId: activeCompany.id,
        vatPayer: Boolean(activeCompany.vatPayer),
        ownCompanyIco: activeCompany.ico,
        ownCompanyDic: activeCompany.dic,
        ownBankAccount: activeCompany.bankAccount,
        onProgress,
      });
      return {
        draft: res.draft,
        sourceLabel:
          res.method === 'ISDOC_XML'
            ? 'ISDOC XML'
            : res.method === 'POHODA_XML'
              ? 'POHODA XML'
              : res.method === 'PDF_TEXT'
                ? 'Lokální PDF'
                : 'Lokální OCR',
      };
    }

    // Gemini AI mode
    onProgress?.(`Gemini AI vytěžuje ${file.name}…`);
    const base64Data = await fileToBase64(file);
    const mimeType =
      file.type || (lower.endsWith('.pdf') ? 'application/pdf' : 'image/jpeg');
    const resp = await apiFetch('/api/ai-expense-import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        base64Data,
        mimeType,
        fileName: file.name,
      }),
    });
    const data = await readJsonSafely<Partial<SaveExpenseInput> & { error?: string }>(resp);
    if (!resp.ok) {
      throw new Error(data.error || 'AI vytěžení dokladu selhalo.');
    }

    const draft: SaveExpenseInput = {
      ...emptyExpenseForm(activeCompany.id),
      ...data,
      companyId: activeCompany.id,
      status: data.documentType === 'RECEIPT' ? 'PAID' : 'UNPAID',
      paidDate: data.documentType === 'RECEIPT' ? data.issueDate || toIsoDate() : '',
      deductibleVat: Boolean(activeCompany.vatPayer),
      sourceFileName: file.name,
    };
    return { draft, sourceLabel: 'Gemini AI' };
  };

  const processExpenseFiles = async (
    files: File[],
    overrideEngine?: ExtractionEngine
  ) => {
    if (!activeCompany || files.length === 0) return;
    const chosenEngine = overrideEngine || engine;
    const isBulkMode = files.length > 1 || queuedItems.length > 0;

    setExtractingAi(true);
    setLastExtractError(null);
    setVatResult(null);

    try {
      // Single file when queue is empty -> open modal directly for fast confirmation
      if (!isBulkMode) {
        const file = files[0];
        setExtractProgress(`Zpracovávám ${file.name}…`);
        try {
          const { draft, sourceLabel } = await extractSingleExpenseFile(
            file,
            chosenEngine,
            (lbl) => setExtractProgress(lbl)
          );
          setEditingQueueId(null);
          setPendingAttachmentFile(file);
          setForm(draft);
          notify(
            `Doklad načten (${sourceLabel}): ${draft.supplierName || file.name} (${formatCzk(draft.totalWithVat, draft.currency)})`
          );
          if (draft.supplierDic) {
            checkVatDic(draft.supplierDic, draft.supplierBankAccount)
              .then((res) => setVatResult(res))
              .catch(() => {});
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Vytěžení dokladu selhalo.';
          setLastExtractError({ message: msg, files });
          notify(msg, 'error');
        }
        return;
      }

      // Multi-file bulk import -> add all to editable review queue
      const newQueued: QueuedExpenseItem[] = [];
      let okCount = 0;
      let errCount = 0;

      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const prefix = `(${i + 1}/${files.length}) ${file.name}: `;
        setExtractProgress(`${prefix}Zpracovávám…`);
        try {
          const { draft, sourceLabel } = await extractSingleExpenseFile(
            file,
            chosenEngine,
            (lbl) => setExtractProgress(`${prefix}${lbl}`)
          );
          newQueued.push({
            queueId: `qexp_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`,
            file,
            fileName: file.name,
            selected: true,
            sourceLabel,
            status: 'READY',
            draft,
          });
          okCount += 1;
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Zpracování dokladu selhalo.';
          newQueued.push({
            queueId: `qexp_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`,
            file,
            fileName: file.name,
            selected: false,
            sourceLabel: chosenEngine === 'LOCAL' ? 'Lokální' : 'Gemini AI',
            status: 'ERROR',
            error: msg,
          });
          errCount += 1;
        }
      }

      setQueuedItems((prev) => [...prev, ...newQueued]);
      if (okCount > 0 && errCount === 0) {
        notify(`Hromadně načteno ${okCount} dokladů do fronty — zkontrolujte a uložte jedním kliknutím.`);
      } else if (okCount > 0) {
        notify(
          `Načteno ${okCount} dokladů, u ${errCount} došlo k chybě (můžete je zkusit lokálně přímo ve frontě).`,
          'info'
        );
      } else {
        notify(`Nepodařilo se načíst žádný z ${errCount} dokladů. Zkuste přepnout na Lokální čtečku.`, 'error');
      }
    } finally {
      setExtractingAi(false);
      setExtractProgress('');
    }
  };

  const handleAiOcrUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (isReadOnlyAccountant) return;
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;
    e.target.value = '';
    await processExpenseFiles(files);
  };

  const handleIsdocUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (isReadOnlyAccountant) return;
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;
    e.target.value = '';
    await processExpenseFiles(files, 'LOCAL');
  };

  const handleDropFiles = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (isReadOnlyAccountant) return;
    e.stopPropagation();
    setDragActive(false);
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length > 0) {
      void processExpenseFiles(files);
    }
  };

  const handleRetryQueuedItem = async (queueId: string, retryEngine: ExtractionEngine) => {
    const item = queuedItems.find((q) => q.queueId === queueId);
    if (!item || extractingAi) return;
    setExtractingAi(true);
    setExtractProgress(`Opakuji ${item.fileName}…`);
    try {
      const { draft, sourceLabel } = await extractSingleExpenseFile(item.file, retryEngine, (lbl) =>
        setExtractProgress(lbl)
      );
      setQueuedItems((prev) =>
        prev.map((q) =>
          q.queueId === queueId
            ? { ...q, status: 'READY', selected: true, sourceLabel, error: undefined, draft }
            : q
        )
      );
      notify(`Doklad ${item.fileName} úspěšně načten (${sourceLabel}).`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Zpracování selhalo.';
      setQueuedItems((prev) =>
        prev.map((q) => (q.queueId === queueId ? { ...q, status: 'ERROR', error: msg } : q))
      );
      notify(msg, 'error');
    } finally {
      setExtractingAi(false);
      setExtractProgress('');
    }
  };

  const updateQueuedDraft = (
    queueId: string,
    updater: (draft: SaveExpenseInput) => SaveExpenseInput
  ) => {
    setQueuedItems((prev) =>
      prev.map((q) => (q.queueId === queueId && q.draft ? { ...q, draft: updater(q.draft) } : q))
    );
  };

  const handleCommitBulkQueue = async () => {
    if (isReadOnlyAccountant) return;
    if (!workspace || committingQueue) return;
    const toSave = queuedItems.filter((q) => q.selected && q.status === 'READY' && q.draft);
    if (toSave.length === 0) {
      notify('Vyberte alespoň jeden připravený doklad k uložení.', 'error');
      return;
    }

    setCommittingQueue(true);
    const savedIds = new Set<string>();
    const newlySavedLocal: Expense[] = [];
    let failed = 0;

    try {
      for (const item of toSave) {
        if (!item.draft) continue;
        try {
          const res = await saveExpenseRecord(
            workspace,
            {
              ...item.draft,
              supplierName: item.draft.supplierName.trim() || item.fileName,
            },
            expensesStorageMode === 'local'
          );
          if (!res.savedToCloud) {
            newlySavedLocal.push(res.expense);
          }
          await saveExpenseAttachment({
            expenseId: res.expense.id,
            workspaceId: workspace.id,
            companyId: res.expense.companyId,
            documentNumber: res.expense.documentNumber || '',
            supplierName: res.expense.supplierName || '',
            fileName: item.file.name,
            mimeType: item.file.type || 'application/octet-stream',
            fileSize: item.file.size,
            fileBlob: item.file,
          }).catch(() => {});
          savedIds.add(item.queueId);
        } catch {
          failed += 1;
        }
      }

      if (newlySavedLocal.length > 0) {
        setLocalExpensesState((prev) => {
          const existingIds = new Set(newlySavedLocal.map((x) => x.id));
          return [...newlySavedLocal, ...prev.filter((x) => !existingIds.has(x.id))].sort((a, b) =>
            (b.issueDate || '').localeCompare(a.issueDate || '')
          );
        });
      }

      if (savedIds.size > 0) {
        setAttachmentTick((t) => t + 1);
      }

      setQueuedItems((prev) => prev.filter((q) => !savedIds.has(q.queueId)));
      notify(
        failed > 0
          ? `Uloženo ${savedIds.size} nákladových dokladů (${failed} se nepodařilo uložit).`
          : `Hromadně uloženo ${savedIds.size} nákladových dokladů včetně originálních souborů.`
      );
    } finally {
      setCommittingQueue(false);
    }
  };

  useEffect(() => {
    if (!initialFiles || initialFiles.length === 0 || !activeCompany) return;
    if (consumedFilesRef.current === initialFiles) return;
    consumedFilesRef.current = initialFiles;
    onConsumeInitialFiles?.();
    void processExpenseFiles(initialFiles);
  }, [initialFiles, activeCompany]);

  const handleAresLookup = async () => {
    if (!form) return;
    const ico = form.supplierIco.replace(/\D/g, '');
    if (ico.length !== 8) {
      notify('Zadejte platné 8místné IČO dodavatele.', 'error');
      return;
    }
    setAresBusy(true);
    try {
      const subj = await lookupAres(ico);
      const nextDic = subj.dic || form.supplierDic;
      setForm({
        ...form,
        supplierIco: subj.ico,
        supplierDic: nextDic,
        supplierName: subj.name || form.supplierName,
      });
      notify(`Dodavatel načten z ARES: ${subj.name}`);
      if (nextDic) {
        checkVatDic(nextDic, form.supplierBankAccount)
          .then((res) => setVatResult(res))
          .catch(() => {});
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'ARES dotaz selhal.', 'error');
    } finally {
      setAresBusy(false);
    }
  };

  const handleVatCheck = async () => {
    if (!form) return;
    const dic = form.supplierDic.trim() || (form.supplierIco.replace(/\D/g, '').length === 8 ? `CZ${form.supplierIco.replace(/\D/g, '')}` : '');
    if (!dic) {
      notify('Zadejte DIČ nebo IČO dodavatele pro ověření v ADIS / EU VIES.', 'error');
      return;
    }
    setVatBusy(true);
    try {
      const res = await checkVatDic(dic, form.supplierBankAccount);
      setVatResult(res);
      if (res.adis?.status === 'UNRELIABLE') {
        notify(`POZOR: ${dic} je nespolehlivý plátce DPH!`, 'error');
      } else {
        notify(`DIČ ${res.dic} ověřeno.`);
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Ověření DIČ selhalo.', 'error');
    } finally {
      setVatBusy(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isReadOnlyAccountant) return;
    if (!workspace || !form) return;

    // If editing an item from the bulk queue, update it inside the queue instead of saving immediately
    if (editingQueueId) {
      setQueuedItems((prev) =>
        prev.map((q) => (q.queueId === editingQueueId ? { ...q, draft: { ...form }, status: 'READY' } : q))
      );
      setForm(null);
      setEditingQueueId(null);
      setVatResult(null);
      notify('Položka ve frontě hromadného importu byla upravena.', 'info');
      return;
    }

    setSaving(true);
    try {
      const { expense, savedToCloud } = await saveExpenseRecord(
        workspace,
        pendingAttachmentFile && !form.sourceFileName
          ? { ...form, sourceFileName: pendingAttachmentFile.name }
          : form,
        expensesStorageMode === 'local'
      );
      if (!savedToCloud) {
        setLocalExpensesState((prev) =>
          [expense, ...prev.filter((item) => item.id !== expense.id)].sort((a, b) =>
            (b.issueDate || '').localeCompare(a.issueDate || '')
          )
        );
      }
      if (pendingAttachmentFile) {
        await saveExpenseAttachment({
          expenseId: expense.id,
          workspaceId: workspace.id,
          companyId: expense.companyId,
          documentNumber: expense.documentNumber || '',
          supplierName: expense.supplierName || '',
          fileName: pendingAttachmentFile.name,
          mimeType: pendingAttachmentFile.type || 'application/octet-stream',
          fileSize: pendingAttachmentFile.size,
          fileBlob: pendingAttachmentFile,
        }).catch(() => {});
        setAttachmentTick((t) => t + 1);
      }
      notify(form.id ? 'Nákladový doklad byl upraven.' : 'Nákladový doklad byl uložen.');
      setForm(null);
      setPendingAttachmentFile(null);
      setVatResult(null);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Uložení nákladu selhalo.', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleMarkPaid = async (exp: Expense) => {
    if (isReadOnlyAccountant) return;
    if (!workspace) return;
    try {
      const { expense, savedToCloud } = await markExpensePaidRecord(
        workspace,
        exp,
        toIsoDate(),
        '',
        expensesStorageMode === 'local'
      );
      if (!savedToCloud) {
        setLocalExpensesState((prev) => prev.map((x) => (x.id === expense.id ? expense : x)));
      }
      notify(`Doklad ${exp.documentNumber || exp.supplierName} označen jako uhrazený.`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Změna stavu selhala.', 'error');
    }
  };

  const handleConfirmDelete = async () => {
    if (!workspace || !deleteTarget || isReadOnlyAccountant) return;
    setDeletingExpense(true);
    try {
      const exp = deleteTarget;
      const { savedToCloud } = await deleteExpenseRecord(
        workspace.id,
        exp.id,
        expensesStorageMode === 'local'
      );
      if (!savedToCloud) {
        setLocalExpensesState((prev) => prev.filter((x) => x.id !== exp.id));
      }
      await deleteExpenseAttachment(exp.id);
      setAttachmentTick((t) => t + 1);
      notify('Nákladový doklad byl odstraněn.', 'info');
      setDeleteTarget(null);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Odstranění selhalo.', 'error');
    } finally {
      setDeletingExpense(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div>
          <p className="text-xs font-medium uppercase tracking-wider text-slate-500">
            Přijaté faktury, účtenky a provozní náklady · {activeCompany?.name}
          </p>
          <h1 className="text-2xl font-bold text-slate-900 mt-1">Náklady a přijaté doklady</h1>
          <p className="text-sm text-slate-500 mt-0.5 tabular-nums">
            {companyExpenses.length} evidovaných dokladů · odpočet DPH na vstupu · párování s bankou
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {filteredWithAttachments.length > 0 && (
            <button
              type="button"
              disabled={zipBusy}
              onClick={() => handleDownloadAttachmentsZip(filteredWithAttachments)}
              className="inline-flex items-center gap-2 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg whitespace-nowrap disabled:opacity-60"
            >
              {zipBusy ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Archive className="w-4 h-4" />
              )}
              Stáhnout přílohy (ZIP · {filteredWithAttachments.length})
            </button>
          )}
          {!isReadOnlyAccountant && (
            <>
              <input
                ref={ocrInputRef}
                type="file"
                multiple
                accept="image/*,.pdf,.isdoc,.xml"
                onChange={handleAiOcrUpload}
                className="hidden"
              />
              <input
                ref={isdocInputRef}
                type="file"
                multiple
                accept=".isdoc,.xml"
                onChange={handleIsdocUpload}
                className="hidden"
              />
              <input
                ref={rowAttachInputRef}
                type="file"
                accept="image/*,.pdf,.isdoc,.xml"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  const target = attachTargetExpenseRef.current;
                  attachTargetExpenseRef.current = null;
                  if (file && target) {
                    void handleAttachFileToExpense(target, file);
                  }
                }}
                className="hidden"
              />
              <input
                ref={bulkAttachInputRef}
                type="file"
                multiple
                accept="image/*,.pdf,.isdoc,.xml"
                onChange={(e) => {
                  const files = Array.from(e.target.files || []);
                  e.target.value = '';
                  if (files.length > 0) {
                    setBulkAttachFiles(files);
                  }
                }}
                className="hidden"
              />
              {companyExpenses.length > 0 && (
                <button
                  type="button"
                  disabled={bulkBusy}
                  onClick={() => bulkAttachInputRef.current?.click()}
                  title="Hromadně přiřadit PDF / fotky k již uloženým nákladům bez nutnosti je mazat"
                  className="inline-flex items-center gap-2 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg whitespace-nowrap disabled:opacity-60"
                >
                  <Paperclip className="w-4 h-4" />
                  Připojit k uloženým
                </button>
              )}
              <button
                type="button"
                disabled={extractingAi}
                onClick={() => isdocInputRef.current?.click()}
                className="inline-flex items-center gap-2 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg whitespace-nowrap disabled:opacity-60"
              >
                <FileCode2 className="w-4 h-4" />
                Import ISDOC
              </button>
              <button
                type="button"
                disabled={extractingAi}
                onClick={() => ocrInputRef.current?.click()}
                className="inline-flex items-center gap-2 px-3.5 py-2 text-sm font-medium text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg whitespace-nowrap disabled:opacity-60"
              >
                {extractingAi ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Files className="w-4 h-4" />
                )}
                {extractingAi ? 'Zpracovávám…' : 'Nahrát 1 nebo více faktur'}
              </button>
              <button
                type="button"
                onClick={openNewForm}
                style={{ backgroundColor: palette.primary }}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white rounded-lg hover:opacity-95 whitespace-nowrap"
              >
                <Plus className="w-4 h-4" />
                Nový náklad
              </button>
            </>
          )}
        </div>
      </div>

      {/* Bulk Upload Dropzone + Engine Switcher (Local vs Gemini AI) */}
      {!isReadOnlyAccountant && (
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
          onDrop={handleDropFiles}
          className={`bg-white border rounded-xl p-4 space-y-3 transition-colors ${
            dragActive ? 'border-slate-900 bg-slate-50' : 'border-dashed border-slate-300'
          }`}
        >
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-9 h-9 rounded-lg bg-slate-100 text-slate-700 flex items-center justify-center shrink-0">
                {extractingAi ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Upload className="w-4 h-4" />
                )}
              </div>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-slate-900">
                  {extractingAi
                    ? extractProgress || 'Zpracovávám nahrané doklady…'
                    : 'Hromadný import přijatých faktur a účtenek (přetáhněte 1 i 20 souborů najednou)'}
                </p>
                <p className="text-xs text-slate-500 mt-0.5">
                  {engine === 'LOCAL'
                    ? 'Lokální čtečka v prohlížeči: ISDOC/XML, PDF i fotky bez AI limitů a bez chyb 503 · IČO automaticky doplní z ARES'
                    : 'Gemini AI extrakce: vhodné pro složité nebo rozmazané účtenky (ISDOC se vždy načítá přesně bez OCR)'}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <div className="inline-flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200">
                <button
                  type="button"
                  onClick={() => {
                    setEngine('LOCAL');
                    setLastExtractError(null);
                  }}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    engine === 'LOCAL'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Cpu className="w-3.5 h-3.5 text-emerald-700" />
                  Lokální (bez AI · bez 503)
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setEngine('GEMINI');
                    setLastExtractError(null);
                  }}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    engine === 'GEMINI'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  Gemini AI
                </button>
              </div>

              <button
                type="button"
                disabled={extractingAi}
                onClick={() => ocrInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap disabled:opacity-60"
              >
                <Camera className="w-3.5 h-3.5" />
                Vybrat soubory
              </button>
            </div>
          </div>

          {lastExtractError && !extractingAi && (
            <div className="bg-amber-50 border border-amber-200 rounded-lg px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <p className="text-xs text-amber-950 leading-relaxed">{lastExtractError.message}</p>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    const retryFiles = lastExtractError.files;
                    setEngine('LOCAL');
                    setLastExtractError(null);
                    void processExpenseFiles(retryFiles, 'LOCAL');
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-emerald-950 bg-emerald-100 hover:bg-emerald-200 rounded-md whitespace-nowrap"
                >
                  <Cpu className="w-3.5 h-3.5" />
                  Zpracovat lokálně (bez AI)
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const retryFiles = lastExtractError.files;
                    setLastExtractError(null);
                    void processExpenseFiles(retryFiles, engine);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md whitespace-nowrap"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Zkusit znovu
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Bulk Import Review Queue */}
      {queuedItems.length > 0 && (
        <div className="bg-white border border-slate-300 rounded-xl overflow-hidden">
          <div className="px-5 py-3.5 bg-slate-50 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 tabular-nums">
                Fronta hromadného importu ({queuedItems.filter((q) => q.selected && q.status === 'READY').length} z {queuedItems.length} připraveno)
              </h2>
              <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                Celkem vybráno:{' '}
                <strong className="text-slate-900">
                  {formatCzk(
                    round2(
                      queuedItems
                        .filter((q) => q.selected && q.draft)
                        .reduce((s, q) => {
                          const d = q.draft!;
                          const fx = d.currency !== 'CZK' ? d.exchangeRate || 1 : 1;
                          return s + d.totalWithVat * fx;
                        }, 0)
                    )
                  )}
                </strong>
                {' · '}Údaje můžete upravit přímo v tabulce nebo kliknout na tužku pro detail.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={extractingAi || committingQueue}
                onClick={() => ocrInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" />
                Přidat další
              </button>
              <button
                type="button"
                disabled={committingQueue}
                onClick={() => setQueuedItems([])}
                className="px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900"
              >
                Zrušit frontu
              </button>
              <button
                type="button"
                disabled={
                  committingQueue ||
                  queuedItems.filter((q) => q.selected && q.status === 'READY' && q.draft).length === 0
                }
                onClick={handleCommitBulkQueue}
                style={{ backgroundColor: palette.primary }}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium text-white rounded-lg hover:opacity-95 disabled:opacity-50 whitespace-nowrap"
              >
                {committingQueue ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <CheckCircle2 className="w-3.5 h-3.5" />
                )}
                Uložit vybrané do Nákladů (
                {queuedItems.filter((q) => q.selected && q.status === 'READY' && q.draft).length})
              </button>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  <th className="py-2.5 px-3 w-8">
                    <input
                      type="checkbox"
                      checked={
                        queuedItems.some((q) => q.status === 'READY') &&
                        queuedItems.filter((q) => q.status === 'READY').every((q) => q.selected)
                      }
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setQueuedItems((prev) =>
                          prev.map((q) => (q.status === 'READY' ? { ...q, selected: checked } : q))
                        );
                      }}
                      className="rounded border-slate-300"
                    />
                  </th>
                  <th className="py-2.5 px-3">Dodavatel / Soubor</th>
                  <th className="py-2.5 px-3">Doklad / VS</th>
                  <th className="py-2.5 px-3">Kategorie</th>
                  <th className="py-2.5 px-3">DUZP / Splatnost</th>
                  <th className="py-2.5 px-3 text-right">Celkem s DPH</th>
                  <th className="py-2.5 px-3 text-right">Akce</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {queuedItems.map((q) => {
                  if (q.status === 'ERROR' || !q.draft) {
                    return (
                      <tr key={q.queueId} className="bg-red-50/40">
                        <td className="py-2.5 px-3" />
                        <td className="py-2.5 px-3" colSpan={5}>
                          <p className="font-medium text-slate-900">{q.fileName}</p>
                          <p className="text-red-700 mt-0.5">{q.error || 'Chyba zpracování'}</p>
                        </td>
                        <td className="py-2.5 px-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={extractingAi}
                              onClick={() => handleRetryQueuedItem(q.queueId, 'LOCAL')}
                              className="px-2 py-1 text-[11px] font-medium text-emerald-900 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 rounded-md"
                            >
                              Lokálně
                            </button>
                            <button
                              type="button"
                              disabled={extractingAi}
                              onClick={() => handleRetryQueuedItem(q.queueId, 'GEMINI')}
                              className="px-2 py-1 text-[11px] font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-md"
                            >
                              Zkusit AI
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setQueuedItems((prev) => prev.filter((x) => x.queueId !== q.queueId))
                              }
                              className="p-1 text-slate-400 hover:text-red-600"
                              title="Odebrat z fronty"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  }

                  const d = q.draft;
                  return (
                    <tr key={q.queueId} className="hover:bg-slate-50/60">
                      <td className="py-2.5 px-3 align-top pt-3">
                        <input
                          type="checkbox"
                          checked={q.selected}
                          onChange={(e) =>
                            setQueuedItems((prev) =>
                              prev.map((x) =>
                                x.queueId === q.queueId ? { ...x, selected: e.target.checked } : x
                              )
                            )
                          }
                          className="rounded border-slate-300"
                        />
                      </td>
                      <td className="py-2.5 px-3 min-w-[200px]">
                        <input
                          type="text"
                          value={d.supplierName}
                          onChange={(e) =>
                            updateQueuedDraft(q.queueId, (prev) => ({
                              ...prev,
                              supplierName: e.target.value,
                            }))
                          }
                          placeholder="Název dodavatele"
                          className="w-full px-2 py-1 text-xs font-medium text-slate-900 bg-white border border-slate-200 rounded-md"
                        />
                        <p className="text-[11px] text-slate-400 mt-0.5 truncate max-w-[240px]">
                          {q.fileName} · {q.sourceLabel}
                          {d.supplierIco ? ` · IČO ${d.supplierIco}` : ''}
                        </p>
                      </td>
                      <td className="py-2.5 px-3 min-w-[140px]">
                        <input
                          type="text"
                          value={d.documentNumber}
                          onChange={(e) =>
                            updateQueuedDraft(q.queueId, (prev) => ({
                              ...prev,
                              documentNumber: e.target.value,
                            }))
                          }
                          placeholder="Číslo dokladu"
                          className="w-full px-2 py-1 text-xs font-mono bg-white border border-slate-200 rounded-md"
                        />
                        <p className="text-[11px] text-slate-400 mt-0.5 font-mono">
                          VS: {d.variableSymbol || '—'}
                        </p>
                      </td>
                      <td className="py-2.5 px-3">
                        <select
                          value={d.category}
                          onChange={(e) =>
                            updateQueuedDraft(q.queueId, (prev) => ({
                              ...prev,
                              category: e.target.value as ExpenseCategory,
                            }))
                          }
                          className="px-2 py-1 text-xs bg-white border border-slate-200 rounded-md"
                        >
                          {EXPENSE_CATEGORIES.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.label}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap tabular-nums">
                        <p className="text-slate-700">{formatDateCz(d.taxDate || d.issueDate)}</p>
                        <p className="text-[11px] text-slate-400">Spl. {formatDateCz(d.dueDate)}</p>
                      </td>
                      <td className="py-2.5 px-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1 justify-end">
                          <input
                            type="number"
                            step="0.01"
                            value={d.totalWithVat}
                            onChange={(e) =>
                              updateQueuedDraft(q.queueId, (prev) =>
                                recalcFromTotal(prev, Number(e.target.value || 0), prev.vatRate)
                              )
                            }
                            className="w-24 px-2 py-1 text-xs font-mono font-semibold text-right bg-white border border-slate-200 rounded-md tabular-nums"
                          />
                          <select
                            value={d.currency}
                            onChange={(e) => {
                              const nextCur = e.target.value;
                              updateQueuedDraft(q.queueId, (prev) => ({
                                ...prev,
                                currency: nextCur,
                                exchangeRate: nextCur === 'CZK' ? 1 : prev.exchangeRate || 1,
                              }));
                            }}
                            aria-label="Měna"
                            className="px-1.5 py-1 text-[11px] text-slate-700 bg-white border border-slate-200 rounded-md"
                          >
                            <option value="CZK">CZK</option>
                            <option value="EUR">EUR</option>
                            <option value="GBP">GBP</option>
                            <option value="USD">USD</option>
                            <option value="PLN">PLN</option>
                            <option value="CHF">CHF</option>
                          </select>
                        </div>
                        <div className="mt-1 inline-flex items-center justify-end gap-1.5 text-[11px] text-slate-500 tabular-nums">
                          <select
                            value={d.vatRate}
                            onChange={(e) => {
                              const nextRate = Number(e.target.value);
                              updateQueuedDraft(q.queueId, (prev) =>
                                recalcFromTotal(prev, prev.totalWithVat, nextRate)
                              );
                            }}
                            aria-label="Sazba DPH"
                            className="px-1 py-0.5 text-[11px] text-slate-600 bg-white border border-slate-200 rounded"
                          >
                            <option value={21}>DPH 21%</option>
                            <option value={12}>DPH 12%</option>
                            <option value={0}>DPH 0%</option>
                            {d.vatRate !== 21 && d.vatRate !== 12 && d.vatRate !== 0 && (
                              <option value={d.vatRate}>DPH {d.vatRate}%</option>
                            )}
                          </select>
                          <span>({formatCzk(d.vatAmount, d.currency)})</span>
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingQueueId(q.queueId);
                              setVatResult(null);
                              setForm({ ...d });
                            }}
                            title="Upravit celý doklad"
                            className="p-1.5 text-slate-500 hover:text-slate-900 rounded-md"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setQueuedItems((prev) => prev.filter((x) => x.queueId !== q.queueId))
                            }
                            title="Odebrat z fronty"
                            className="p-1.5 text-slate-400 hover:text-red-600 rounded-md"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {expensesStorageMode === 'local' && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 text-xs text-amber-950 flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
          <p className="leading-relaxed">
            <strong>Lokální režim ukládání nákladů:</strong> Sdílená Android databáze zatím nemá v
            pravidlech Firestore povolenou kolekci <span className="font-mono">expenses</span>.
            Doklady se bezpečně ukládají lokálně a započítávají do DPH, cashflow i balíčku pro
            účetní; po přidání pravidla pro <span className="font-mono">expenses</span> v Android
            projektu se automaticky zapne cloudová synchronizace.
          </p>
        </div>
      )}

      {/* KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <span className="text-xs font-medium text-slate-500">Náklady bez DPH</span>
          <p className="mt-2 text-2xl font-bold text-slate-900 tabular-nums">
            {formatCzk(stats.totalNetCzk)}
          </p>
          <p className="mt-1 text-xs text-slate-500">Všechny evidované doklady firmy</p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <span className="text-xs font-medium text-slate-500">Odpočet DPH na vstupu</span>
          <p className="mt-2 text-2xl font-bold text-emerald-700 tabular-nums">
            {formatCzk(stats.totalDeductibleVatCzk)}
          </p>
          <p className="mt-1 text-xs text-slate-500">Započítáno do EPO DPHDP3 & DPHKH1</p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <span className="text-xs font-medium text-slate-500">Neuhrazené závazky</span>
          <p className="mt-2 text-2xl font-bold text-slate-900 tabular-nums">
            {formatCzk(stats.unpaidGrossCzk)}
          </p>
          <p className="mt-1 text-xs text-slate-500 tabular-nums">
            <span className={stats.overdueCount > 0 ? 'text-red-600 font-semibold' : ''}>
              {stats.overdueCount} po splatnosti
            </span>
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <span className="text-xs font-medium text-slate-500">Uhrazeno celkem</span>
          <p className="mt-2 text-2xl font-bold text-slate-900 tabular-nums">
            {formatCzk(stats.paidGrossCzk)}
          </p>
          <p className="mt-1 text-xs text-slate-500">Včetně spárovaných odchozích plateb</p>
        </div>
      </div>

      {/* Filters */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200">
            {(
              [
                ['ALL', 'Vše'],
                ['UNPAID', 'Neuhrazené'],
                ['OVERDUE', 'Po splatnosti'],
                ['PAID', 'Uhrazené'],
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

          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value as 'ALL' | ExpenseCategory)}
            className="px-3 py-1.5 text-xs font-medium bg-slate-50 border border-slate-200 rounded-lg text-slate-700"
          >
            <option value="ALL">Všechny kategorie</option>
            {EXPENSE_CATEGORIES.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </select>
        </div>

        <div className="relative w-full lg:w-80">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Hledat dodavatele, číslo dokladu, VS, IČO…"
            className="w-full pl-9 pr-3 py-1.5 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-slate-400"
          />
        </div>
      </div>

      {/* Bulk Action Bar */}
      {selectedExpenses.length > 0 && (
        <div className="bg-slate-900 text-white rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 text-sm">
            <span className="font-semibold tabular-nums">
              Vybráno {selectedExpenses.length} dokladů
            </span>
            <button
              type="button"
              onClick={() => setSelectedIds(new Set())}
              className="text-xs text-slate-300 hover:text-white underline underline-offset-2"
            >
              Zrušit výběr
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {selectedWithAttachments.length > 0 && (
              <button
                type="button"
                disabled={zipBusy}
                onClick={() => handleDownloadAttachmentsZip(selectedWithAttachments)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-900 bg-white hover:bg-slate-100 rounded-lg disabled:opacity-60"
              >
                <Archive className="w-3.5 h-3.5" />
                Stáhnout přílohy (ZIP · {selectedWithAttachments.length})
              </button>
            )}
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
                  onClick={handleBulkQuickMarkPaid}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-emerald-950 bg-emerald-300 hover:bg-emerald-200 rounded-lg disabled:opacity-60"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  Označit uhrazené
                </button>
                <button
                  type="button"
                  disabled={bulkBusy}
                  onClick={() => setBulkDeleteOpen(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-lg disabled:opacity-60"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Smazat ({selectedExpenses.length})
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {/* Table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {filtered.length === 0 ? (
          <div className="p-12 text-center">
            <Receipt className="w-8 h-8 text-slate-300 mx-auto" />
            <p className="mt-3 text-sm font-medium text-slate-900">Zatím žádné nákladové doklady</p>
            <p className="mt-1 text-xs text-slate-500 max-w-md mx-auto">
              Nahrajte fotku účtenky z mobilu, PDF fakturu od dodavatele (AI ji vytěží za pár sekund)
              nebo importujte elektronickou fakturu ISDOC.
            </p>
            {!isReadOnlyAccountant && (
              <div className="mt-4 flex items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => ocrInputRef.current?.click()}
                  className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg"
                >
                  <Upload className="w-3.5 h-3.5" />
                  Nahrát účtenku / PDF
                </button>
                <button
                  type="button"
                  onClick={openNewForm}
                  style={{ backgroundColor: palette.primary }}
                  className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-white rounded-lg"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Zadat ručně
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  <th className="py-3 pl-4 pr-2 w-9">
                    <input
                      type="checkbox"
                      checked={allFilteredSelected}
                      onChange={toggleSelectAllFiltered}
                      aria-label="Vybrat všechny zobrazené náklady"
                      className="rounded border-slate-300 cursor-pointer"
                    />
                  </th>
                  <th className="py-3 px-4">Dodavatel / Popis</th>
                  <th className="py-3 px-4">Doklad / VS</th>
                  <th className="py-3 px-4">DUZP / Splatnost</th>
                  <th className="py-3 px-4 text-right">Bez DPH / DPH</th>
                  <th className="py-3 px-4 text-right">Celkem s DPH</th>
                  <th className="py-3 px-4">Stav</th>
                  <th className="py-3 px-4 text-right">Akce</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {filtered.map((exp) => {
                  const overdue = isExpenseOverdue(exp);
                  const attachment = attachmentsMap.get(exp.id);
                  const isSelected = selectedIds.has(exp.id);
                  return (
                    <tr
                      key={exp.id}
                      className={isSelected ? 'bg-slate-50' : 'hover:bg-slate-50/60'}
                    >
                      <td className="py-3 pl-4 pr-2 w-9">
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleSelectOne(exp.id)}
                          aria-label={`Vybrat ${exp.supplierName}`}
                          className="rounded border-slate-300 cursor-pointer"
                        />
                      </td>
                      <td className="py-3 px-4 max-w-xs">
                        <p className="font-medium text-slate-900 truncate">{exp.supplierName}</p>
                        <p className="text-xs text-slate-500 truncate">
                          {getExpenseCategoryLabel(exp.category)}
                          {exp.description ? ` · ${exp.description}` : ''}
                        </p>
                      </td>
                      <td className="py-3 px-4 font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                        <p>{exp.documentNumber || '—'}</p>
                        <p className="text-slate-400 font-sans">
                          {getExpenseDocTypeLabel(exp.documentType)}
                          {exp.variableSymbol ? ` · VS ${exp.variableSymbol}` : ''}
                        </p>
                      </td>
                      <td className="py-3 px-4 text-xs text-slate-600 tabular-nums whitespace-nowrap">
                        <p>{formatDateCz(exp.taxDate || exp.issueDate)}</p>
                        <p className={overdue ? 'text-red-600 font-medium' : 'text-slate-400'}>
                          Spl. {formatDateCz(exp.dueDate)}
                        </p>
                      </td>
                      <td className="py-3 px-4 text-right text-xs tabular-nums whitespace-nowrap">
                        <p className="text-slate-700">
                          {formatCzk(exp.amountWithoutVat, exp.currency)}
                        </p>
                        <p className="text-slate-400">
                          DPH {exp.vatRate}%: {formatCzk(exp.vatAmount, exp.currency)}
                          {!exp.deductibleVat ? ' (bez odpočtu)' : ''}
                        </p>
                      </td>
                      <td className="py-3 px-4 text-right font-semibold text-slate-900 tabular-nums whitespace-nowrap">
                        {formatCzk(exp.totalWithVat, exp.currency)}
                      </td>
                      <td className="py-3 px-4 text-xs whitespace-nowrap">
                        {exp.status === 'PAID' ? (
                          <span className="text-emerald-700 font-medium">
                            Uhrazeno {exp.paidDate ? `(${formatDateCz(exp.paidDate)})` : ''}
                          </span>
                        ) : overdue ? (
                          <span className="text-red-600 font-semibold">Po splatnosti</span>
                        ) : exp.status === 'CANCELLED' ? (
                          <span className="text-slate-400">Stornováno</span>
                        ) : (
                          <span className="text-amber-700 font-medium">Neuhrazeno</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          {attachment ? (
                            <>
                              <button
                                type="button"
                                onClick={async () => {
                                  if (attachment.fileBlob && attachment.fileBlob.size > 0) {
                                    setPreviewAttachment(attachment);
                                    return;
                                  }
                                  const fetched = await getExpenseAttachment(attachment.expenseId, {
                                    workspaceId: attachment.workspaceId,
                                    fileName: attachment.fileName,
                                    storagePath: attachment.storagePath,
                                  }).catch(() => null);
                                  if (fetched) setPreviewAttachment(fetched);
                                  else notify('Přílohu se nepodařilo stáhnout z cloudu.', 'error');
                                }}
                                title={`Náhled: ${attachment.fileName}`}
                                className="p-1.5 text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-md"
                              >
                                <Eye className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                onClick={() => downloadExpenseAttachment(attachment)}
                                title={`Stáhnout ${attachment.fileName}`}
                                className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 hover:text-slate-900 rounded-md"
                              >
                                <Download className="w-3.5 h-3.5" />
                                Stáhnout
                              </button>
                            </>
                          ) : (
                            !isReadOnlyAccountant && (
                              <button
                                type="button"
                                onClick={() => {
                                  attachTargetExpenseRef.current = exp;
                                  rowAttachInputRef.current?.click();
                                }}
                                title="Připojit originální PDF / fotku dokladu"
                                className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-md"
                              >
                                <Paperclip className="w-4 h-4" />
                              </button>
                            )
                          )}
                          {!isReadOnlyAccountant && exp.status === 'UNPAID' && (
                            <button
                              type="button"
                              onClick={() => handleMarkPaid(exp)}
                              title="Označit jako uhrazené"
                              className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-emerald-800 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 rounded-md"
                            >
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              Uhrazeno
                            </button>
                          )}
                          {!isReadOnlyAccountant && (
                            <>
                              <button
                                type="button"
                                onClick={() => openEditForm(exp)}
                                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-md"
                                title="Upravit"
                              >
                                <Edit3 className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                onClick={() => setDeleteTarget(exp)}
                                className="p-1.5 text-slate-400 hover:text-red-600 rounded-md"
                                title="Odstranit"
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            </>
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

      {/* Modal: Create / Edit Expense */}
      {form && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4 overflow-y-auto">
          <form
            onSubmit={handleSave}
            className="w-full max-w-2xl bg-white border border-slate-200 rounded-xl p-6 space-y-4 my-8"
          >
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div>
                <h3 className="text-base font-semibold text-slate-900 flex items-center gap-2">
                  {form.sourceFileName ? <Sparkles className="w-4 h-4 text-emerald-600" /> : null}
                  {form.id ? 'Upravit nákladový doklad' : 'Nový náklad / přijatá faktura'}
                </h3>
                {form.sourceFileName && (
                  <p className="text-xs text-slate-500 mt-0.5">Zdroj: {form.sourceFileName}</p>
                )}
              </div>
              <button
                type="button"
                onClick={() => {
                  setForm(null);
                  setPendingAttachmentFile(null);
                }}
                className="p-1 text-slate-400 hover:text-slate-700"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Attached original document bar */}
            {!editingQueueId && (() => {
              const savedAtt = form.id ? attachmentsMap.get(form.id) : undefined;
              return (
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-xs">
                  <input
                    ref={modalAttachInputRef}
                    type="file"
                    accept="image/*,.pdf,.isdoc,.xml"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = '';
                      if (f) {
                        setPendingAttachmentFile(f);
                        setForm((prev) => (prev ? { ...prev, sourceFileName: f.name } : prev));
                      }
                    }}
                  />
                  {pendingAttachmentFile ? (
                    <>
                      <div className="flex items-center gap-2 min-w-0 text-slate-700">
                        <Paperclip className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                        <span className="font-medium truncate">{pendingAttachmentFile.name}</span>
                        <span className="text-slate-400 shrink-0 tabular-nums">
                          ({formatFileSize(pendingAttachmentFile.size)} · uloží se k dokladu)
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => modalAttachInputRef.current?.click()}
                        className="text-slate-600 hover:text-slate-900 font-medium"
                      >
                        Změnit soubor
                      </button>
                    </>
                  ) : savedAtt ? (
                    <>
                      <div className="flex items-center gap-2 min-w-0 text-slate-700">
                        <Paperclip className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                        <span className="font-medium truncate">{savedAtt.fileName}</span>
                        <span className="text-slate-400 shrink-0 tabular-nums">
                          ({formatFileSize(savedAtt.fileSize)})
                        </span>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => setPreviewAttachment(savedAtt)}
                          className="inline-flex items-center gap-1 px-2 py-1 text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-md font-medium"
                        >
                          <Eye className="w-3.5 h-3.5" />
                          Náhled
                        </button>
                        <button
                          type="button"
                          onClick={() => downloadExpenseAttachment(savedAtt)}
                          className="inline-flex items-center gap-1 px-2 py-1 text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-md font-medium"
                        >
                          <Download className="w-3.5 h-3.5" />
                          Stáhnout
                        </button>
                        <button
                          type="button"
                          onClick={() => modalAttachInputRef.current?.click()}
                          className="text-slate-600 hover:text-slate-900 font-medium"
                        >
                          Nahradit
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <span className="text-slate-500">
                        K tomuto dokladu zatím není připojen originální soubor ke stažení.
                      </span>
                      <button
                        type="button"
                        onClick={() => modalAttachInputRef.current?.click()}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-md font-medium"
                      >
                        <Paperclip className="w-3.5 h-3.5" />
                        Připojit PDF / fotku
                      </button>
                    </>
                  )}
                </div>
              );
            })()}

            {/* ARES + ADIS/VIES Lookup Bar */}
            <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 grid grid-cols-1 sm:grid-cols-12 gap-2 items-end">
              <div className="sm:col-span-4">
                <label className="block text-xs font-medium text-slate-700 mb-1">IČO dodavatele</label>
                <input
                  type="text"
                  value={form.supplierIco}
                  onChange={(e) => setForm({ ...form, supplierIco: e.target.value })}
                  placeholder="27082440"
                  className="w-full px-3 py-1.5 text-sm font-mono bg-white border border-slate-200 rounded-lg"
                />
              </div>
              <div className="sm:col-span-4">
                <label className="block text-xs font-medium text-slate-700 mb-1">DIČ dodavatele</label>
                <input
                  type="text"
                  value={form.supplierDic}
                  onChange={(e) => setForm({ ...form, supplierDic: e.target.value.toUpperCase() })}
                  placeholder="CZ27082440"
                  className="w-full px-3 py-1.5 text-sm font-mono bg-white border border-slate-200 rounded-lg"
                />
              </div>
              <div className="sm:col-span-4 flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleAresLookup}
                  disabled={aresBusy}
                  className="flex-1 inline-flex items-center justify-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 hover:bg-slate-100 rounded-lg whitespace-nowrap"
                >
                  {aresBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Building2 className="w-3.5 h-3.5" />}
                  ARES
                </button>
                <button
                  type="button"
                  onClick={handleVatCheck}
                  disabled={vatBusy}
                  className="flex-1 inline-flex items-center justify-center gap-1 px-2.5 py-1.5 text-xs font-medium text-emerald-900 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 rounded-lg whitespace-nowrap"
                >
                  {vatBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ShieldCheck className="w-3.5 h-3.5" />}
                  DPH / VIES
                </button>
              </div>
            </div>

            <VatCheckPanel
              result={vatResult}
              onSelectPublishedAccount={(acc) => setForm({ ...form, supplierBankAccount: acc })}
            />

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-slate-700 mb-1">Název dodavatele *</label>
                <input
                  type="text"
                  required
                  value={form.supplierName}
                  onChange={(e) => setForm({ ...form, supplierName: e.target.value })}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Typ dokladu</label>
                <select
                  value={form.documentType}
                  onChange={(e) =>
                    setForm({ ...form, documentType: e.target.value as ExpenseDocumentType })
                  }
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                >
                  {EXPENSE_DOC_TYPES.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Kategorie nákladu</label>
                <select
                  value={form.category}
                  onChange={(e) => setForm({ ...form, category: e.target.value as ExpenseCategory })}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                >
                  {EXPENSE_CATEGORIES.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Číslo dokladu</label>
                <input
                  type="text"
                  value={form.documentNumber}
                  onChange={(e) => setForm({ ...form, documentNumber: e.target.value })}
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Variabilní symbol</label>
                <input
                  type="text"
                  value={form.variableSymbol}
                  onChange={(e) => setForm({ ...form, variableSymbol: e.target.value })}
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Bankovní účet dodavatele</label>
                <input
                  type="text"
                  value={form.supplierBankAccount}
                  onChange={(e) => setForm({ ...form, supplierBankAccount: e.target.value })}
                  placeholder="123456789/2010"
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Způsob úhrady</label>
                <select
                  value={form.paymentMethod}
                  onChange={(e) =>
                    setForm({ ...form, paymentMethod: e.target.value as PaymentMethod })
                  }
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                >
                  <option value="BANK_TRANSFER">Bankovní převod</option>
                  <option value="CARD">Platební karta</option>
                  <option value="CASH">Hotově (pokladna)</option>
                </select>
              </div>

              <div className="sm:col-span-2 grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Vystaveno</label>
                  <input
                    type="date"
                    value={form.issueDate}
                    onChange={(e) => setForm({ ...form, issueDate: e.target.value })}
                    className="w-full px-2.5 py-2 text-xs border border-slate-200 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">DUZP</label>
                  <input
                    type="date"
                    value={form.taxDate}
                    onChange={(e) => setForm({ ...form, taxDate: e.target.value })}
                    className="w-full px-2.5 py-2 text-xs border border-slate-200 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Splatnost</label>
                  <input
                    type="date"
                    value={form.dueDate}
                    onChange={(e) => setForm({ ...form, dueDate: e.target.value })}
                    className="w-full px-2.5 py-2 text-xs border border-slate-200 rounded-lg"
                  />
                </div>
              </div>

              {/* Financial amounts */}
              <div className="sm:col-span-2 grid grid-cols-2 sm:grid-cols-4 gap-3 bg-slate-50 p-3 rounded-lg border border-slate-200">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Základ bez DPH</label>
                  <input
                    type="number"
                    step="0.01"
                    value={form.amountWithoutVat}
                    onChange={(e) =>
                      setForm(recalcFromNet(form, Number(e.target.value || 0), form.vatRate))
                    }
                    className="w-full px-2.5 py-1.5 text-sm font-mono bg-white border border-slate-200 rounded-lg tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Sazba DPH</label>
                  <select
                    value={form.vatRate}
                    onChange={(e) =>
                      setForm(recalcFromNet(form, form.amountWithoutVat, Number(e.target.value)))
                    }
                    className="w-full px-2.5 py-1.5 text-sm bg-white border border-slate-200 rounded-lg"
                  >
                    <option value={21}>21 %</option>
                    <option value={12}>12 %</option>
                    <option value={0}>0 % / Bez DPH</option>
                    {form.vatRate !== 21 && form.vatRate !== 12 && form.vatRate !== 0 && (
                      <option value={form.vatRate}>{form.vatRate} % (zahraniční)</option>
                    )}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">DPH</label>
                  <input
                    type="number"
                    step="0.01"
                    value={form.vatAmount}
                    onChange={(e) => {
                      const vat = round2(Number(e.target.value || 0));
                      setForm({
                        ...form,
                        vatAmount: vat,
                        totalWithVat: round2(form.amountWithoutVat + vat),
                        vat21: form.vatRate === 21 ? vat : form.vat21,
                        vat12: form.vatRate === 12 ? vat : form.vat12,
                      });
                    }}
                    className="w-full px-2.5 py-1.5 text-sm font-mono bg-white border border-slate-200 rounded-lg tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Celkem s DPH</label>
                  <input
                    type="number"
                    step="0.01"
                    value={form.totalWithVat}
                    onChange={(e) =>
                      setForm(recalcFromTotal(form, Number(e.target.value || 0), form.vatRate))
                    }
                    className="w-full px-2.5 py-1.5 text-sm font-mono font-semibold bg-white border border-slate-300 rounded-lg tabular-nums"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Měna & Kurz</label>
                <div className="flex gap-2">
                  <select
                    value={form.currency}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        currency: e.target.value,
                        exchangeRate: e.target.value === 'CZK' ? 1 : form.exchangeRate || 25.2,
                      })
                    }
                    className="w-24 px-2.5 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                  >
                    <option value="CZK">CZK</option>
                    <option value="EUR">EUR</option>
                    <option value="GBP">GBP</option>
                    <option value="USD">USD</option>
                    <option value="PLN">PLN</option>
                    <option value="CHF">CHF</option>
                  </select>
                  {form.currency !== 'CZK' && (
                    <input
                      type="number"
                      step="0.001"
                      value={form.exchangeRate}
                      onChange={(e) => setForm({ ...form, exchangeRate: Number(e.target.value || 1) })}
                      className="flex-1 px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                      placeholder="Kurz ČNB"
                    />
                  )}
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Stav úhrady</label>
                <div className="flex gap-2">
                  <select
                    value={form.status}
                    onChange={(e) => {
                      const st = e.target.value as ExpenseStatus;
                      setForm({
                        ...form,
                        status: st,
                        paidDate: st === 'PAID' ? form.paidDate || toIsoDate() : '',
                      });
                    }}
                    className="flex-1 px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                  >
                    <option value="UNPAID">Neuhrazeno</option>
                    <option value="PAID">Uhrazeno</option>
                    <option value="CANCELLED">Stornováno</option>
                  </select>
                  {form.status === 'PAID' && (
                    <input
                      type="date"
                      value={form.paidDate}
                      onChange={(e) => setForm({ ...form, paidDate: e.target.value })}
                      className="w-36 px-2.5 py-2 text-xs border border-slate-200 rounded-lg"
                    />
                  )}
                </div>
              </div>

              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-slate-700 mb-1">Popis plnění</label>
                <input
                  type="text"
                  value={form.description}
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                  placeholder="Např. Nájem skladu 12/2026, Meta Ads kampaň, účetní služby…"
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>

              <div className="sm:col-span-2 flex items-center gap-5 pt-1">
                <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.deductibleVat}
                    onChange={(e) => setForm({ ...form, deductibleVat: e.target.checked })}
                    className="rounded border-slate-300"
                  />
                  Uplatnit odpočet DPH na vstupu (DPHDP3 / Kontrolní hlášení)
                </label>
              </div>
            </div>

            <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setForm(null);
                  setPendingAttachmentFile(null);
                }}
                className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-900"
              >
                Zrušit
              </button>
              <button
                type="submit"
                disabled={saving}
                style={{ backgroundColor: palette.primary }}
                className="px-4 py-2 text-sm font-medium text-white rounded-lg disabled:opacity-60"
              >
                {saving ? 'Ukládám…' : 'Uložit náklad'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Modal: Preview & Download Attached Document */}
      <ExpenseAttachmentModal
        attachment={previewAttachment}
        onClose={() => setPreviewAttachment(null)}
        readOnly={isReadOnlyAccountant}
        onReplaceFile={(file) => {
          if (!previewAttachment) return;
          const target = companyExpenses.find((e) => e.id === previewAttachment.expenseId);
          if (target) {
            void handleAttachFileToExpense(target, file);
          }
        }}
        onDelete={() => {
          if (!previewAttachment) return;
          const expenseId = previewAttachment.expenseId;
          void (async () => {
            await deleteExpenseAttachment(expenseId);
            setPreviewAttachment(null);
            setAttachmentTick((t) => t + 1);
            notify('Příloha byla odebrána.', 'info');
          })();
        }}
      />

      {/* Modal: Bulk Edit Expenses */}
      {bulkEditOpen && (
        <ExpenseBulkEditModal
          selectedCount={selectedExpenses.length}
          accentColor={palette.primary}
          busy={bulkBusy}
          onClose={() => setBulkEditOpen(false)}
          onApply={handleBulkApplyEdit}
        />
      )}

      {/* Modal: Bulk Delete Expenses */}
      {bulkDeleteOpen && (
        <ExpenseBulkDeleteModal
          selectedExpenses={selectedExpenses}
          busy={bulkBusy}
          onClose={() => setBulkDeleteOpen(false)}
          onConfirm={handleBulkConfirmDelete}
        />
      )}

      {/* Modal: Confirm single expense deletion */}
      {deleteTarget && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
          onClick={() => !deletingExpense && setDeleteTarget(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md bg-white border border-slate-200 rounded-xl p-6 space-y-4"
          >
            <div className="flex items-center gap-2 text-red-700">
              <Trash2 className="w-4 h-4 shrink-0" />
              <h3 className="text-base font-semibold">Smazat nákladový doklad?</h3>
            </div>
            <p className="text-sm text-slate-600">
              Doklad <strong>{deleteTarget.supplierName}</strong>
              {deleteTarget.documentNumber ? ` (${deleteTarget.documentNumber})` : ''} za{' '}
              <strong className="tabular-nums">
                {formatCzk(deleteTarget.totalWithVat, deleteTarget.currency)}
              </strong>{' '}
              včetně případné přílohy bude trvale odstraněn. Tuto akci nelze vrátit zpět.
            </p>
            <div className="pt-2 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={deletingExpense}
                onClick={() => setDeleteTarget(null)}
                className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-900"
              >
                Zrušit
              </button>
              <button
                type="button"
                disabled={deletingExpense}
                onClick={handleConfirmDelete}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-red-600 hover:bg-red-700 rounded-lg disabled:opacity-60"
              >
                {deletingExpense && <Loader2 className="w-4 h-4 animate-spin" />}
                Trvale smazat
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Bulk Attach Original Files to Existing Expenses */}
      {bulkAttachFiles && bulkAttachFiles.length > 0 && (
        <ExpenseBulkAttachModal
          files={bulkAttachFiles}
          expenses={companyExpenses}
          existingAttachmentIds={new Set(attachmentsMap.keys())}
          accentColor={palette.primary}
          busy={bulkBusy}
          onClose={() => setBulkAttachFiles(null)}
          onCommit={handleBulkAttachCommit}
        />
      )}
    </div>
  );
}
