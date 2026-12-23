import type { ExtractedLineItem } from '../types';
import {
  deleteStockInDocumentRemote,
  downloadStockInDocumentBlob,
  translateStorageError,
  uploadStockInDocument,
} from './attachmentStorage';

export interface ArchivedStockInItem {
  sku: string;
  name: string;
  ean: string;
  category: string;
  quantity: number;
  unit: string;
  purchasePrice: number;
  salePrice: number;
  vatRate: number;
}

export interface ArchivedStockInDocument {
  id: string;
  workspaceId: string;
  documentNumber: string;
  supplierName: string;
  supplierIco: string;
  warehouseId: string;
  companyId: string;
  currency: string;
  exchangeRate: number;
  fileName: string;
  mimeType: string;
  fileSize: number;
  /** Full original PDF / Image / XML / CSV binary file stored locally in IndexedDB */
  fileBlob?: Blob | null;
  rawText?: string;
  items: ArchivedStockInItem[];
  createdAtMs: number;
  /** Stav sdílení v Cloud Storage (nepřítomné = lokální záznam před migrací). */
  storageState?: 'cloud' | 'local';
  storagePath?: string;
  storageError?: string;
}

export interface StockInCloudFallback {
  workspaceId: string;
  fileName: string;
  storagePath?: string;
  documentNumber?: string;
  supplierName?: string;
  supplierIco?: string;
  warehouseId?: string;
  companyId?: string;
  currency?: string;
  exchangeRate?: number;
  mimeType?: string;
  items?: ArchivedStockInItem[];
  createdAtMs?: number;
}

const DB_NAME = 'skladfaktura_stockin_archive';
const DB_VERSION = 1;
const STORE_NAME = 'documents';

function openArchiveDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('Prohlížeč nepodporuje lokální archivaci (IndexedDB).'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex('workspaceId', 'workspaceId', { unique: false });
        store.createIndex('documentNumber', 'documentNumber', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Nepodařilo se otevřít archiv dokladů.'));
  });
}

export async function putArchivedStockInDocumentLocal(
  full: ArchivedStockInDocument
): Promise<ArchivedStockInDocument> {
  const db = await openArchiveDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(full);
    tx.oncomplete = () => {
      db.close();
      resolve(full);
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error || new Error('Uložení dokladu do archivu selhalo.'));
    };
  });
}

async function getArchivedStockInDocumentLocal(id: string): Promise<ArchivedStockInDocument | null> {
  if (!id || typeof indexedDB === 'undefined') return null;
  try {
    const db = await openArchiveDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(id);
      req.onsuccess = () => {
        db.close();
        resolve((req.result as ArchivedStockInDocument | undefined) || null);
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

export async function saveArchivedStockInDocument(
  docRecord: Omit<ArchivedStockInDocument, 'id' | 'createdAtMs'> & {
    id?: string;
    createdAtMs?: number;
  }
): Promise<ArchivedStockInDocument> {
  const base: ArchivedStockInDocument = {
    ...docRecord,
    id: docRecord.id || `doc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    createdAtMs: docRecord.createdAtMs || Date.now(),
    storageState: docRecord.storageState ?? 'local',
    storagePath: docRecord.storagePath,
    storageError: docRecord.storageError,
  };

  // Nejdřív bezpečně uložit do IndexedDB (jako dříve)
  await putArchivedStockInDocumentLocal(base);

  if (!base.fileBlob || base.fileBlob.size <= 0 || !base.workspaceId) {
    return base;
  }

  // Poté se pokusit o sdílený upload do Firebase Cloud Storage (selhání nesmí shodit uložení dokladu)
  try {
    const uploaded = await uploadStockInDocument({
      workspaceId: base.workspaceId,
      docId: base.id,
      fileName: base.fileName || `${base.documentNumber || 'prijemka'}.pdf`,
      blob: base.fileBlob,
      documentNumber: base.documentNumber,
      supplierName: base.supplierName,
      mimeType: base.mimeType,
      createdAtMs: base.createdAtMs,
    });
    const synced: ArchivedStockInDocument = {
      ...base,
      storageState: 'cloud',
      storagePath: uploaded.path,
      storageError: undefined,
    };
    await putArchivedStockInDocumentLocal(synced).catch(() => {});
    return synced;
  } catch (err) {
    const message = translateStorageError(err);
    const localOnly: ArchivedStockInDocument = {
      ...base,
      storageState: 'local',
      storageError: message,
    };
    await putArchivedStockInDocumentLocal(localOnly).catch(() => {});
    return localOnly;
  }
}

export async function getArchivedStockInDocument(
  id: string,
  cloudFallback?: StockInCloudFallback
): Promise<ArchivedStockInDocument | null> {
  const local = await getArchivedStockInDocumentLocal(id);
  if (local) return local;

  if (!id || !cloudFallback?.workspaceId || (!cloudFallback.fileName && !cloudFallback.storagePath)) {
    return null;
  }

  try {
    const remote = await downloadStockInDocumentBlob(
      cloudFallback.storagePath
        ? { path: cloudFallback.storagePath }
        : {
            workspaceId: cloudFallback.workspaceId,
            docId: id,
            fileName: cloudFallback.fileName,
          }
    );
    const createdAtRaw = Number(remote.customMetadata.createdAtMs);
    const cached: ArchivedStockInDocument = {
      id,
      workspaceId: cloudFallback.workspaceId,
      documentNumber: remote.customMetadata.documentNumber || cloudFallback.documentNumber || '',
      supplierName: remote.customMetadata.supplierName || cloudFallback.supplierName || '',
      supplierIco: cloudFallback.supplierIco || '',
      warehouseId: cloudFallback.warehouseId || '',
      companyId: cloudFallback.companyId || '',
      currency: cloudFallback.currency || 'CZK',
      exchangeRate: cloudFallback.exchangeRate ?? 1,
      fileName: cloudFallback.fileName,
      mimeType: remote.contentType || cloudFallback.mimeType || 'application/octet-stream',
      fileSize: remote.size,
      fileBlob: remote.blob,
      items: cloudFallback.items || [],
      createdAtMs: Number.isFinite(createdAtRaw) && createdAtRaw > 0
        ? createdAtRaw
        : cloudFallback.createdAtMs || Date.now(),
      storageState: 'cloud',
      storagePath: remote.path,
      storageError: undefined,
    };
    await putArchivedStockInDocumentLocal(cached).catch(() => {});
    return cached;
  } catch {
    return null;
  }
}

export async function listArchivedStockInDocuments(
  workspaceId: string
): Promise<ArchivedStockInDocument[]> {
  if (!workspaceId || typeof indexedDB === 'undefined') return [];
  try {
    const db = await openArchiveDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const idx = tx.objectStore(STORE_NAME).index('workspaceId');
      const req = idx.getAll(workspaceId);
      req.onsuccess = () => {
        db.close();
        const rows = (req.result || []) as ArchivedStockInDocument[];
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

export async function deleteArchivedStockInDocument(id: string): Promise<void> {
  const existing = await getArchivedStockInDocumentLocal(id);

  const db = await openArchiveDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error || new Error('Smazání dokladu z archivu selhalo.'));
    };
  });

  if (existing && (existing.storageState === 'cloud' || existing.storagePath)) {
    try {
      await deleteStockInDocumentRemote(
        existing.storagePath
          ? { path: existing.storagePath }
          : {
              workspaceId: existing.workspaceId,
              docId: existing.id,
              fileName: existing.fileName || `${existing.documentNumber || 'prijemka'}.pdf`,
            }
      );
    } catch {
      // Best-effort remote cleanup – lokální smazání už proběhlo
    }
  }
}

export function mapLinesToArchivedItems(
  items: ExtractedLineItem[],
  defaultCategory = ''
): ArchivedStockInItem[] {
  return items
    .filter((i) => i.selected && i.name.trim() && i.quantity > 0)
    .map((i) => ({
      sku: i.sku.trim(),
      name: i.name.trim(),
      ean: i.ean.trim(),
      category: (i.category || defaultCategory || '').trim(),
      quantity: i.quantity,
      unit: i.unit || 'ks',
      purchasePrice: i.purchasePrice || 0,
      salePrice: i.suggestedSalePrice || 0,
      vatRate: i.vatRate ?? 21,
    }));
}
