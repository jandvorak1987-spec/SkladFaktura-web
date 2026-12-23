import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Cloud,
  CloudOff,
  CloudUpload,
  Download,
  FileText,
  Loader2,
  Paperclip,
  Trash2,
  X,
} from 'lucide-react';
import {
  downloadExpenseAttachment,
  formatFileSize,
  migrateLocalAttachmentsToCloud,
  type ArchivedExpenseAttachment,
  type AttachmentMigrationProgress,
  type AttachmentMigrationResult,
} from '../lib/expenseArchive';

interface ExpenseAttachmentModalProps {
  attachment: ArchivedExpenseAttachment | null;
  onClose: () => void;
  onReplaceFile?: (file: File) => void;
  onDelete?: () => void;
  readOnly?: boolean;
}

export function ExpenseAttachmentModal({
  attachment,
  onClose,
  onReplaceFile,
  onDelete,
  readOnly = false,
}: ExpenseAttachmentModalProps) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [textPreview, setTextPreview] = useState<string | null>(null);
  const [migrating, setMigrating] = useState(false);
  const [migrationProgress, setMigrationProgress] = useState<AttachmentMigrationProgress | null>(null);
  const [migrationResult, setMigrationResult] = useState<AttachmentMigrationResult | null>(null);
  const [migrationError, setMigrationError] = useState<string | null>(null);
  const [syncedKeys, setSyncedKeys] = useState<Set<string>>(() => new Set());
  const [confirmDelete, setConfirmDelete] = useState(false);
  const replaceInputRef = useRef<HTMLInputElement | null>(null);

  const lowerName = (attachment?.fileName || '').toLowerCase();
  const mime = (attachment?.mimeType || '').toLowerCase();
  const isPdf = mime === 'application/pdf' || lowerName.endsWith('.pdf');
  const isImage =
    mime.startsWith('image/') ||
    /\.(png|jpe?g|webp|gif|bmp)$/i.test(lowerName);
  const isTextOrXml =
    mime.includes('xml') ||
    mime.startsWith('text/') ||
    lowerName.endsWith('.isdoc') ||
    lowerName.endsWith('.xml') ||
    lowerName.endsWith('.txt');

  const attachmentKey = attachment
    ? `${attachment.workspaceId}:${attachment.expenseId}:${attachment.createdAtMs}`
    : '';
  const isCloudSynced =
    attachment?.storageState === 'cloud' || (attachmentKey !== '' && syncedKeys.has(attachmentKey));

  useEffect(() => {
    setMigrationProgress(null);
    setMigrationResult(null);
    setMigrationError(null);
  }, [attachment?.workspaceId]);

  useEffect(() => {
    if (!attachment?.fileBlob) {
      setBlobUrl(null);
      setTextPreview(null);
      return;
    }

    if (isTextOrXml) {
      setBlobUrl(null);
      let cancelled = false;
      attachment.fileBlob
        .text()
        .then((txt) => {
          if (!cancelled) setTextPreview(txt.slice(0, 60000));
        })
        .catch(() => {
          if (!cancelled) setTextPreview(null);
        });
      return () => {
        cancelled = true;
      };
    }

    setTextPreview(null);
    const url = URL.createObjectURL(attachment.fileBlob);
    setBlobUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [attachment, isTextOrXml]);

  const handleMigrateToCloud = async () => {
    if (!attachment?.workspaceId || migrating) return;
    setMigrating(true);
    setMigrationError(null);
    setMigrationResult(null);
    setMigrationProgress({ current: 0, total: 0, uploaded: 0, skipped: 0, failed: 0 });
    try {
      const result = await migrateLocalAttachmentsToCloud(attachment.workspaceId, (progress) => {
        setMigrationProgress(progress);
      });
      setMigrationResult(result);
      if (result.syncedExpenseIds.includes(attachment.expenseId)) {
        setSyncedKeys((prev) => {
          const next = new Set(prev);
          next.add(attachmentKey);
          return next;
        });
      }
    } catch (err) {
      setMigrationError(
        err instanceof Error ? err.message : 'Migrace příloh do cloudu selhala.'
      );
    } finally {
      setMigrating(false);
    }
  };

  if (!attachment) return null;

  const progressPct =
    migrationProgress && migrationProgress.total > 0
      ? Math.round((migrationProgress.current / migrationProgress.total) * 100)
      : 0;

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-4xl bg-white border border-slate-200 rounded-xl overflow-hidden flex flex-col max-h-[90vh]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-slate-200">
          <div className="min-w-0">
            <div className="flex items-center gap-2 min-w-0 flex-wrap">
              <h3 className="text-sm font-semibold text-slate-900 truncate">
                {attachment.fileName || 'Přiložený doklad'}
              </h3>
              {isCloudSynced ? (
                <span
                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 shrink-0"
                  title="Příloha je zálohovaná v Cloud Storage a dostupná všem členům pracovního prostoru."
                >
                  <Cloud className="w-3 h-3" />
                  sdílené v cloudu
                </span>
              ) : (
                <span
                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-full bg-amber-50 text-amber-800 border border-amber-200 shrink-0"
                  title={
                    attachment.storageError ||
                    'Příloha je uložená pouze v tomto prohlížeči (IndexedDB).'
                  }
                >
                  <CloudOff className="w-3 h-3" />
                  jen v tomto prohlížeči
                </span>
              )}
            </div>
            <p className="text-xs text-slate-500 truncate mt-0.5 tabular-nums">
              {attachment.supplierName || 'Dodavatel'}
              {attachment.documentNumber ? ` · č. ${attachment.documentNumber}` : ''}
              {attachment.fileSize ? ` · ${formatFileSize(attachment.fileSize)}` : ''}
            </p>
            {!isCloudSynced && attachment.storageError && (
              <p className="text-[11px] text-amber-700 mt-1 truncate" title={attachment.storageError}>
                Poslední pokus o nahrání: {attachment.storageError}
              </p>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {!readOnly && onReplaceFile && (
              <>
                <input
                  ref={replaceInputRef}
                  type="file"
                  accept="image/*,.pdf,.isdoc,.xml"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) onReplaceFile(f);
                  }}
                />
                <button
                  type="button"
                  onClick={() => replaceInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg"
                >
                  <Paperclip className="w-3.5 h-3.5" />
                  Nahradit
                </button>
              </>
            )}
            {!readOnly && onDelete && !confirmDelete && (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-red-700 bg-white border border-red-200 hover:bg-red-50 rounded-lg"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Odebrat přílohu
              </button>
            )}
            {!readOnly && onDelete && confirmDelete && (
              <>
                <span className="text-xs text-red-700">Smazat i z cloudu?</span>
                <button
                  type="button"
                  onClick={() => { setConfirmDelete(false); onDelete(); }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-lg"
                >
                  Ano, odebrat
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg"
                >
                  Zrušit
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => downloadExpenseAttachment(attachment)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg"
            >
              <Download className="w-3.5 h-3.5" />
              Stáhnout originál
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-slate-400 hover:text-slate-700 rounded-md"
              title="Zavřít"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="p-4 bg-slate-50 overflow-auto flex-1">
          {isPdf && blobUrl ? (
            <iframe
              src={blobUrl}
              title={attachment.fileName}
              className="w-full h-[64vh] border border-slate-200 rounded-lg bg-white"
            />
          ) : isImage && blobUrl ? (
            <div className="flex items-center justify-center">
              <img
                src={blobUrl}
                alt={attachment.fileName}
                className="max-h-[64vh] max-w-full rounded-lg border border-slate-200 bg-white object-contain"
              />
            </div>
          ) : isTextOrXml && textPreview !== null ? (
            <pre className="w-full max-h-[64vh] overflow-auto p-4 text-xs font-mono text-slate-800 bg-white border border-slate-200 rounded-lg whitespace-pre-wrap break-all">
              {textPreview}
            </pre>
          ) : (
            <div className="py-12 text-center bg-white border border-slate-200 rounded-lg">
              <FileText className="w-8 h-8 text-slate-300 mx-auto" />
              <p className="mt-3 text-sm font-medium text-slate-900">
                Náhled pro tento formát není k dispozici
              </p>
              <p className="mt-1 text-xs text-slate-500">
                Soubor si můžete přímo stáhnout do počítače nebo mobilu.
              </p>
              <button
                type="button"
                onClick={() => downloadExpenseAttachment(attachment)}
                className="mt-4 inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg"
              >
                <Download className="w-3.5 h-3.5" />
                Stáhnout {attachment.fileName}
              </button>
            </div>
          )}
        </div>

        {!readOnly && attachment.workspaceId && (
          <div className="px-5 py-3 border-t border-slate-200 bg-white space-y-2">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <p className="text-xs text-slate-600">
                Sdílení příloh přes Cloud Storage (náklady i příjmové doklady z tohoto prohlížeče).
              </p>
              <button
                type="button"
                onClick={() => void handleMigrateToCloud()}
                disabled={migrating}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-60 disabled:cursor-not-allowed rounded-lg shrink-0"
              >
                {migrating ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    Nahrávám do cloudu…
                  </>
                ) : (
                  <>
                    <CloudUpload className="w-3.5 h-3.5" />
                    Nahrát lokální přílohy do cloudu
                  </>
                )}
              </button>
            </div>

            {migrating && migrationProgress && (
              <div className="space-y-1">
                <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-slate-900 transition-all duration-150"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
                <p className="text-[11px] text-slate-500 tabular-nums truncate">
                  Průběh: {migrationProgress.current} / {migrationProgress.total}
                  {migrationProgress.currentFileName ? ` · ${migrationProgress.currentFileName}` : ''}
                  {` · nahráno ${migrationProgress.uploaded}, přeskočeno ${migrationProgress.skipped}, selhalo ${migrationProgress.failed}`}
                </p>
              </div>
            )}

            {!migrating && migrationResult && (
              <div
                className={`rounded-lg border px-3 py-2 text-xs ${
                  migrationResult.failed > 0
                    ? 'bg-amber-50 border-amber-200 text-amber-900'
                    : 'bg-emerald-50 border-emerald-200 text-emerald-900'
                }`}
              >
                <div className="flex items-center gap-1.5 font-medium tabular-nums">
                  {migrationResult.failed > 0 ? (
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  )}
                  <span>
                    Hotovo: celkem {migrationResult.total}, nahráno {migrationResult.uploaded},
                    přeskočeno {migrationResult.skipped}, selhalo {migrationResult.failed}.
                  </span>
                </div>
                {migrationResult.errors.length > 0 && (
                  <ul className="mt-1 space-y-0.5 text-[11px] text-amber-800 list-disc list-inside">
                    {migrationResult.errors.slice(0, 3).map((e) => (
                      <li key={`${e.kind}:${e.id}`} className="truncate">
                        {e.fileName}: {e.message}
                      </li>
                    ))}
                    {migrationResult.errors.length > 3 && (
                      <li>… a dalších {migrationResult.errors.length - 3} chyb.</li>
                    )}
                  </ul>
                )}
              </div>
            )}

            {!migrating && migrationError && (
              <p className="text-xs text-rose-700 flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                {migrationError}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
