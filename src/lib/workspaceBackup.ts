/**
 * Záloha a obnova celého workspace (Firestore + lokální IndexedDB archivy příloh).
 *
 * Struktura souboru:
 *   - čisté funkce (serializace/deserializace hodnot, manifest, čtení ZIPu, plán importu)
 *     nemají žádnou závislost na Firebase ani prohlížeči a jsou pokryté testy
 *     (src/lib/workspaceBackup.test.ts),
 *   - exportWorkspaceBackup / prepareWorkspaceImport / applyWorkspaceImport pracují
 *     s Firestore a IndexedDB; tyto moduly se načítají dynamicky, aby šly čisté funkce
 *     testovat v Node bez inicializace Firebase.
 *
 * Import nikdy nic nemaže – jen zapisuje dokumenty se stejnými ID (setDoc bez merge).
 */

import { buildZipBlob, downloadBlob, type ZipEntryInput } from './zipBuilder';

// ---------------------------------------------------------------------------
// Konstanty a typy
// ---------------------------------------------------------------------------

export const BACKUP_FORMAT = 'skladfaktura-workspace-backup';
export const BACKUP_FORMAT_VERSION = 1;
export const IMPORT_BATCH_SIZE = 400;

export const BACKUP_COLLECTIONS = [
  'teamMembers',
  'companies',
  'warehouses',
  'inventory',
  'stockMovements',
  'clients',
  'invoices',
  'bankTransactions',
  'expenses',
] as const;

export type BackupCollectionName = (typeof BACKUP_COLLECTIONS)[number];

export const BACKUP_COLLECTION_LABELS: Record<BackupCollectionName, string> = {
  teamMembers: 'Členové týmu',
  companies: 'Firmy',
  warehouses: 'Sklady',
  inventory: 'Skladové karty',
  stockMovements: 'Skladové pohyby',
  clients: 'Odběratelé',
  invoices: 'Faktury',
  bankTransactions: 'Bankovní transakce',
  expenses: 'Náklady',
};

/** Hodnota převedená do čistého JSON (Firestore typy označené polem __type). */
export type SerializedValue =
  | null
  | boolean
  | number
  | string
  | SerializedValue[]
  | { [key: string]: SerializedValue };

export interface SerializedDoc {
  id: string;
  data: { [key: string]: SerializedValue };
}

export type AttachmentKind = 'expense' | 'stockIn';

export interface BackupAttachmentEntry {
  kind: AttachmentKind;
  /** Klíč záznamu v IndexedDB (expenseId, resp. id dokladu příjemky). */
  key: string;
  /** Cesta k binárnímu souboru v ZIPu, null pokud záznam soubor nemá. */
  path: string | null;
  /** Ostatní pole záznamu kromě fileBlob (Blob se ukládá zvlášť do ZIPu). */
  meta: { [key: string]: SerializedValue };
}

export interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  formatVersion: number;
  createdAt: string;
  workspaceId: string;
  workspaceName: string;
  exportedBy: string;
  counts: Record<BackupCollectionName, number>;
  totalDocuments: number;
  attachmentCounts: Record<AttachmentKind, number>;
  totalAttachments: number;
  /** Upozornění, když záloha nemusí být kompletní (např. cloud nedostupný). */
  warnings?: string[];
}

export interface BackupPayload {
  manifest: BackupManifest;
  workspace: SerializedDoc | null;
  collections: Record<BackupCollectionName, SerializedDoc[]>;
  attachments: BackupAttachmentEntry[];
}

/** Továrna na Firestore typy – v aplikaci skutečné třídy, v testech náhrady. */
export interface FirestoreValueFactory {
  timestamp(seconds: number, nanoseconds: number): unknown;
  geoPoint?(latitude: number, longitude: number): unknown;
  documentRef?(path: string): unknown;
  bytes?(base64: string): unknown;
}

export type ImportMode = 'overwrite' | 'missingOnly';

export const IMPORT_MODE_LABELS: Record<ImportMode, string> = {
  overwrite: 'Přepsat existující',
  missingOnly: 'Jen chybějící',
};

// ---------------------------------------------------------------------------
// Serializace hodnot (Timestamp beze ztráty přesnosti)
// ---------------------------------------------------------------------------

const TYPE_KEY = '__type';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function looksLikeTimestamp(v: object): v is { seconds: number; nanoseconds: number } {
  const t = v as { seconds?: unknown; nanoseconds?: unknown; toDate?: unknown; toMillis?: unknown };
  return (
    typeof t.seconds === 'number' &&
    typeof t.nanoseconds === 'number' &&
    typeof t.toDate === 'function' &&
    typeof t.toMillis === 'function'
  );
}

function looksLikeGeoPoint(v: object): v is { latitude: number; longitude: number } {
  const g = v as { latitude?: unknown; longitude?: unknown; isEqual?: unknown };
  return (
    typeof g.latitude === 'number' &&
    typeof g.longitude === 'number' &&
    typeof g.isEqual === 'function'
  );
}

function looksLikeDocumentRef(v: object): v is { path: string } {
  const r = v as { path?: unknown; firestore?: unknown; type?: unknown };
  return typeof r.path === 'string' && r.type === 'document' && r.firestore !== undefined;
}

function looksLikeBytes(v: object): v is { toBase64(): string } {
  const b = v as { toBase64?: unknown; toUint8Array?: unknown };
  return typeof b.toBase64 === 'function' && typeof b.toUint8Array === 'function';
}

/**
 * Převede hodnotu z Firestore do JSON. Timestampy se ukládají jako
 * { __type: 'timestamp', seconds, nanoseconds } – bez převodu na ms, takže se
 * neztratí nanosekundy.
 */
export function serializeValue(value: unknown, path = ''): SerializedValue {
  if (value === null || value === undefined) return null;
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return value as string | boolean;
  if (t === 'number') {
    const n = value as number;
    if (!Number.isFinite(n)) {
      return { [TYPE_KEY]: 'number', value: String(n) };
    }
    return n;
  }
  if (Array.isArray(value)) return value.map((v, i) => serializeValue(v, `${path}[${i}]`));
  if (value instanceof Date) {
    const ms = value.getTime();
    const seconds = Math.floor(ms / 1000);
    return { [TYPE_KEY]: 'timestamp', seconds, nanoseconds: (ms - seconds * 1000) * 1_000_000 };
  }
  if (t === 'object') {
    const obj = value as object;
    if (looksLikeTimestamp(obj)) {
      return { [TYPE_KEY]: 'timestamp', seconds: obj.seconds, nanoseconds: obj.nanoseconds };
    }
    if (looksLikeGeoPoint(obj)) {
      return { [TYPE_KEY]: 'geopoint', latitude: obj.latitude, longitude: obj.longitude };
    }
    if (looksLikeDocumentRef(obj)) {
      return { [TYPE_KEY]: 'ref', path: obj.path };
    }
    if (looksLikeBytes(obj)) {
      return { [TYPE_KEY]: 'bytes', base64: obj.toBase64() };
    }
    if (isPlainObject(obj)) {
      const out: { [key: string]: SerializedValue } = {};
      for (const [k, v] of Object.entries(obj)) {
        if (v === undefined) continue;
        if (k === TYPE_KEY) {
          // Pole s vyhrazeným názvem uložíme escapované, aby se nespletlo s typem.
          out['__type_escaped'] = serializeValue(v, `${path}.${k}`);
          continue;
        }
        out[k] = serializeValue(v, `${path}.${k}`);
      }
      return out;
    }
  }
  throw new Error(`Záloha: nepodporovaný typ hodnoty v poli „${path || '(kořen)'}“.`);
}

export function serializeDocData(data: Record<string, unknown>): { [key: string]: SerializedValue } {
  const out = serializeValue(data);
  if (out === null || typeof out !== 'object' || Array.isArray(out)) {
    throw new Error('Záloha: data dokumentu nejsou objekt.');
  }
  return out;
}

/** Opak serializeValue – obnoví Timestampy a další Firestore typy přes továrnu. */
export function deserializeValue(value: SerializedValue, factory: FirestoreValueFactory): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => deserializeValue(v, factory));

  const typeTag = value[TYPE_KEY];
  if (typeof typeTag === 'string') {
    switch (typeTag) {
      case 'timestamp':
        return factory.timestamp(Number(value.seconds), Number(value.nanoseconds));
      case 'geopoint':
        if (!factory.geoPoint) throw new Error('Záloha: GeoPoint nelze obnovit.');
        return factory.geoPoint(Number(value.latitude), Number(value.longitude));
      case 'ref':
        if (!factory.documentRef) throw new Error('Záloha: odkaz na dokument nelze obnovit.');
        return factory.documentRef(String(value.path));
      case 'bytes':
        if (!factory.bytes) throw new Error('Záloha: binární pole nelze obnovit.');
        return factory.bytes(String(value.base64));
      case 'number':
        return Number(value.value);
      default:
        throw new Error(`Záloha: neznámý typ hodnoty „${typeTag}“.`);
    }
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === '__type_escaped') {
      out[TYPE_KEY] = deserializeValue(v, factory);
      continue;
    }
    out[k] = deserializeValue(v, factory);
  }
  return out;
}

export function deserializeDocData(
  data: { [key: string]: SerializedValue },
  factory: FirestoreValueFactory
): Record<string, unknown> {
  return deserializeValue(data, factory) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

export function emptyCollections(): Record<BackupCollectionName, SerializedDoc[]> {
  return Object.fromEntries(BACKUP_COLLECTIONS.map((c) => [c, []])) as unknown as Record<
    BackupCollectionName,
    SerializedDoc[]
  >;
}

export function buildManifest(input: {
  workspaceId: string;
  workspaceName: string;
  exportedBy: string;
  collections: Record<BackupCollectionName, SerializedDoc[]>;
  attachments: BackupAttachmentEntry[];
  warnings?: string[];
  now?: Date;
}): BackupManifest {
  const counts = Object.fromEntries(
    BACKUP_COLLECTIONS.map((c) => [c, input.collections[c]?.length ?? 0])
  ) as Record<BackupCollectionName, number>;
  const attachmentCounts: Record<AttachmentKind, number> = {
    expense: input.attachments.filter((a) => a.kind === 'expense').length,
    stockIn: input.attachments.filter((a) => a.kind === 'stockIn').length,
  };
  return {
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    createdAt: (input.now ?? new Date()).toISOString(),
    workspaceId: input.workspaceId,
    workspaceName: input.workspaceName,
    exportedBy: input.exportedBy,
    counts,
    totalDocuments: Object.values(counts).reduce((s, n) => s + n, 0),
    attachmentCounts,
    totalAttachments: attachmentCounts.expense + attachmentCounts.stockIn,
    ...(input.warnings && input.warnings.length > 0 ? { warnings: input.warnings } : {}),
  };
}

/**
 * Ověří, že načtený JSON je záloha podporované verze a že počty v manifestu
 * odpovídají obsahu. Při jakékoli nesrovnalosti vyhodí chybu (nic se nezapíše).
 */
export function validateBackupPayload(raw: unknown): BackupPayload {
  if (!isPlainObject(raw)) throw new Error('Soubor neobsahuje zálohu workspace (neplatný JSON).');
  const manifest = raw.manifest as Partial<BackupManifest> | undefined;
  if (!manifest || !isPlainObject(manifest)) {
    throw new Error('V záloze chybí manifest.');
  }
  if (manifest.format !== BACKUP_FORMAT) {
    throw new Error('Soubor není záloha workspace SkladFaktura (neznámý formát).');
  }
  if (typeof manifest.formatVersion !== 'number') {
    throw new Error('V manifestu zálohy chybí verze formátu.');
  }
  if (manifest.formatVersion > BACKUP_FORMAT_VERSION) {
    throw new Error(
      `Záloha má novější verzi formátu (${manifest.formatVersion}) než tato aplikace (${BACKUP_FORMAT_VERSION}). Aktualizujte aplikaci.`
    );
  }
  if (manifest.formatVersion < 1) {
    throw new Error(`Nepodporovaná verze formátu zálohy (${manifest.formatVersion}).`);
  }
  if (typeof manifest.workspaceId !== 'string' || !manifest.workspaceId) {
    throw new Error('V manifestu zálohy chybí ID workspace.');
  }
  if (!isPlainObject(manifest.counts)) throw new Error('V manifestu zálohy chybí počty dokumentů.');

  const rawCollections = raw.collections;
  if (!isPlainObject(rawCollections)) throw new Error('V záloze chybí kolekce dokumentů.');

  const collections = emptyCollections();
  for (const name of BACKUP_COLLECTIONS) {
    const list = rawCollections[name] ?? [];
    if (!Array.isArray(list)) throw new Error(`Kolekce „${name}“ v záloze není seznam.`);
    const seen = new Set<string>();
    for (const d of list) {
      if (!isPlainObject(d) || typeof d.id !== 'string' || !d.id || !isPlainObject(d.data)) {
        throw new Error(`Kolekce „${name}“ obsahuje poškozený dokument.`);
      }
      if (d.id.includes('/')) throw new Error(`Kolekce „${name}“ obsahuje neplatné ID „${d.id}“.`);
      if (seen.has(d.id)) throw new Error(`Kolekce „${name}“ obsahuje duplicitní ID „${d.id}“.`);
      seen.add(d.id);
    }
    const expected = (manifest.counts as Record<string, unknown>)[name];
    if (typeof expected !== 'number' || expected !== list.length) {
      throw new Error(
        `Záloha je neúplná: kolekce „${name}“ má ${list.length} dokumentů, manifest uvádí ${String(expected ?? 'nic')}.`
      );
    }
    collections[name] = list as SerializedDoc[];
  }

  const attachmentsRaw = raw.attachments ?? [];
  if (!Array.isArray(attachmentsRaw)) throw new Error('Seznam příloh v záloze je poškozený.');
  const attachments: BackupAttachmentEntry[] = [];
  for (const a of attachmentsRaw) {
    if (
      !isPlainObject(a) ||
      (a.kind !== 'expense' && a.kind !== 'stockIn') ||
      typeof a.key !== 'string' ||
      !a.key ||
      !(a.path === null || typeof a.path === 'string') ||
      !isPlainObject(a.meta)
    ) {
      throw new Error('Záloha obsahuje poškozený záznam přílohy.');
    }
    attachments.push(a as unknown as BackupAttachmentEntry);
  }
  if (typeof manifest.totalAttachments === 'number' && manifest.totalAttachments !== attachments.length) {
    throw new Error(
      `Záloha je neúplná: obsahuje ${attachments.length} příloh, manifest uvádí ${manifest.totalAttachments}.`
    );
  }

  const ws = raw.workspace;
  const workspace =
    isPlainObject(ws) && typeof ws.id === 'string' && isPlainObject(ws.data)
      ? (ws as unknown as SerializedDoc)
      : null;

  return {
    manifest: manifest as BackupManifest,
    workspace,
    collections,
    attachments,
  };
}

// ---------------------------------------------------------------------------
// Plán importu
// ---------------------------------------------------------------------------

export interface ImportTarget {
  workspaceId: string;
  /** memberEmails cílového workspace – použijí se jen při importu do jiného workspace. */
  memberEmails: string[];
}

export interface PlannedDocWrite {
  collection: BackupCollectionName;
  id: string;
  data: { [key: string]: SerializedValue };
  existed: boolean;
}

export interface CollectionImportSummary {
  inBackup: number;
  toCreate: number;
  toOverwrite: number;
  toSkip: number;
}

export interface AttachmentImportPlanItem {
  entry: BackupAttachmentEntry;
  action: 'write' | 'skip-existing' | 'skip-foreign' | 'skip-missing-file';
}

export interface ImportPlan {
  mode: ImportMode;
  sourceWorkspaceId: string;
  targetWorkspaceId: string;
  sameWorkspace: boolean;
  writes: PlannedDocWrite[];
  perCollection: Record<BackupCollectionName, CollectionImportSummary>;
  totals: CollectionImportSummary;
  attachments: AttachmentImportPlanItem[];
  attachmentTotals: { toWrite: number; skipped: number; missingFile: number; foreign: number };
}

export interface ExistingAttachmentInfo {
  /** Klíč → workspaceId záznamu, který už v IndexedDB je. */
  expense: Map<string, string>;
  stockIn: Map<string, string>;
}

/**
 * Upraví data dokumentu pro cílový workspace. Při importu do jiného workspace
 * přepíše memberEmails (ať obnova nezamkne přístup) a workspaceId (pravidla
 * Firestore vyžadují data.workspaceId == cílové ID). U stejného workspace nemění nic.
 */
export function retargetDocData(
  data: { [key: string]: SerializedValue },
  target: ImportTarget,
  sameWorkspace: boolean
): { [key: string]: SerializedValue } {
  void sameWorkspace;
  // memberEmails se vždy přepíše na AKTUÁLNÍ členy cílového workspace, i při
  // obnově do stejného workspace – jinak by stará záloha vrátila přístup
  // mezitím odebraným členům a skryla dokumenty nově přidaným.
  const out = { ...data };
  if ('memberEmails' in out && target.memberEmails.length > 0) {
    out.memberEmails = [...target.memberEmails];
  }
  if ('workspaceId' in out) out.workspaceId = target.workspaceId;
  return out;
}

export function buildImportPlan(input: {
  payload: BackupPayload;
  mode: ImportMode;
  target: ImportTarget;
  /** ID dokumentů, které už v cílovém workspace existují, podle kolekce. */
  existingIds: Record<BackupCollectionName, Set<string>>;
  /** Které soubory příloh jsou v načteném souboru opravdu k dispozici (cesty v ZIPu). */
  availableAttachmentPaths: Set<string>;
  existingAttachments: ExistingAttachmentInfo;
}): ImportPlan {
  const { payload, mode, target, existingIds } = input;
  if (mode !== 'overwrite' && mode !== 'missingOnly') {
    throw new Error(`Neznámý režim importu „${String(mode)}“.`);
  }
  if (!target.workspaceId) throw new Error('Chybí cílový workspace.');
  const sameWorkspace = payload.manifest.workspaceId === target.workspaceId;
  if (target.memberEmails.length === 0) {
    throw new Error('Cílový workspace nemá žádné memberEmails – import by zamkl přístup k datům.');
  }

  const writes: PlannedDocWrite[] = [];
  const perCollection = {} as Record<BackupCollectionName, CollectionImportSummary>;
  const totals: CollectionImportSummary = { inBackup: 0, toCreate: 0, toOverwrite: 0, toSkip: 0 };

  for (const name of BACKUP_COLLECTIONS) {
    const docs = payload.collections[name] ?? [];
    const existing = existingIds[name] ?? new Set<string>();
    const summary: CollectionImportSummary = {
      inBackup: docs.length,
      toCreate: 0,
      toOverwrite: 0,
      toSkip: 0,
    };
    for (const d of docs) {
      // Členové týmu a jejich role se ze zálohy nikdy neobnovují – přístupy
      // se spravují v aplikaci, záloha nesmí vracet odebrané členy.
      if (name === 'teamMembers') {
        summary.toSkip++;
        continue;
      }
      const existed = existing.has(d.id);
      if (existed && mode === 'missingOnly') {
        summary.toSkip++;
        continue;
      }
      if (existed) summary.toOverwrite++;
      else summary.toCreate++;
      writes.push({
        collection: name,
        id: d.id,
        data: retargetDocData(d.data, target, sameWorkspace),
        existed,
      });
    }
    perCollection[name] = summary;
    totals.inBackup += summary.inBackup;
    totals.toCreate += summary.toCreate;
    totals.toOverwrite += summary.toOverwrite;
    totals.toSkip += summary.toSkip;
  }

  const attachments: AttachmentImportPlanItem[] = payload.attachments.map((entry) => {
    if (entry.path !== null && !input.availableAttachmentPaths.has(entry.path)) {
      return { entry, action: 'skip-missing-file' };
    }
    const map =
      entry.kind === 'expense'
        ? input.existingAttachments.expense
        : input.existingAttachments.stockIn;
    const ownerWs = map.get(entry.key);
    if (ownerWs !== undefined && ownerWs !== target.workspaceId) {
      // Klíč v IndexedDB je globální – přepsáním bychom přílohu „ukradli“ jinému workspace.
      return { entry, action: 'skip-foreign' };
    }
    if (ownerWs !== undefined && mode === 'missingOnly') {
      return { entry, action: 'skip-existing' };
    }
    return { entry, action: 'write' };
  });

  const attachmentTotals = {
    toWrite: attachments.filter((a) => a.action === 'write').length,
    skipped: attachments.filter((a) => a.action === 'skip-existing').length,
    missingFile: attachments.filter((a) => a.action === 'skip-missing-file').length,
    foreign: attachments.filter((a) => a.action === 'skip-foreign').length,
  };

  return {
    mode,
    sourceWorkspaceId: payload.manifest.workspaceId,
    targetWorkspaceId: target.workspaceId,
    sameWorkspace,
    writes,
    perCollection,
    totals,
    attachments,
    attachmentTotals,
  };
}

export function chunk<T>(items: T[], size: number): T[][] {
  if (size <= 0) throw new Error('Velikost dávky musí být kladná.');
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// ---------------------------------------------------------------------------
// ZIP – sestavení a čtení (čtení podporuje Store i Deflate)
// ---------------------------------------------------------------------------

export function attachmentPath(kind: AttachmentKind, key: string, fileName: string): string {
  const safe = (s: string) =>
    s
      .normalize('NFC')
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
      .replace(/^\.+/, '_')
      .slice(0, 120) || 'soubor';
  const folder = kind === 'expense' ? 'expenses' : 'stock-in';
  return `attachments/${folder}/${safe(key)}/${safe(fileName || 'soubor')}`;
}

export function buildBackupZipEntries(
  payload: BackupPayload,
  files: Map<string, Uint8Array>
): ZipEntryInput[] {
  const entries: ZipEntryInput[] = [
    { name: 'backup.json', data: JSON.stringify(payload, null, 2) },
  ];
  for (const [path, data] of files) entries.push({ name: path, data });
  return entries;
}

export interface RawZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  data: Uint8Array;
}

/** Přečte centrální adresář ZIPu (bez dekomprese). */
export function readZipEntries(bytes: Uint8Array): RawZipEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minEocd = 22;
  if (bytes.length < minEocd) throw new Error('Soubor není platný ZIP.');
  let eocd = -1;
  const searchStart = Math.max(0, bytes.length - minEocd - 0xffff);
  for (let i = bytes.length - minEocd; i >= searchStart; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Soubor není platný ZIP (chybí konec adresáře).');
  const count = view.getUint16(eocd + 10, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (count === 0xffff || cdOffset === 0xffffffff) {
    throw new Error('ZIP64 archivy nejsou podporované.');
  }
  const decoder = new TextDecoder('utf-8');
  const out: RawZipEntry[] = [];
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > bytes.length || view.getUint32(p, true) !== 0x02014b50) {
      throw new Error('ZIP je poškozený (neplatný záznam adresáře).');
    }
    const method = view.getUint16(p + 10, true);
    const compressedSize = view.getUint32(p + 20, true);
    const uncompressedSize = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localOffset = view.getUint32(p + 42, true);
    const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;

    if (view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error(`ZIP je poškozený (soubor „${name}“).`);
    }
    const lNameLen = view.getUint16(localOffset + 26, true);
    const lExtraLen = view.getUint16(localOffset + 28, true);
    const start = localOffset + 30 + lNameLen + lExtraLen;
    const end = start + compressedSize;
    if (end > bytes.length) throw new Error(`ZIP je poškozený (soubor „${name}“ je useknutý).`);
    if (name.endsWith('/')) continue; // adresář
    out.push({ name, method, compressedSize, uncompressedSize, data: bytes.subarray(start, end) });
  }
  return out;
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Prohlížeč neumí rozbalit komprimovaný ZIP. Použijte nekomprimovanou zálohu.');
  }
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function unzipToMap(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>();
  for (const e of readZipEntries(bytes)) {
    if (e.method === 0) files.set(e.name, e.data);
    else if (e.method === 8) files.set(e.name, await inflateRaw(e.data));
    else throw new Error(`ZIP používá nepodporovanou kompresi (soubor „${e.name}“).`);
  }
  return files;
}

function isZip(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

export interface ParsedBackupFile {
  payload: BackupPayload;
  /** Binární soubory příloh podle cesty v ZIPu (u holého JSON prázdné). */
  files: Map<string, Uint8Array>;
  source: 'zip' | 'json';
}

/** Načte zálohu ze surových bajtů (ZIP s backup.json, nebo samotný JSON). */
export async function parseBackupBytes(bytes: Uint8Array): Promise<ParsedBackupFile> {
  if (isZip(bytes)) {
    const files = await unzipToMap(bytes);
    const jsonKey = [...files.keys()].find((k) => k === 'backup.json' || k.endsWith('/backup.json'));
    if (!jsonKey) throw new Error('V ZIPu chybí soubor backup.json.');
    const prefix = jsonKey.slice(0, jsonKey.length - 'backup.json'.length);
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder('utf-8').decode(files.get(jsonKey)!));
    } catch {
      throw new Error('Soubor backup.json v ZIPu není platný JSON.');
    }
    const payload = validateBackupPayload(raw);
    const attachmentFiles = new Map<string, Uint8Array>();
    for (const [k, v] of files) {
      if (k === jsonKey) continue;
      attachmentFiles.set(prefix && k.startsWith(prefix) ? k.slice(prefix.length) : k, v);
    }
    return { payload, files: attachmentFiles, source: 'zip' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder('utf-8').decode(bytes));
  } catch {
    throw new Error('Soubor není ZIP ani JSON záloha workspace.');
  }
  return { payload: validateBackupPayload(raw), files: new Map(), source: 'json' };
}

// ---------------------------------------------------------------------------
// Firestore + IndexedDB (běží jen v prohlížeči)
// ---------------------------------------------------------------------------

function describeFirestoreError(err: unknown, what: string, action: 'čtení' | 'zápis'): Error {
  const code = (err as { code?: string })?.code || '';
  const msg = err instanceof Error ? err.message : String(err);
  if (code === 'permission-denied' || /permission/i.test(msg)) {
    return new Error(
      `Pravidla Firestore odmítla ${action} „${what}“. Záloha nebyla dokončena – nic se nepřeskočilo potichu. (${msg})`
    );
  }
  return new Error(`Selhalo ${action} „${what}“: ${msg}`);
}

async function loadFirestore() {
  const [fs, { db }] = await Promise.all([import('firebase/firestore'), import('./firebase')]);
  return { fs, db };
}

async function blobToBytes(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}

export interface ExportResult {
  manifest: BackupManifest;
  fileName: string;
}

/**
 * Přečte dokument workspace, všechny kolekce a lokální přílohy a stáhne ZIP.
 * Kolekce se čtou bez filtru memberEmails, aby záloha nebyla děravá; když
 * pravidla čtení odmítnou, export skončí chybou s názvem kolekce.
 */
export async function exportWorkspaceBackup(
  workspaceId: string,
  options: { exportedBy?: string } = {}
): Promise<ExportResult> {
  if (!workspaceId) throw new Error('Chybí ID workspace.');
  const { fs, db } = await loadFirestore();
  const root = fs.doc(db, 'workspaces', workspaceId);

  let workspaceDoc: SerializedDoc | null = null;
  let workspaceName = '';
  try {
    const snap = await fs.getDoc(root);
    if (!snap.exists()) throw new Error(`Workspace „${workspaceId}“ neexistuje.`);
    const data = snap.data() as Record<string, unknown>;
    workspaceName = typeof data.name === 'string' ? data.name : '';
    workspaceDoc = { id: snap.id, data: serializeDocData(data) };
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Workspace „')) throw err;
    throw describeFirestoreError(err, `workspaces/${workspaceId}`, 'čtení');
  }

  const collections = emptyCollections();
  for (const name of BACKUP_COLLECTIONS) {
    try {
      const snap = await fs.getDocs(fs.collection(root, name));
      collections[name] = snap.docs
        .map((d) => ({ id: d.id, data: serializeDocData(d.data() as Record<string, unknown>) }))
        .sort((a, b) => a.id.localeCompare(b.id));
    } catch (err) {
      throw describeFirestoreError(err, `kolekce ${name}`, 'čtení');
    }
  }

  const [{ listExpenseAttachments }, { listArchivedStockInDocuments }] = await Promise.all([
    import('./expenseArchive'),
    import('./stockInArchive'),
  ]);
  const attachments: BackupAttachmentEntry[] = [];
  const files = new Map<string, Uint8Array>();

  const expenseRows = await listExpenseAttachments(workspaceId);
  for (const row of expenseRows) {
    const { fileBlob, ...meta } = row;
    let path: string | null = null;
    if (fileBlob) {
      path = attachmentPath('expense', row.expenseId, row.fileName);
      files.set(path, await blobToBytes(fileBlob));
    }
    attachments.push({
      kind: 'expense',
      key: row.expenseId,
      path,
      meta: serializeDocData(meta as unknown as Record<string, unknown>),
    });
  }

  const stockRows = await listArchivedStockInDocuments(workspaceId);
  for (const row of stockRows) {
    const { fileBlob, ...meta } = row;
    let path: string | null = null;
    if (fileBlob) {
      path = attachmentPath('stockIn', row.id, row.fileName);
      files.set(path, await blobToBytes(fileBlob));
    }
    attachments.push({
      kind: 'stockIn',
      key: row.id,
      path,
      meta: serializeDocData(meta as unknown as Record<string, unknown>),
    });
  }

  // Přílohy, které jsou jen v cloudu (nahrál je jiný prohlížeč), se do zálohy
  // stáhnou také – jinak by „kompletní záloha“ tiše chyběla.
  const warnings: string[] = [];
  try {
    const { listCloudAttachments, downloadExpenseAttachmentBlob, downloadStockInDocumentBlob } =
      await import('./attachmentStorage');
    const localKeys = new Set(attachments.map((a) => `${a.kind}:${a.key}`));
    for (const kind of ['expense', 'stockin'] as const) {
      const cloudRows = await listCloudAttachments(workspaceId, kind);
      for (const row of cloudRows) {
        const backupKind: AttachmentKind = kind === 'expense' ? 'expense' : 'stockIn';
        if (localKeys.has(`${backupKind}:${row.key}`)) continue;
        const remote =
          kind === 'expense'
            ? await downloadExpenseAttachmentBlob({ path: row.path })
            : await downloadStockInDocumentBlob({ path: row.path });
        const path = attachmentPath(backupKind, row.key, row.fileName);
        files.set(path, await blobToBytes(remote.blob));
        attachments.push({
          kind: backupKind,
          key: row.key,
          path,
          meta: serializeDocData({
            ...(backupKind === 'expense' ? { expenseId: row.key } : { id: row.key }),
            workspaceId,
            companyId: '',
            documentNumber: row.customMetadata.documentNumber || '',
            supplierName: row.customMetadata.supplierName || '',
            fileName: row.fileName,
            mimeType: row.contentType,
            fileSize: row.size,
            createdAtMs: Number(row.customMetadata.createdAtMs || 0),
            storageState: 'cloud',
            storagePath: row.path,
          }),
        });
      }
    }
  } catch (err) {
    warnings.push(
      `Cloudové přílohy se nepodařilo ověřit ani stáhnout (${err instanceof Error ? err.message : String(err)}). Záloha obsahuje jen přílohy z tohoto prohlížeče a nemusí být kompletní.`
    );
  }

  const manifest = buildManifest({
    workspaceId,
    workspaceName,
    exportedBy: options.exportedBy || '',
    collections,
    attachments,
    warnings,
  });
  const payload: BackupPayload = { manifest, workspace: workspaceDoc, collections, attachments };

  const stamp = manifest.createdAt.slice(0, 19).replace(/[:T]/g, '-');
  const fileName = `zaloha_workspace_${workspaceId}_${stamp}.zip`;
  downloadBlob(buildZipBlob(buildBackupZipEntries(payload, files)), fileName);
  return { manifest, fileName };
}

export interface PreparedImport {
  parsed: ParsedBackupFile;
  plan: ImportPlan;
}

/**
 * Krok 1 importu: načte soubor, ověří manifest, zjistí, co v cíli už existuje,
 * a vrátí plán (souhrn) – NIC nezapisuje.
 */
export async function prepareWorkspaceImport(
  file: File | Blob,
  workspaceId: string,
  mode: ImportMode
): Promise<PreparedImport> {
  if (!workspaceId) throw new Error('Chybí cílový workspace.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const parsed = await parseBackupBytes(bytes);

  const { fs, db } = await loadFirestore();
  const root = fs.doc(db, 'workspaces', workspaceId);
  let memberEmails: string[] = [];
  try {
    const snap = await fs.getDoc(root);
    if (!snap.exists()) throw new Error(`Cílový workspace „${workspaceId}“ neexistuje.`);
    const m = (snap.data() as { memberEmails?: unknown }).memberEmails;
    memberEmails = Array.isArray(m) ? m.filter((e): e is string => typeof e === 'string') : [];
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Cílový workspace')) throw err;
    throw describeFirestoreError(err, `workspaces/${workspaceId}`, 'čtení');
  }

  const existingIds = {} as Record<BackupCollectionName, Set<string>>;
  for (const name of BACKUP_COLLECTIONS) {
    if ((parsed.payload.collections[name] ?? []).length === 0) {
      existingIds[name] = new Set();
      continue;
    }
    try {
      const snap = await fs.getDocs(fs.collection(root, name));
      existingIds[name] = new Set(snap.docs.map((d) => d.id));
    } catch (err) {
      throw describeFirestoreError(err, `kolekce ${name} v cílovém workspace`, 'čtení');
    }
  }

  const existingAttachments = await readExistingAttachmentOwners(parsed.payload.attachments);

  const plan = buildImportPlan({
    payload: parsed.payload,
    mode,
    target: { workspaceId, memberEmails },
    existingIds,
    availableAttachmentPaths: new Set(parsed.files.keys()),
    existingAttachments,
  });
  return { parsed, plan };
}

async function readExistingAttachmentOwners(
  entries: BackupAttachmentEntry[]
): Promise<ExistingAttachmentInfo> {
  const info: ExistingAttachmentInfo = { expense: new Map(), stockIn: new Map() };
  if (entries.length === 0 || typeof indexedDB === 'undefined') return info;
  const { getExpenseAttachment } = await import('./expenseArchive');
  for (const e of entries.filter((x) => x.kind === 'expense')) {
    const row = await getExpenseAttachment(e.key);
    if (row) info.expense.set(e.key, row.workspaceId);
  }
  const stockKeys = new Set(entries.filter((x) => x.kind === 'stockIn').map((x) => x.key));
  if (stockKeys.size > 0) {
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open('skladfaktura_stockin_archive');
      req.onerror = () => reject(req.error || new Error('Nepodařilo se otevřít archiv dokladů.'));
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('documents')) {
          db.close();
          resolve();
          return;
        }
        const tx = db.transaction('documents', 'readonly');
        const store = tx.objectStore('documents');
        for (const key of stockKeys) {
          const g = store.get(key);
          g.onsuccess = () => {
            const row = g.result as { workspaceId?: string } | undefined;
            if (row) info.stockIn.set(key, row.workspaceId || '');
          };
        }
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error || new Error('Čtení archivu dokladů selhalo.'));
        };
      };
      req.onupgradeneeded = () => {
        // Databáze ještě neexistuje – vytvoříme ji se stejným schématem jako stockInArchive.ts.
        const db = req.result;
        const store = db.createObjectStore('documents', { keyPath: 'id' });
        store.createIndex('workspaceId', 'workspaceId', { unique: false });
        store.createIndex('documentNumber', 'documentNumber', { unique: false });
      };
    });
  }
  return info;
}

export interface ImportResult {
  written: number;
  created: number;
  overwritten: number;
  skipped: number;
  batches: number;
  attachmentsWritten: number;
  attachmentsSkipped: number;
  attachmentErrors: string[];
}

/**
 * Krok 2 importu (až po potvrzení uživatelem): zapíše dokumenty dávkami po 400
 * a obnoví přílohy do IndexedDB. Nic nemaže.
 */
export async function applyWorkspaceImport(
  prepared: PreparedImport,
  onProgress?: (done: number, total: number) => void
): Promise<ImportResult> {
  const { plan, parsed } = prepared;
  const { fs, db } = await loadFirestore();
  const factory: FirestoreValueFactory = {
    timestamp: (s, n) => new fs.Timestamp(s, n),
    geoPoint: (lat, lng) => new fs.GeoPoint(lat, lng),
    documentRef: (path) => fs.doc(db, path),
    bytes: (b64) => fs.Bytes.fromBase64String(b64),
  };
  const root = fs.doc(db, 'workspaces', plan.targetWorkspaceId);

  const batches = chunk(plan.writes, IMPORT_BATCH_SIZE);
  let done = 0;
  onProgress?.(0, plan.writes.length);
  for (let i = 0; i < batches.length; i++) {
    const batch = fs.writeBatch(db);
    for (const w of batches[i]) {
      batch.set(fs.doc(root, w.collection, w.id), deserializeDocData(w.data, factory));
    }
    try {
      await batch.commit();
    } catch (err) {
      const cols = [...new Set(batches[i].map((w) => w.collection))].join(', ');
      throw describeFirestoreError(
        err,
        `dávka ${i + 1}/${batches.length} (kolekce: ${cols}; zapsáno předtím ${done} dokumentů)`,
        'zápis'
      );
    }
    done += batches[i].length;
    onProgress?.(done, plan.writes.length);
  }

  const passthrough: FirestoreValueFactory = {
    timestamp: (s, n) => s * 1000 + Math.floor(n / 1_000_000),
  };
  const [{ saveExpenseAttachment }, { saveArchivedStockInDocument }] = await Promise.all([
    import('./expenseArchive'),
    import('./stockInArchive'),
  ]);
  let attachmentsWritten = 0;
  const attachmentErrors: string[] = [];
  for (const item of plan.attachments) {
    if (item.action !== 'write') continue;
    const { entry } = item;
    const meta = deserializeDocData(entry.meta, passthrough);
    const bytes = entry.path ? parsed.files.get(entry.path) : undefined;
    const mimeType = typeof meta.mimeType === 'string' ? meta.mimeType : 'application/octet-stream';
    const fileBlob = bytes ? new Blob([bytes as BlobPart], { type: mimeType }) : null;
    try {
      if (entry.kind === 'expense') {
        if (!fileBlob) throw new Error('chybí soubor');
        await saveExpenseAttachment({
          ...(meta as object),
          expenseId: entry.key,
          workspaceId: plan.targetWorkspaceId,
          fileBlob,
        } as Parameters<typeof saveExpenseAttachment>[0]);
      } else {
        await saveArchivedStockInDocument({
          ...(meta as object),
          id: entry.key,
          workspaceId: plan.targetWorkspaceId,
          fileBlob,
        } as Parameters<typeof saveArchivedStockInDocument>[0]);
      }
      attachmentsWritten++;
    } catch (err) {
      attachmentErrors.push(
        `${entry.kind === 'expense' ? 'Příloha nákladu' : 'Příjmový doklad'} ${entry.key}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }

  return {
    written: done,
    created: plan.totals.toCreate,
    overwritten: plan.totals.toOverwrite,
    skipped: plan.totals.toSkip,
    batches: batches.length,
    attachmentsWritten,
    attachmentsSkipped: plan.attachments.length - plan.attachmentTotals.toWrite,
    attachmentErrors,
  };
}

/**
 * Celý import v jednom volání: načte a ověří soubor, předá souhrn (plán) do
 * `confirm` a teprve když vrátí true, zapíše. Při false vrací null a nic nezapíše.
 */
export async function importWorkspaceBackup(
  file: File | Blob,
  workspaceId: string,
  mode: ImportMode,
  confirm: (plan: ImportPlan, manifest: BackupManifest) => boolean | Promise<boolean>,
  onProgress?: (done: number, total: number) => void
): Promise<ImportResult | null> {
  const prepared = await prepareWorkspaceImport(file, workspaceId, mode);
  const ok = await confirm(prepared.plan, prepared.parsed.payload.manifest);
  if (!ok) return null;
  return applyWorkspaceImport(prepared, onProgress);
}
