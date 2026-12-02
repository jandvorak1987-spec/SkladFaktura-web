import { downloadBlob } from './zipBuilder';

export interface ArchivedExpenseAttachment {
  expenseId: string;
  workspaceId: string;
  companyId: string;
  documentNumber: string;
  supplierName: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  /** Full original PDF / image / ISDOC XML binary file stored locally in IndexedDB */
  fileBlob: Blob;
  createdAtMs: number;
}

const DB_NAME = 'skladfaktura_expense_archive';
const DB_VERSION = 1;
const STORE_NAME = 'attachments';

function openExpenseArchiveDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('Prohlížeč nepodporuje lokální archivaci (IndexedDB).'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'expenseId' });
        store.createIndex('workspaceId', 'workspaceId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () =>
      reject(req.error || new Error('Nepodařilo se otevřít archiv nákladových dokladů.'));
  });
}

export async function saveExpenseAttachment(
  record: Omit<ArchivedExpenseAttachment, 'createdAtMs'> & { createdAtMs?: number }
): Promise<ArchivedExpenseAttachment> {
  const full: ArchivedExpenseAttachment = {
    ...record,
    createdAtMs: record.createdAtMs || Date.now(),
  };

  const db = await openExpenseArchiveDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(full);
    tx.oncomplete = () => {
      db.close();
      resolve(full);
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error || new Error('Uložení přílohy nákladu do archivu selhalo.'));
    };
  });
}

export async function getExpenseAttachment(
  expenseId: string
): Promise<ArchivedExpenseAttachment | null> {
  if (!expenseId || typeof indexedDB === 'undefined') return null;
  try {
    const db = await openExpenseArchiveDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(expenseId);
      req.onsuccess = () => {
        db.close();
        resolve((req.result as ArchivedExpenseAttachment | undefined) || null);
      };
      req.onerror = () => {
        db.close();
        reject(req.error);
      };
    });
  } catch {
    return null;
  }
}

export async function listExpenseAttachments(
  workspaceId: string
): Promise<ArchivedExpenseAttachment[]> {
  if (!workspaceId || typeof indexedDB === 'undefined') return [];
  try {
    const db = await openExpenseArchiveDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const idx = tx.objectStore(STORE_NAME).index('workspaceId');
      const req = idx.getAll(workspaceId);
      req.onsuccess = () => {
        db.close();
        const rows = (req.result || []) as ArchivedExpenseAttachment[];
        rows.sort((a, b) => b.createdAtMs - a.createdAtMs);
        resolve(rows);
      };
      req.onerror = () => {
        db.close();
        reject(req.error);
      };
    });
  } catch {
    return [];
  }
}

export async function deleteExpenseAttachment(expenseId: string): Promise<void> {
  if (!expenseId || typeof indexedDB === 'undefined') return;
  try {
    const db = await openExpenseArchiveDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(expenseId);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error || new Error('Smazání přílohy nákladu selhalo.'));
      };
    });
  } catch {
    // Best-effort cleanup
  }
}

export function downloadExpenseAttachment(att: ArchivedExpenseAttachment): void {
  if (!att?.fileBlob) return;
  const fallbackExt =
    att.mimeType === 'application/pdf'
      ? '.pdf'
      : att.mimeType.startsWith('image/png')
        ? '.png'
        : att.mimeType.startsWith('image/')
          ? '.jpg'
          : '';
  const name =
    att.fileName?.trim() ||
    `${att.documentNumber || att.supplierName || 'doklad'}${fallbackExt || '.pdf'}`;
  downloadBlob(att.fileBlob, name);
}

export function formatFileSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} MB`;
}
