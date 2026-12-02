import React, { useEffect, useRef, useState } from 'react';
import { Download, FileText, Paperclip, X } from 'lucide-react';
import {
  downloadExpenseAttachment,
  formatFileSize,
  type ArchivedExpenseAttachment,
} from '../lib/expenseArchive';

interface ExpenseAttachmentModalProps {
  attachment: ArchivedExpenseAttachment | null;
  onClose: () => void;
  onReplaceFile?: (file: File) => void;
  readOnly?: boolean;
}

export function ExpenseAttachmentModal({
  attachment,
  onClose,
  onReplaceFile,
  readOnly = false,
}: ExpenseAttachmentModalProps) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [textPreview, setTextPreview] = useState<string | null>(null);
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

  if (!attachment) return null;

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
            <h3 className="text-sm font-semibold text-slate-900 truncate">
              {attachment.fileName || 'Přiložený doklad'}
            </h3>
            <p className="text-xs text-slate-500 truncate mt-0.5 tabular-nums">
              {attachment.supplierName || 'Dodavatel'}
              {attachment.documentNumber ? ` · č. ${attachment.documentNumber}` : ''}
              {attachment.fileSize ? ` · ${formatFileSize(attachment.fileSize)}` : ''}
            </p>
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
              className="w-full h-[68vh] border border-slate-200 rounded-lg bg-white"
            />
          ) : isImage && blobUrl ? (
            <div className="flex items-center justify-center">
              <img
                src={blobUrl}
                alt={attachment.fileName}
                className="max-h-[68vh] max-w-full rounded-lg border border-slate-200 bg-white object-contain"
              />
            </div>
          ) : isTextOrXml && textPreview !== null ? (
            <pre className="w-full max-h-[68vh] overflow-auto p-4 text-xs font-mono text-slate-800 bg-white border border-slate-200 rounded-lg whitespace-pre-wrap break-all">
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
      </div>
    </div>
  );
}
