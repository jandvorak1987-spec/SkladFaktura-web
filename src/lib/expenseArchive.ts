import {
  buildExpenseAttachmentPath,
  buildStockInDocumentPath,
  deleteExpenseAttachmentRemote,
  downloadExpenseAttachmentBlob,
  expenseAttachmentExists,
  listCloudAttachments,
  remoteAttachmentSize,
  stockInDocumentExists,
  translateStorageError,
  uploadExpenseAttachment,
  uploadStockInDocument,
} from './attachmentStorage';
import {
  listArchivedStockInDocuments,
  putArchivedStockInDocumentLocal,
} from './stockInArchive';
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
  /** Stav sdílení v Cloud Storage (nepřítomné = lokální záznam před migrací). */
  storageState?: 'cloud' | 'local';
  storagePath?: string;
  storageError?: string;
}

export interface ExpenseCloudFallback {
  workspaceId: string;
  fileName: string;
  storagePath?: string;
  companyId?: string;
  documentNumber?: string;
  supplierName?: string;
  mimeType?: string;
  createdAtMs?: number;
}

export interface AttachmentMigrationProgress {
  current: number;
  total: number;
  uploaded: number;
  skipped: number;
  failed: number;
  currentFileName?: string;
  currentKind?: 'expense' | 'stockin';
}

export interface AttachmentMigrationResult {
  total: number;
  uploaded: number;
  skipped: number;
  failed: number;
  syncedExpenseIds: string[];
  syncedStockInIds: string[];
  errors: Array<{
    id: string;
    fileName: string;
    kind: 'expense' | 'stockin';
    message: string;
  }>;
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

async function putExpenseAttachmentLocal(
  full: ArchivedExpenseAttachment
): Promise<ArchivedExpenseAttachment> {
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

async function getExpenseAttachmentLocal(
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

export async function saveExpenseAttachment(
  record: Omit<ArchivedExpenseAttachment, 'createdAtMs'> & { createdAtMs?: number }
): Promise<ArchivedExpenseAttachment> {
  const base: ArchivedExpenseAttachment = {
    ...record,
    createdAtMs: record.createdAtMs || Date.now(),
    storageState: record.storageState ?? 'local',
    storagePath: record.storagePath,
    storageError: record.storageError,
  };

  // Nejdřív bezpečně uložit do IndexedDB (jako dnes)
  await putExpenseAttachmentLocal(base);

  if (!base.fileBlob || base.fileBlob.size <= 0 || !base.workspaceId) {
    return base;
  }

  // Poté pokus o upload do Cloud Storage; selhání nesmí shodit uložení dokladu
  try {
    const uploaded = await uploadExpenseAttachment({
      workspaceId: base.workspaceId,
      expenseId: base.expenseId,
      fileName: base.fileName || `${base.documentNumber || 'doklad'}.pdf`,
      blob: base.fileBlob,
      documentNumber: base.documentNumber,
      supplierName: base.supplierName,
      mimeType: base.mimeType,
      createdAtMs: base.createdAtMs,
    });
    const synced: ArchivedExpenseAttachment = {
      ...base,
      storageState: 'cloud',
      storagePath: uploaded.path,
      storageError: undefined,
    };
    await putExpenseAttachmentLocal(synced).catch(() => {});
    return synced;
  } catch (err) {
    const message = translateStorageError(err);
    const localOnly: ArchivedExpenseAttachment = {
      ...base,
      storageState: 'local',
      storageError: message,
    };
    await putExpenseAttachmentLocal(localOnly).catch(() => {});
    return localOnly;
  }
}

export async function getExpenseAttachment(
  expenseId: string,
  cloudFallback?: ExpenseCloudFallback
): Promise<ArchivedExpenseAttachment | null> {
  const local = await getExpenseAttachmentLocal(expenseId);
  if (local) return local;

  if (
    !expenseId ||
    !cloudFallback?.workspaceId ||
    (!cloudFallback.fileName && !cloudFallback.storagePath)
  ) {
    return null;
  }

  try {
    const remote = await downloadExpenseAttachmentBlob(
      cloudFallback.storagePath
        ? { path: cloudFallback.storagePath }
        : {
            workspaceId: cloudFallback.workspaceId,
            expenseId,
            fileName: cloudFallback.fileName,
          }
    );
    const createdAtRaw = Number(remote.customMetadata.createdAtMs);
    const cached: ArchivedExpenseAttachment = {
      expenseId,
      workspaceId: cloudFallback.workspaceId,
      companyId: cloudFallback.companyId || '',
      documentNumber: remote.customMetadata.documentNumber || cloudFallback.documentNumber || '',
      supplierName: remote.customMetadata.supplierName || cloudFallback.supplierName || '',
      fileName: cloudFallback.fileName,
      mimeType: remote.contentType || cloudFallback.mimeType || 'application/octet-stream',
      fileSize: remote.size,
      fileBlob: remote.blob,
      createdAtMs:
        Number.isFinite(createdAtRaw) && createdAtRaw > 0
          ? createdAtRaw
          : cloudFallback.createdAtMs || Date.now(),
      storageState: 'cloud',
      storagePath: remote.path,
      storageError: undefined,
    };
    await putExpenseAttachmentLocal(cached).catch(() => {});
    return cached;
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
  const existing = await getExpenseAttachmentLocal(expenseId);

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

  if (existing && (existing.storageState === 'cloud' || existing.storagePath)) {
    try {
      await deleteExpenseAttachmentRemote(
        existing.storagePath
          ? { path: existing.storagePath }
          : {
              workspaceId: existing.workspaceId,
              expenseId: existing.expenseId,
              fileName: existing.fileName || `${existing.documentNumber || 'doklad'}.pdf`,
            }
      );
    } catch {
      // Best-effort remote cleanup – lokální smazání už proběhlo
    }
  }
}

/**
 * Projde obě lokální IndexedDB databáze (přílohy nákladů i archiv příjmových dokladů)
 * pro daný workspace a nahraje chybějící soubory do Firebase Cloud Storage.
 */
export async function migrateLocalAttachmentsToCloud(
  workspaceId: string,
  onProgress?: (progress: AttachmentMigrationProgress) => void
): Promise<AttachmentMigrationResult> {
  const result: AttachmentMigrationResult = {
    total: 0,
    uploaded: 0,
    skipped: 0,
    failed: 0,
    syncedExpenseIds: [],
    syncedStockInIds: [],
    errors: [],
  };

  if (!workspaceId) {
    return result;
  }

  const [expenseRows, stockInRows] = await Promise.all([
    listExpenseAttachments(workspaceId),
    listArchivedStockInDocuments(workspaceId),
  ]);

  const validExpenses = expenseRows.filter((row) => row.fileBlob && row.fileBlob.size > 0);
  const validStockIns = stockInRows.filter((row) => row.fileBlob && row.fileBlob.size > 0);
  const total = validExpenses.length + validStockIns.length;
  result.total = total;

  let current = 0;
  onProgress?.({ current: 0, total, uploaded: 0, skipped: 0, failed: 0 });

  for (const att of validExpenses) {
    current += 1;
    const fileName = att.fileName || `${att.documentNumber || 'doklad'}.pdf`;
    onProgress?.({
      current,
      total,
      uploaded: result.uploaded,
      skipped: result.skipped,
      failed: result.failed,
      currentFileName: fileName,
      currentKind: 'expense',
    });

    if (att.storageState === 'cloud' && att.storagePath) {
      result.skipped += 1;
      result.syncedExpenseIds.push(att.expenseId);
      continue;
    }

    try {
      const targetPath =
        att.storagePath || buildExpenseAttachmentPath(workspaceId, att.expenseId, fileName);
      const remoteSize = await remoteAttachmentSize(targetPath).catch(() => null);
      if (remoteSize !== null && remoteSize === att.fileBlob.size) {
        await putExpenseAttachmentLocal({
          ...att,
          storageState: 'cloud',
          storagePath: targetPath,
          storageError: undefined,
        }).catch(() => {});
        result.skipped += 1;
        result.syncedExpenseIds.push(att.expenseId);
        continue;
      }

      const uploaded = await uploadExpenseAttachment({
        workspaceId,
        expenseId: att.expenseId,
        fileName,
        blob: att.fileBlob,
        documentNumber: att.documentNumber,
        supplierName: att.supplierName,
        mimeType: att.mimeType,
        createdAtMs: att.createdAtMs,
      });
      await putExpenseAttachmentLocal({
        ...att,
        storageState: 'cloud',
        storagePath: uploaded.path,
        storageError: undefined,
      }).catch(() => {});
      result.uploaded += 1;
      result.syncedExpenseIds.push(att.expenseId);
    } catch (err) {
      const message = translateStorageError(err);
      await putExpenseAttachmentLocal({
        ...att,
        storageState: 'local',
        storageError: message,
      }).catch(() => {});
      result.failed += 1;
      result.errors.push({
        id: att.expenseId,
        fileName,
        kind: 'expense',
        message,
      });
    }
  }

  for (const doc of validStockIns) {
    current += 1;
    const fileName = doc.fileName || `${doc.documentNumber || 'prijemka'}.pdf`;
    onProgress?.({
      current,
      total,
      uploaded: result.uploaded,
      skipped: result.skipped,
      failed: result.failed,
      currentFileName: fileName,
      currentKind: 'stockin',
    });

    if (doc.storageState === 'cloud' && doc.storagePath) {
      result.skipped += 1;
      result.syncedStockInIds.push(doc.id);
      continue;
    }

    try {
      const targetPath =
        doc.storagePath || buildStockInDocumentPath(workspaceId, doc.id, fileName);
      const remoteSize = await remoteAttachmentSize(targetPath).catch(() => null);
      if (remoteSize !== null && remoteSize === (doc.fileBlob?.size ?? -1)) {
        await putArchivedStockInDocumentLocal({
          ...doc,
          storageState: 'cloud',
          storagePath: targetPath,
          storageError: undefined,
        }).catch(() => {});
        result.skipped += 1;
        result.syncedStockInIds.push(doc.id);
        continue;
      }

      const uploaded = await uploadStockInDocument({
        workspaceId,
        docId: doc.id,
        fileName,
        blob: doc.fileBlob as Blob,
        documentNumber: doc.documentNumber,
        supplierName: doc.supplierName,
        mimeType: doc.mimeType,
        createdAtMs: doc.createdAtMs,
      });
      await putArchivedStockInDocumentLocal({
        ...doc,
        storageState: 'cloud',
        storagePath: uploaded.path,
        storageError: undefined,
      }).catch(() => {});
      result.uploaded += 1;
      result.syncedStockInIds.push(doc.id);
    } catch (err) {
      const message = translateStorageError(err);
      await putArchivedStockInDocumentLocal({
        ...doc,
        storageState: 'local',
        storageError: message,
      }).catch(() => {});
      result.failed += 1;
      result.errors.push({
        id: doc.id,
        fileName,
        kind: 'stockin',
        message,
      });
    }
  }

  onProgress?.({
    current: total,
    total,
    uploaded: result.uploaded,
    skipped: result.skipped,
    failed: result.failed,
  });

  return result;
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

/**
 * Přílohy nákladů z tohoto prohlížeče doplněné o cloudové přílohy workspace,
 * které v tomto zařízení nejsou (nahrál je jiný prohlížeč/kolega). Cloudové
 * záznamy mají prázdný fileBlob a stáhnou se až při otevření přes
 * getExpenseAttachment s cloudFallback. Když cloud není dostupný, vrátí
 * jen lokální záznamy.
 */
export async function listExpenseAttachmentsWithCloud(
  workspaceId: string
): Promise<ArchivedExpenseAttachment[]> {
  const local = await listExpenseAttachments(workspaceId);
  const byId = new Map(local.map((row) => [row.expenseId, row]));
  try {
    const cloud = await listCloudAttachments(workspaceId, 'expense');
    for (const item of cloud) {
      if (byId.has(item.key)) continue;
      byId.set(item.key, {
        expenseId: item.key,
        workspaceId,
        companyId: '',
        documentNumber: item.customMetadata.documentNumber || '',
        supplierName: item.customMetadata.supplierName || '',
        fileName: item.fileName,
        mimeType: item.contentType,
        fileSize: item.size,
        fileBlob: new Blob([], { type: item.contentType }),
        createdAtMs: Number(item.customMetadata.createdAtMs || 0),
        storageState: 'cloud',
        storagePath: item.path,
      });
    }
  } catch {
    // Cloud nedostupný (offline, pravidla) – lokální přílohy fungují dál.
  }
  return [...byId.values()];
}
