import {
  collection,
  deleteDoc,
  doc,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import type {
  BankTransaction,
  Expense,
  ExpenseCategory,
  ExpenseDocumentType,
  ExpenseStatus,
  PaymentMethod,
  Workspace,
} from '../types';
import { db } from './firebase';
import { round2, toIsoDate } from './format';

export const EXPENSE_CATEGORIES: { id: ExpenseCategory; label: string }[] = [
  { id: 'ZBOZI', label: 'Zboží a materiál' },
  { id: 'NAJEM', label: 'Nájem a prostory' },
  { id: 'ENERGIE', label: 'Energie a voda' },
  { id: 'SLUZBY', label: 'Služby a účetnictví' },
  { id: 'MARKETING', label: 'Reklama a marketing' },
  { id: 'DOPRAVA', label: 'Doprava a logistika' },
  { id: 'PHM', label: 'Pohonné hmoty' },
  { id: 'IT_TELEKOM', label: 'IT, software a telekom' },
  { id: 'POPLATKY', label: 'Bankovní a úřední poplatky' },
  { id: 'MZDY', label: 'Mzdy a odvody' },
  { id: 'OSTATNI', label: 'Ostatní provozní náklady' },
];

export const EXPENSE_DOC_TYPES: { id: ExpenseDocumentType; label: string }[] = [
  { id: 'RECEIVED_INVOICE', label: 'Přijatá faktura' },
  { id: 'RECEIPT', label: 'Účtenka / Paragon' },
  { id: 'PROFORMA', label: 'Zálohová faktura' },
  { id: 'CREDIT_NOTE', label: 'Přijatý dobropis' },
  { id: 'OTHER', label: 'Ostatní náklad' },
];

export function getExpenseCategoryLabel(cat: ExpenseCategory): string {
  return EXPENSE_CATEGORIES.find((c) => c.id === cat)?.label || 'Ostatní';
}

export function getExpenseDocTypeLabel(dt: ExpenseDocumentType): string {
  return EXPENSE_DOC_TYPES.find((d) => d.id === dt)?.label || 'Náklad';
}

export function isExpenseOverdue(exp: Expense): boolean {
  if (exp.status !== 'UNPAID' || !exp.dueDate) return false;
  return exp.dueDate < toIsoDate();
}

function localKey(workspaceId: string): string {
  return `skladfaktura_expenses_v1_${workspaceId}`;
}

export function loadLocalExpenses(workspaceId: string): Expense[] {
  if (!workspaceId || typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(localKey(workspaceId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as Expense[]) : [];
  } catch {
    return [];
  }
}

export function saveLocalExpenses(workspaceId: string, list: Expense[]): void {
  if (!workspaceId || typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(localKey(workspaceId), JSON.stringify(list));
  } catch {
    // Ignore storage quota errors
  }
}

function isPermissionDenied(err: unknown): boolean {
  const msg = String((err as { code?: string; message?: string })?.code || err || '').toLowerCase();
  return msg.includes('permission-denied') || msg.includes('missing or insufficient permissions');
}

export interface SaveExpenseInput {
  id?: string;
  companyId: string;
  documentType: ExpenseDocumentType;
  category: ExpenseCategory;
  documentNumber: string;
  variableSymbol: string;
  supplierName: string;
  supplierIco: string;
  supplierDic: string;
  supplierBankAccount: string;
  issueDate: string;
  taxDate: string;
  dueDate: string;
  paymentMethod: PaymentMethod;
  status: ExpenseStatus;
  currency: string;
  exchangeRate: number;
  amountWithoutVat: number;
  vatRate: number;
  vatAmount: number;
  totalWithVat: number;
  base21?: number;
  vat21?: number;
  base12?: number;
  vat12?: number;
  base0?: number;
  reverseCharge?: boolean;
  deductibleVat: boolean;
  paidDate: string;
  matchedTransactionId?: string;
  description: string;
  note: string;
  sourceFileName?: string;
}

/**
 * Saves an expense to Firestore `/workspaces/{wsId}/expenses/{id}`, falling back gracefully
 * to workspace-scoped local persistence if Firestore rules on the shared Android DB do not yet
 * permit the `expenses` subcollection.
 */
export async function saveExpenseRecord(
  workspace: Workspace,
  input: SaveExpenseInput,
  preferLocalFallback = false
): Promise<{ expense: Expense; savedToCloud: boolean }> {
  const root = doc(db, 'workspaces', workspace.id);
  const expId = input.id || `exp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  const payload: Omit<Expense, 'id' | 'createdAt' | 'updatedAt'> = {
    workspaceId: workspace.id,
    memberEmails: workspace.memberEmails,
    companyId: input.companyId,
    documentType: input.documentType,
    category: input.category,
    documentNumber: (input.documentNumber || '').trim().slice(0, 60),
    variableSymbol: (input.variableSymbol || '').replace(/\D/g, '').slice(0, 20),
    supplierName: (input.supplierName || 'Neznámý dodavatel').trim().slice(0, 180),
    supplierIco: (input.supplierIco || '').replace(/\D/g, '').slice(0, 20),
    supplierDic: (input.supplierDic || '').trim().toUpperCase().slice(0, 24),
    supplierBankAccount: (input.supplierBankAccount || '').trim().slice(0, 60),
    issueDate: (input.issueDate || toIsoDate()).slice(0, 20),
    taxDate: (input.taxDate || input.issueDate || toIsoDate()).slice(0, 20),
    dueDate: (input.dueDate || input.issueDate || toIsoDate()).slice(0, 20),
    paymentMethod: input.paymentMethod,
    status: input.status,
    currency: (input.currency || 'CZK').toUpperCase().slice(0, 10),
    exchangeRate: input.currency === 'CZK' ? 1 : Number(input.exchangeRate || 1),
    amountWithoutVat: round2(input.amountWithoutVat),
    vatRate: input.vatRate,
    vatAmount: round2(input.vatAmount),
    totalWithVat: round2(input.totalWithVat),
    base21: round2(input.base21 ?? (input.vatRate === 21 ? input.amountWithoutVat : 0)),
    vat21: round2(input.vat21 ?? (input.vatRate === 21 ? input.vatAmount : 0)),
    base12: round2(input.base12 ?? (input.vatRate === 12 ? input.amountWithoutVat : 0)),
    vat12: round2(input.vat12 ?? (input.vatRate === 12 ? input.vatAmount : 0)),
    base0: round2(input.base0 ?? (input.vatRate === 0 ? input.amountWithoutVat : 0)),
    reverseCharge: Boolean(input.reverseCharge),
    deductibleVat: Boolean(input.deductibleVat),
    paidDate: input.status === 'PAID' ? (input.paidDate || toIsoDate()).slice(0, 20) : '',
    matchedTransactionId: (input.matchedTransactionId || '').slice(0, 120),
    description: (input.description || '').trim().slice(0, 240),
    note: (input.note || '').trim().slice(0, 400),
    sourceFileName: (input.sourceFileName || '').slice(0, 160),
  };

  const fullExpense: Expense = { id: expId, ...payload };

  if (!preferLocalFallback) {
    try {
      const ref = doc(collection(root, 'expenses'), expId);
      if (input.id) {
        await updateDoc(ref, { ...payload, updatedAt: serverTimestamp() });
      } else {
        await setDoc(ref, {
          ...payload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      return { expense: fullExpense, savedToCloud: true };
    } catch (err) {
      if (!isPermissionDenied(err)) {
        throw err;
      }
    }
  }

  const current = loadLocalExpenses(workspace.id);
  const next = [fullExpense, ...current.filter((e) => e.id !== expId)].sort((a, b) =>
    (b.issueDate || '').localeCompare(a.issueDate || '')
  );
  saveLocalExpenses(workspace.id, next);
  return { expense: fullExpense, savedToCloud: false };
}

export async function markExpensePaidRecord(
  workspace: Workspace,
  expense: Expense,
  paidDate = toIsoDate(),
  matchedTransactionId = '',
  preferLocalFallback = false
): Promise<{ expense: Expense; savedToCloud: boolean }> {
  return saveExpenseRecord(
    workspace,
    {
      ...expense,
      status: 'PAID',
      paidDate,
      matchedTransactionId: matchedTransactionId || expense.matchedTransactionId || '',
    },
    preferLocalFallback
  );
}

export async function deleteExpenseRecord(
  workspaceId: string,
  expenseId: string,
  preferLocalFallback = false
): Promise<{ savedToCloud: boolean }> {
  if (!preferLocalFallback) {
    try {
      await deleteDoc(doc(db, 'workspaces', workspaceId, 'expenses', expenseId));
      return { savedToCloud: true };
    } catch (err) {
      if (!isPermissionDenied(err)) throw err;
    }
  }

  const current = loadLocalExpenses(workspaceId);
  saveLocalExpenses(
    workspaceId,
    current.filter((e) => e.id !== expenseId)
  );
  return { savedToCloud: false };
}

export interface BulkExpensePatch {
  category?: ExpenseCategory;
  documentType?: ExpenseDocumentType;
  status?: ExpenseStatus;
  paidDate?: string;
  paymentMethod?: PaymentMethod;
  vatRate?: number;
  vatRecalcMode?: 'KEEP_TOTAL' | 'KEEP_NET';
  deductibleVat?: boolean;
  currency?: string;
  exchangeRate?: number;
  note?: string;
  appendNote?: boolean;
}

export function applyBulkExpensePatch(exp: Expense, patch: BulkExpensePatch): Expense {
  const next: Expense = { ...exp };

  if (patch.category !== undefined) next.category = patch.category;
  if (patch.documentType !== undefined) next.documentType = patch.documentType;
  if (patch.paymentMethod !== undefined) next.paymentMethod = patch.paymentMethod;
  if (patch.deductibleVat !== undefined) next.deductibleVat = patch.deductibleVat;

  if (patch.status !== undefined) {
    next.status = patch.status;
    if (patch.status === 'PAID') {
      next.paidDate = (patch.paidDate || exp.paidDate || toIsoDate()).slice(0, 20);
    } else {
      next.paidDate = '';
    }
  } else if (patch.paidDate !== undefined && next.status === 'PAID') {
    next.paidDate = patch.paidDate.slice(0, 20);
  }

  if (patch.currency !== undefined) {
    const cur = patch.currency.toUpperCase().slice(0, 10);
    next.currency = cur;
    next.exchangeRate = cur === 'CZK' ? 1 : Number(patch.exchangeRate || next.exchangeRate || 1);
  } else if (patch.exchangeRate !== undefined && next.currency !== 'CZK') {
    next.exchangeRate = Number(patch.exchangeRate || 1);
  }

  if (patch.vatRate !== undefined) {
    const rate = patch.vatRate;
    const mode = patch.vatRecalcMode || 'KEEP_TOTAL';
    let net: number;
    let vat: number;
    let total: number;
    if (mode === 'KEEP_NET') {
      net = round2(exp.amountWithoutVat);
      vat = rate > 0 ? round2(net * (rate / 100)) : 0;
      total = round2(net + vat);
    } else {
      total = round2(exp.totalWithVat);
      net = rate > 0 ? round2(total / (1 + rate / 100)) : total;
      vat = round2(total - net);
    }
    next.vatRate = rate;
    next.amountWithoutVat = net;
    next.vatAmount = vat;
    next.totalWithVat = total;
    next.base21 = rate === 21 ? net : 0;
    next.vat21 = rate === 21 ? vat : 0;
    next.base12 = rate === 12 ? net : 0;
    next.vat12 = rate === 12 ? vat : 0;
    next.base0 = rate === 0 ? net : 0;
  }

  if (patch.note !== undefined) {
    const trimmed = patch.note.trim();
    if (patch.appendNote && exp.note?.trim()) {
      next.note = `${exp.note.trim()} | ${trimmed}`.slice(0, 400);
    } else {
      next.note = trimmed.slice(0, 400);
    }
  }

  return next;
}

export async function bulkUpdateExpenses(
  workspace: Workspace,
  targetExpenses: Expense[],
  patch: BulkExpensePatch,
  preferLocalFallback = false
): Promise<{ updated: Expense[]; savedToCloud: boolean }> {
  if (targetExpenses.length === 0) return { updated: [], savedToCloud: !preferLocalFallback };
  const updated = targetExpenses.map((exp) => applyBulkExpensePatch(exp, patch));
  const root = doc(db, 'workspaces', workspace.id);

  if (!preferLocalFallback) {
    try {
      for (let i = 0; i < updated.length; i += 400) {
        const batch = writeBatch(db);
        updated.slice(i, i + 400).forEach((exp) => {
          batch.update(doc(root, 'expenses', exp.id), {
            category: exp.category,
            documentType: exp.documentType,
            paymentMethod: exp.paymentMethod,
            status: exp.status,
            paidDate: exp.paidDate || '',
            currency: exp.currency || 'CZK',
            exchangeRate: exp.currency === 'CZK' ? 1 : Number(exp.exchangeRate || 1),
            amountWithoutVat: round2(exp.amountWithoutVat),
            vatRate: exp.vatRate,
            vatAmount: round2(exp.vatAmount),
            totalWithVat: round2(exp.totalWithVat),
            base21: round2(exp.base21 ?? 0),
            vat21: round2(exp.vat21 ?? 0),
            base12: round2(exp.base12 ?? 0),
            vat12: round2(exp.vat12 ?? 0),
            base0: round2(exp.base0 ?? 0),
            deductibleVat: Boolean(exp.deductibleVat),
            note: (exp.note || '').slice(0, 400),
            updatedAt: serverTimestamp(),
          });
        });
        await batch.commit();
      }
      return { updated, savedToCloud: true };
    } catch (err) {
      if (!isPermissionDenied(err)) throw err;
    }
  }

  const updatedMap = new Map(updated.map((e) => [e.id, e]));
  const current = loadLocalExpenses(workspace.id);
  const next = current.map((e) => updatedMap.get(e.id) || e);
  saveLocalExpenses(workspace.id, next);
  return { updated, savedToCloud: false };
}

export async function bulkDeleteExpenses(
  workspaceId: string,
  expenseIds: string[],
  preferLocalFallback = false
): Promise<{ savedToCloud: boolean }> {
  if (expenseIds.length === 0) return { savedToCloud: !preferLocalFallback };
  const root = doc(db, 'workspaces', workspaceId);

  if (!preferLocalFallback) {
    try {
      for (let i = 0; i < expenseIds.length; i += 400) {
        const batch = writeBatch(db);
        expenseIds.slice(i, i + 400).forEach((id) => {
          batch.delete(doc(root, 'expenses', id));
        });
        await batch.commit();
      }
      return { savedToCloud: true };
    } catch (err) {
      if (!isPermissionDenied(err)) throw err;
    }
  }

  const idSet = new Set(expenseIds);
  const current = loadLocalExpenses(workspaceId);
  saveLocalExpenses(
    workspaceId,
    current.filter((e) => !idSet.has(e.id))
  );
  return { savedToCloud: false };
}

/**
 * Pairs an outgoing (negative) bank transaction with an unpaid Expense record.
 */
export async function pairOutgoingTransactionToExpense(params: {
  workspace: Workspace;
  tx: BankTransaction;
  expense: Expense;
  preferLocalFallback?: boolean;
}): Promise<{ expense: Expense; savedToCloud: boolean }> {
  const { workspace, tx, expense, preferLocalFallback = false } = params;
  const root = doc(db, 'workspaces', workspace.id);
  const label = `NÁKLAD ${expense.documentNumber || expense.supplierName}`.slice(0, 40);

  if (!preferLocalFallback) {
    try {
      const batch = writeBatch(db);
      batch.update(doc(root, 'bankTransactions', tx.id), {
        matchedInvoiceId: expense.id,
        matchedInvoiceNumber: label,
        matchStatus: 'MATCHED',
        updatedAt: serverTimestamp(),
      });
      batch.update(doc(root, 'expenses', expense.id), {
        status: 'PAID',
        paidDate: (tx.date || toIsoDate()).slice(0, 20),
        matchedTransactionId: tx.id,
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
      return {
        expense: {
          ...expense,
          status: 'PAID',
          paidDate: (tx.date || toIsoDate()).slice(0, 20),
          matchedTransactionId: tx.id,
        },
        savedToCloud: true,
      };
    } catch (err) {
      if (!isPermissionDenied(err)) throw err;
    }
  }

  // Update bankTransaction in Firestore, and update expense in local storage fallback
  await updateDoc(doc(root, 'bankTransactions', tx.id), {
    matchedInvoiceId: expense.id,
    matchedInvoiceNumber: label,
    matchStatus: 'MATCHED',
    updatedAt: serverTimestamp(),
  });
  return markExpensePaidRecord(workspace, expense, tx.date || toIsoDate(), tx.id, true);
}
