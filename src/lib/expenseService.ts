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
