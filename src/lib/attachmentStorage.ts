import type { FirebaseStorage, StorageReference } from 'firebase/storage';

export const MAX_ATTACHMENT_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_FILENAME_LENGTH = 120;
const MAX_SEGMENT_LENGTH = 128;

export type AttachmentStorageKind = 'expense' | 'stockin';

export type AttachmentErrorKind =
  | 'offline'
  | 'permission'
  | 'not-found'
  | 'quota'
  | 'size'
  | 'content-type'
  | 'invalid-input'
  | 'canceled'
  | 'unknown';

export interface AttachmentMetadataInput {
  documentNumber?: string;
  supplierName?: string;
  mimeType?: string;
  createdAtMs?: number;
}

export interface AttachmentCustomMetadata {
  documentNumber: string;
  supplierName: string;
  mimeType: string;
  createdAtMs: string;
}

export interface UploadExpenseAttachmentInput extends AttachmentMetadataInput {
  workspaceId: string;
  expenseId: string;
  fileName: string;
  blob: Blob;
}

export interface UploadStockInDocumentInput extends AttachmentMetadataInput {
  workspaceId: string;
  docId: string;
  fileName: string;
  blob: Blob;
}

export interface ExpenseAttachmentLocation {
  workspaceId: string;
  expenseId: string;
  fileName: string;
}

export interface StockInDocumentLocation {
  workspaceId: string;
  docId: string;
  fileName: string;
}

export interface UploadedAttachmentResult {
  path: string;
  fileName: string;
  mimeType: string;
  size: number;
  customMetadata: AttachmentCustomMetadata;
}

export interface DownloadedAttachmentResult {
  blob: Blob;
  path: string;
  contentType: string;
  size: number;
  customMetadata: Partial<AttachmentCustomMetadata>;
}

export class AttachmentStorageError extends Error {
  readonly kind: AttachmentErrorKind;
  readonly code?: string;

  constructor(message: string, kind: AttachmentErrorKind, code?: string) {
    super(message);
    this.name = 'AttachmentStorageError';
    this.kind = kind;
    this.code = code;
  }
}

const MIME_BY_EXTENSION: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.xml': 'application/xml',
  '.isdoc': 'application/xml',
};

const ALLOWED_IMAGE_MIME_RE = /^image\/(jpeg|jpg|png|webp|gif|bmp|heic|heif|tiff)$/;
const ALLOWED_XML_MIME_RE = /^(application\/([a-z0-9.+-]+\+)?xml|text\/xml)$/;

function stripControlChars(value: string): string {
  // Remove ASCII control characters (0x00–0x1F) and DEL (0x7F)
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += value[i];
    }
  }
  return out;
}

function splitNameAndExtension(fileName: string): { base: string; ext: string } {
  const lastDot = fileName.lastIndexOf('.');
  if (lastDot < 0 || lastDot === fileName.length - 1) {
    return { base: fileName, ext: '' };
  }
  const ext = fileName.slice(lastDot);
  // Treat only reasonable extensions (<= 12 chars) as extensions
  if (ext.length > 13 || !/^\.[a-zA-Z0-9]+$/.test(ext)) {
    return { base: fileName, ext: '' };
  }
  return { base: fileName.slice(0, lastDot), ext };
}

/**
 * Sanitizuje název souboru pro uložení do Firebase Cloud Storage.
 * Odstraní lomítka, řídicí znaky, sekvence `..` a nebezpečné URL znaky,
 * přičemž zachová příponu souboru i při zkrácení.
 */
export function sanitizeAttachmentFileName(rawName: string, fallback = 'priloha'): string {
  const normalizedFallback = stripControlChars(String(fallback || 'priloha')).trim() || 'priloha';

  if (typeof rawName !== 'string') {
    return normalizedFallback;
  }

  let cleaned = stripControlChars(rawName);
  // Take only the basename after any forward/backward slashes
  const slashParts = cleaned.split(/[/\\]+/);
  cleaned = slashParts[slashParts.length - 1] || '';

  // Remove characters that break URLs or filesystems
  cleaned = cleaned.replace(/[:*?"<>|#%]+/g, '_');
  // Collapse whitespace into single underscore
  cleaned = cleaned.replace(/\s+/g, '_');
  // Collapse multiple dots to prevent path traversal segments (`..`)
  cleaned = cleaned.replace(/\.{2,}/g, '.');
  // Collapse repeated underscores
  cleaned = cleaned.replace(/_+/g, '_');
  // Trim trailing dots, underscores, hyphens, spaces (keep leading dot temporarily for ".pdf")
  cleaned = cleaned.replace(/[._\-\s]+$/g, '').replace(/^[_\-\s]+/g, '');

  if (!cleaned || cleaned === '.') {
    return normalizedFallback;
  }

  const { base, ext } = splitNameAndExtension(cleaned);
  let safeBase = base.replace(/^[._\-\s]+|[._\-\s]+$/g, '');
  const safeExt = ext;

  if (!safeBase && safeExt) {
    safeBase = normalizedFallback;
  } else if (!safeBase) {
    return normalizedFallback;
  }

  const maxBaseLen = Math.max(1, MAX_FILENAME_LENGTH - safeExt.length);
  if (safeBase.length > maxBaseLen) {
    safeBase = safeBase.slice(0, maxBaseLen).replace(/[._\-\s]+$/g, '') || normalizedFallback.slice(0, maxBaseLen);
  }

  const result = `${safeBase}${safeExt}`;
  return result || normalizedFallback;
}

/**
 * Sanitizuje segment cesty (workspaceId, expenseId, docId).
 * Vyhodí chybu, pokud je segment prázdný nebo po sanitizaci nezůstane žádný znak.
 */
export function sanitizePathSegment(rawSegment: string, label: string): string {
  if (typeof rawSegment !== 'string') {
    throw new AttachmentStorageError(
      `Neplatný identifikátor (${label}) pro cestu v úložišti.`,
      'invalid-input'
    );
  }

  let cleaned = stripControlChars(rawSegment)
    .replace(/[/\\]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '');

  if (!cleaned) {
    throw new AttachmentStorageError(
      `Chybí nebo je neplatný identifikátor (${label}) pro cestu v úložišti.`,
      'invalid-input'
    );
  }

  if (cleaned.length > MAX_SEGMENT_LENGTH) {
    cleaned = cleaned.slice(0, MAX_SEGMENT_LENGTH).replace(/[._-]+$/g, '');
  }

  if (!cleaned) {
    throw new AttachmentStorageError(
      `Identifikátor (${label}) pro cestu v úložišti je neplatný.`,
      'invalid-input'
    );
  }

  return cleaned;
}

/**
 * Sestaví cestu pro přílohu nákladu:
 * workspaces/{workspaceId}/expense-attachments/{expenseId}/{fileName}
 */
export function buildExpenseAttachmentPath(
  workspaceId: string,
  expenseId: string,
  fileName: string
): string {
  const safeWorkspaceId = sanitizePathSegment(workspaceId, 'workspaceId');
  const safeExpenseId = sanitizePathSegment(expenseId, 'expenseId');
  const safeFileName = sanitizeAttachmentFileName(fileName);
  return `workspaces/${safeWorkspaceId}/expense-attachments/${safeExpenseId}/${safeFileName}`;
}

/**
 * Sestaví cestu pro archivovaný příjmový doklad:
 * workspaces/{workspaceId}/stockin-documents/{docId}/{fileName}
 */
export function buildStockInDocumentPath(
  workspaceId: string,
  docId: string,
  fileName: string
): string {
  const safeWorkspaceId = sanitizePathSegment(workspaceId, 'workspaceId');
  const safeDocId = sanitizePathSegment(docId, 'docId');
  const safeFileName = sanitizeAttachmentFileName(fileName);
  return `workspaces/${safeWorkspaceId}/stockin-documents/${safeDocId}/${safeFileName}`;
}

/**
 * Určí bezpečný MIME typ podle předaného typu nebo přípony souboru.
 */
export function resolveAttachmentMimeType(mimeType?: string, fileName?: string): string {
  const normalized = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (normalized && normalized !== 'application/octet-stream') {
    return normalized;
  }

  const safeName = (fileName || '').toLowerCase();
  const { ext } = splitNameAndExtension(safeName);
  if (ext && MIME_BY_EXTENSION[ext]) {
    return MIME_BY_EXTENSION[ext];
  }

  return normalized || 'application/octet-stream';
}

/**
 * Ověří, zda MIME typ odpovídá pravidlům v storage.rules (PDF, rastrové obrázky, XML/ISDOC).
 */
export function isAllowedAttachmentMimeType(mimeType?: string, fileName?: string): boolean {
  const resolved = resolveAttachmentMimeType(mimeType, fileName);
  if (resolved === 'application/pdf') return true;
  if (ALLOWED_IMAGE_MIME_RE.test(resolved)) return true;
  if (ALLOWED_XML_MIME_RE.test(resolved)) return true;
  return false;
}

/**
 * Zkontroluje velikost a typ souboru před nahráním do Cloud Storage.
 */
export function validateAttachmentFile(
  size: number,
  mimeType?: string,
  fileName?: string
): { ok: true; mimeType: string } | { ok: false; error: AttachmentStorageError } {
  if (!Number.isFinite(size) || size <= 0) {
    return {
      ok: false,
      error: new AttachmentStorageError('Soubor přílohy je prázdný.', 'size'),
    };
  }
  if (size > MAX_ATTACHMENT_SIZE_BYTES) {
    return {
      ok: false,
      error: new AttachmentStorageError(
        'Příloha překračuje maximální povolenou velikost 25 MB.',
        'size'
      ),
    };
  }
  const resolvedMime = resolveAttachmentMimeType(mimeType, fileName);
  if (!isAllowedAttachmentMimeType(resolvedMime, fileName)) {
    return {
      ok: false,
      error: new AttachmentStorageError(
        `Nepodporovaný formát přílohy (${resolvedMime}). Povolené jsou PDF, obrázky a XML/ISDOC.`,
        'content-type'
      ),
    };
  }
  return { ok: true, mimeType: resolvedMime };
}

export function buildAttachmentCustomMetadata(
  input: AttachmentMetadataInput,
  resolvedMimeType: string
): AttachmentCustomMetadata {
  return {
    documentNumber: stripControlChars(String(input.documentNumber || '')).trim().slice(0, 120),
    supplierName: stripControlChars(String(input.supplierName || '')).trim().slice(0, 160),
    mimeType: resolvedMimeType,
    createdAtMs: String(Math.floor(input.createdAtMs || Date.now())),
  };
}

function extractErrorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error || '');
}

/**
 * Klasifikuje chybu z Firebase Storage (offline / permission / not-found / atd.).
 */
export function classifyStorageError(error: unknown): AttachmentErrorKind {
  if (error instanceof AttachmentStorageError) {
    return error.kind;
  }

  const code = (extractErrorCode(error) || '').toLowerCase();
  const message = extractErrorMessage(error).toLowerCase();

  if (code === 'storage/object-not-found' || code === 'storage/bucket-not-found' || code === 'storage/project-not-found') {
    return 'not-found';
  }
  if (code === 'storage/unauthorized' || code === 'storage/unauthenticated') {
    return 'permission';
  }
  if (code === 'storage/quota-exceeded') {
    return 'quota';
  }
  if (code === 'storage/canceled') {
    return 'canceled';
  }
  if (
    code === 'storage/retry-limit-exceeded' ||
    code === 'storage/network-failed' ||
    code === 'unavailable' ||
    message.includes('offline') ||
    message.includes('network') ||
    message.includes('failed to fetch') ||
    message.includes('err_internet_disconnected') ||
    (typeof navigator !== 'undefined' && navigator.onLine === false)
  ) {
    return 'offline';
  }

  if (message.includes('permission') || message.includes('unauthorized') || message.includes('403')) {
    return 'permission';
  }
  if (message.includes('not found') || message.includes('404')) {
    return 'not-found';
  }

  return 'unknown';
}

/**
 * Přeloží chybu Firebase Storage do srozumitelné české hlášky.
 */
export function translateStorageError(error: unknown): string {
  if (error instanceof AttachmentStorageError) {
    return error.message;
  }

  const code = extractErrorCode(error);
  const kind = classifyStorageError(error);

  if (code === 'storage/bucket-not-found' || code === 'storage/project-not-found') {
    return 'Cloudové úložiště příloh není k dispozici (bucket nebyl nalezen).';
  }
  if (code === 'storage/unauthenticated') {
    return 'Pro přístup ke sdíleným přílohám se musíte přihlásit.';
  }

  switch (kind) {
    case 'offline':
      return 'Nepodařilo se spojit s cloudovým úložištěm. Zkontrolujte připojení k internetu (příloha zůstává uložená v tomto prohlížeči).';
    case 'permission':
      return 'Nemáte oprávnění přistupovat ke sdíleným přílohám tohoto pracovního prostoru.';
    case 'not-found':
      return 'Příloha nebyla v cloudovém úložišti nalezena.';
    case 'quota':
      return 'Byla překročena kvóta cloudového úložiště.';
    case 'canceled':
      return 'Přenos přílohy byl zrušen.';
    case 'size':
      return 'Příloha překračuje povolenou velikost (max. 25 MB).';
    case 'content-type':
      return 'Nepodporovaný formát přílohy. Povolené jsou PDF, obrázky a XML/ISDOC.';
    case 'invalid-input':
      return 'Neplatné údaje pro uložení přílohy do cloudu.';
    default:
      return 'Operace s cloudovým úložištěm příloh selhala.';
  }
}

function toAttachmentStorageError(error: unknown): AttachmentStorageError {
  if (error instanceof AttachmentStorageError) return error;
  return new AttachmentStorageError(
    translateStorageError(error),
    classifyStorageError(error),
    extractErrorCode(error)
  );
}

interface StorageClient {
  storage: FirebaseStorage;
  ref: (storage: FirebaseStorage, url?: string) => StorageReference;
  uploadBytes: typeof import('firebase/storage').uploadBytes;
  getBlob: typeof import('firebase/storage').getBlob;
  getMetadata: typeof import('firebase/storage').getMetadata;
  deleteObject: typeof import('firebase/storage').deleteObject;
}

// Lazy import avoids triggering firebase.ts initialization side effects during pure unit tests in Node.
async function loadStorageClient(): Promise<StorageClient> {
  const [{ storage }, sdk] = await Promise.all([
    import('./firebase'),
    import('firebase/storage'),
  ]);
  return {
    storage,
    ref: sdk.ref,
    uploadBytes: sdk.uploadBytes,
    getBlob: sdk.getBlob,
    getMetadata: sdk.getMetadata,
    deleteObject: sdk.deleteObject,
  };
}

async function uploadToPath(
  path: string,
  safeFileName: string,
  blob: Blob,
  metadataInput: AttachmentMetadataInput
): Promise<UploadedAttachmentResult> {
  const validation = validateAttachmentFile(blob.size, metadataInput.mimeType || blob.type, safeFileName);
  if (validation.ok === false) {
    throw validation.error;
  }

  const customMetadata = buildAttachmentCustomMetadata(metadataInput, validation.mimeType);

  try {
    const client = await loadStorageClient();
    const storageRef = client.ref(client.storage, path);
    await client.uploadBytes(storageRef, blob, {
      contentType: validation.mimeType,
      customMetadata: { ...customMetadata },
    });
    return {
      path,
      fileName: safeFileName,
      mimeType: validation.mimeType,
      size: blob.size,
      customMetadata,
    };
  } catch (error) {
    throw toAttachmentStorageError(error);
  }
}

async function downloadFromPath(path: string): Promise<DownloadedAttachmentResult> {
  try {
    const client = await loadStorageClient();
    const storageRef = client.ref(client.storage, path);
    const [blob, meta] = await Promise.all([
      client.getBlob(storageRef),
      client.getMetadata(storageRef).catch(() => null),
    ]);
    const custom = meta?.customMetadata || {};
    return {
      blob,
      path,
      contentType: meta?.contentType || custom.mimeType || blob.type || 'application/octet-stream',
      size: meta?.size ?? blob.size,
      customMetadata: {
        documentNumber: custom.documentNumber,
        supplierName: custom.supplierName,
        mimeType: custom.mimeType,
        createdAtMs: custom.createdAtMs,
      },
    };
  } catch (error) {
    throw toAttachmentStorageError(error);
  }
}

async function deleteAtPath(path: string): Promise<boolean> {
  try {
    const client = await loadStorageClient();
    const storageRef = client.ref(client.storage, path);
    await client.deleteObject(storageRef);
    return true;
  } catch (error) {
    if (classifyStorageError(error) === 'not-found') {
      return false;
    }
    throw toAttachmentStorageError(error);
  }
}

async function existsAtPath(path: string): Promise<boolean> {
  try {
    const client = await loadStorageClient();
    const storageRef = client.ref(client.storage, path);
    await client.getMetadata(storageRef);
    return true;
  } catch (error) {
    if (classifyStorageError(error) === 'not-found') {
      return false;
    }
    throw toAttachmentStorageError(error);
  }
}

// =========================================================================
// Expense Attachments API
// =========================================================================

export async function uploadExpenseAttachment(
  input: UploadExpenseAttachmentInput
): Promise<UploadedAttachmentResult> {
  const safeFileName = sanitizeAttachmentFileName(input.fileName);
  const path = buildExpenseAttachmentPath(input.workspaceId, input.expenseId, safeFileName);
  return uploadToPath(path, safeFileName, input.blob, input);
}

export async function downloadExpenseAttachmentBlob(
  location: ExpenseAttachmentLocation | { path: string }
): Promise<DownloadedAttachmentResult> {
  const path =
    'path' in location
      ? location.path
      : buildExpenseAttachmentPath(location.workspaceId, location.expenseId, location.fileName);
  return downloadFromPath(path);
}

export async function deleteExpenseAttachmentRemote(
  location: ExpenseAttachmentLocation | { path: string }
): Promise<boolean> {
  const path =
    'path' in location
      ? location.path
      : buildExpenseAttachmentPath(location.workspaceId, location.expenseId, location.fileName);
  return deleteAtPath(path);
}

export async function expenseAttachmentExists(
  location: ExpenseAttachmentLocation | { path: string }
): Promise<boolean> {
  const path =
    'path' in location
      ? location.path
      : buildExpenseAttachmentPath(location.workspaceId, location.expenseId, location.fileName);
  return existsAtPath(path);
}

// =========================================================================
// Stock-In Documents API
// =========================================================================

export async function uploadStockInDocument(
  input: UploadStockInDocumentInput
): Promise<UploadedAttachmentResult> {
  const safeFileName = sanitizeAttachmentFileName(input.fileName);
  const path = buildStockInDocumentPath(input.workspaceId, input.docId, safeFileName);
  return uploadToPath(path, safeFileName, input.blob, input);
}

export async function downloadStockInDocumentBlob(
  location: StockInDocumentLocation | { path: string }
): Promise<DownloadedAttachmentResult> {
  const path =
    'path' in location
      ? location.path
      : buildStockInDocumentPath(location.workspaceId, location.docId, location.fileName);
  return downloadFromPath(path);
}

export async function deleteStockInDocumentRemote(
  location: StockInDocumentLocation | { path: string }
): Promise<boolean> {
  const path =
    'path' in location
      ? location.path
      : buildStockInDocumentPath(location.workspaceId, location.docId, location.fileName);
  return deleteAtPath(path);
}

export async function stockInDocumentExists(
  location: StockInDocumentLocation | { path: string }
): Promise<boolean> {
  const path =
    'path' in location
      ? location.path
      : buildStockInDocumentPath(location.workspaceId, location.docId, location.fileName);
  return existsAtPath(path);
}

// =========================================================================
// Výpis cloudových příloh workspace (pro jiné zařízení a zálohu)
// =========================================================================

export interface CloudAttachmentInfo {
  kind: AttachmentStorageKind;
  /** expenseId nebo docId z cesty. */
  key: string;
  path: string;
  fileName: string;
  size: number;
  contentType: string;
  customMetadata: AttachmentCustomMetadata;
}

export async function listCloudAttachments(
  workspaceId: string,
  kind: AttachmentStorageKind
): Promise<CloudAttachmentInfo[]> {
  const folder = kind === 'expense' ? 'expense-attachments' : 'stockin-documents';
  const prefix = `workspaces/${sanitizePathSegment(workspaceId, 'workspaceId')}/${folder}`;
  try {
    const sdk = await import('firebase/storage');
    const { storage } = await import('./firebase');
    const root = await sdk.listAll(sdk.ref(storage, prefix));
    const out: CloudAttachmentInfo[] = [];
    for (const dir of root.prefixes) {
      const listed = await sdk.listAll(dir);
      for (const item of listed.items) {
        const meta = await sdk.getMetadata(item).catch(() => null);
        const custom = meta?.customMetadata || {};
        out.push({
          kind,
          key: dir.name,
          path: item.fullPath,
          fileName: item.name,
          size: meta?.size ?? 0,
          contentType: meta?.contentType || custom.mimeType || 'application/octet-stream',
          customMetadata: {
            documentNumber: custom.documentNumber,
            supplierName: custom.supplierName,
            mimeType: custom.mimeType,
            createdAtMs: custom.createdAtMs,
          },
        });
      }
    }
    return out;
  } catch (error) {
    throw toAttachmentStorageError(error);
  }
}

/** Velikost vzdáleného objektu, nebo null, když neexistuje. */
export async function remoteAttachmentSize(path: string): Promise<number | null> {
  try {
    const client = await loadStorageClient();
    const meta = await client.getMetadata(client.ref(client.storage, path));
    return meta.size;
  } catch (error) {
    if (classifyStorageError(error) === 'not-found') return null;
    throw toAttachmentStorageError(error);
  }
}
