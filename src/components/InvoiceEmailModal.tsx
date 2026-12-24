import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  FileText,
  Loader2,
  Mail,
  Send,
  X,
} from 'lucide-react';
import type { Client, Company, EmailConfigStatus, Invoice } from '../types';
import {
  daysUntilDue,
  downloadTextFile,
  formatCzk,
  formatDateCz,
  getCompanyPalette,
  getDocumentTypeShortLabel,
} from '../lib/format';
import { apiFetch } from '../lib/apiFetch';
import { recordInvoiceEmailAction } from '../lib/firestoreService';

interface InvoiceEmailModalProps {
  invoice: Invoice;
  company: Company | null;
  clients: Client[];
  workspaceId: string;
  isReminder: boolean;
  onClose: () => void;
  onSent: (message: string) => void;
  onError: (message: string) => void;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  return uint8ToBase64(bytes);
}

function buildClientHtmlPreview(invoice: Invoice, company: Company | null, bodyText: string): string {
  const esc = (s: string) =>
    String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  const curr = invoice.currency || 'CZK';
  const docLabel = getDocumentTypeShortLabel(invoice.documentType);
  const bankAcc = invoice.companyBankAccount || company?.bankAccount || '';
  const paragraphs = bodyText
    .split('\n')
    .map((line) => (line.trim() ? `<p style="margin:0 0 8px 0;">${esc(line)}</p>` : '<br/>'))
    .join('');

  return `<!doctype html>
<html lang="cs">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(docLabel)} ${esc(invoice.invoiceNumber)}</title></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f8fafc;color:#0f172a;margin:0;padding:24px;">
  <div style="max-width:620px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
    <div style="background:#0f172a;color:#ffffff;padding:20px 24px;">
      <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.06em;opacity:0.75;">${esc(invoice.companyName)}</div>
      <div style="font-size:20px;font-weight:700;margin-top:4px;">${esc(docLabel)} č. ${esc(invoice.invoiceNumber)}</div>
    </div>
    <div style="padding:24px;">
      <div style="font-size:14px;line-height:1.55;color:#334155;">${paragraphs}</div>
      <div style="margin-top:20px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:16px;">
        <table style="width:100%;border-collapse:collapse;font-size:13px;">
          <tr><td style="padding:4px 0;color:#64748b;">Částka k úhradě</td><td style="padding:4px 0;text-align:right;font-weight:700;font-size:16px;color:#0f172a;">${esc(formatCzk(invoice.totalWithVat, curr))}</td></tr>
          <tr><td style="padding:4px 0;color:#64748b;">Datum splatnosti</td><td style="padding:4px 0;text-align:right;font-weight:600;">${esc(formatDateCz(invoice.dueDate))}</td></tr>
          ${bankAcc ? `<tr><td style="padding:4px 0;color:#64748b;">Číslo účtu</td><td style="padding:4px 0;text-align:right;font-family:monospace;font-weight:600;">${esc(bankAcc)}</td></tr>` : ''}
          ${invoice.variableSymbol ? `<tr><td style="padding:4px 0;color:#64748b;">Variabilní symbol</td><td style="padding:4px 0;text-align:right;font-family:monospace;font-weight:600;">${esc(invoice.variableSymbol)}</td></tr>` : ''}
        </table>
      </div>
      <p style="margin-top:20px;font-size:11px;color:#94a3b8;">Faktura v PDF a elektronickém formátu ISDOC je přiložena k tomuto e-mailu.</p>
    </div>
  </div>
</body>
</html>`;
}

export function InvoiceEmailModal({
  invoice,
  company,
  clients,
  workspaceId,
  isReminder,
  onClose,
  onSent,
  onError,
}: InvoiceEmailModalProps) {
  const palette = getCompanyPalette(company?.accentIndex);
  const matchedClient = clients.find(
    (c) => c.id === invoice.clientId || (invoice.clientIco && c.ico === invoice.clientIco)
  );
  const curr = invoice.currency || 'CZK';
  const docLabel = getDocumentTypeShortLabel(invoice.documentType);
  const bankAcc = invoice.companyBankAccount || company?.bankAccount || '';
  const diff = daysUntilDue(invoice.dueDate);
  const overdueDays = diff !== null && diff < 0 ? Math.abs(diff) : 0;
  const reminderNum = (invoice.reminderCount || 0) + 1;

  const defaultSubject = isReminder
    ? `${reminderNum}. upomínka – neuhrazená faktura č. ${invoice.invoiceNumber} (${invoice.companyName})`
    : `${docLabel} č. ${invoice.invoiceNumber} – ${invoice.companyName}`;

  const defaultBody = (
    isReminder
      ? [
          'Dobrý den,',
          '',
          `dovolujeme si Vám připomenout neuhrazenou fakturu č. ${invoice.invoiceNumber}, která je ${overdueDays} dní po datu splatnosti (${formatDateCz(invoice.dueDate)}).`,
          '',
          `Částka k úhradě: ${formatCzk(Math.max(0, invoice.totalWithVat - invoice.paidAmount) || invoice.totalWithVat, curr)}`,
          `Číslo účtu: ${bankAcc || 'viz doklad'}`,
          `Variabilní symbol: ${invoice.variableSymbol || invoice.invoiceNumber}`,
          '',
          'Pokud jste platbu již odeslali, považujte prosím tento e-mail za bezpředmětný.',
          '',
          'S pozdravem,',
          invoice.companyName,
        ]
      : [
          'Dobrý den,',
          '',
          `v příloze zasíláme doklad ${docLabel.toLowerCase()} č. ${invoice.invoiceNumber} ze dne ${formatDateCz(invoice.issueDate)}.`,
          '',
          `Celková částka: ${formatCzk(invoice.totalWithVat, curr)}`,
          invoice.documentType === 'QUOTE'
            ? `Platnost nabídky do: ${formatDateCz(invoice.dueDate)}`
            : `Datum splatnosti: ${formatDateCz(invoice.dueDate)}`,
          ...(invoice.documentType !== 'QUOTE' && invoice.documentType !== 'CREDIT_NOTE'
            ? [
                `Číslo účtu: ${bankAcc || 'viz doklad'}`,
                `Variabilní symbol: ${invoice.variableSymbol || invoice.invoiceNumber}`,
              ]
            : []),
          '',
          'S pozdravem,',
          invoice.companyName,
        ]
  ).join('\n');

  const [to, setTo] = useState(invoice.clientEmail || matchedClient?.email || '');
  const [subject, setSubject] = useState(defaultSubject);
  const [body, setBody] = useState(defaultBody);
  const [attachPdf, setAttachPdf] = useState(true);
  const [attachIsdoc, setAttachIsdoc] = useState(invoice.documentType !== 'QUOTE');
  const [sending, setSending] = useState(false);
  const [config, setConfig] = useState<EmailConfigStatus | null>(null);

  useEffect(() => {
    let active = true;
    apiFetch('/api/send-email')
      .then((r) => r.json())
      .then((data) => {
        if (active) setConfig(data as EmailConfigStatus);
      })
      .catch(() => {
        if (active) setConfig({ configured: false, provider: 'NONE', fromAddress: '' });
      });
    return () => {
      active = false;
    };
  }, []);

  const handleDirectSend = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanTo = to.trim();
    if (!cleanTo || !cleanTo.includes('@')) {
      onError('Zadejte platnou e-mailovou adresu příjemce.');
      return;
    }

    setSending(true);
    try {
      const attachments: Array<{ filename: string; contentBase64: string; contentType: string }> =
        [];

      if (attachPdf && company) {
        const { generateInvoicePdfBytes } = await import('../lib/pdfExport');
        const pdfBytes = await generateInvoicePdfBytes(invoice, company, palette);
        attachments.push({
          filename: `${invoice.invoiceNumber}.pdf`,
          contentBase64: uint8ToBase64(pdfBytes),
          contentType: 'application/pdf',
        });
      }

      if (attachIsdoc && company) {
        const { generateIsdocXml } = await import('../lib/isdocAndTaxXml');
        const xml = generateIsdocXml(invoice, company);
        attachments.push({
          filename: `${invoice.invoiceNumber}.isdoc`,
          contentBase64: utf8ToBase64(xml),
          contentType: 'application/xml',
        });
      }

      const html = buildClientHtmlPreview(invoice, company, body);

      const res = await apiFetch('/api/send-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: cleanTo,
          replyTo: company?.email || '',
          subject: subject.trim(),
          text: body,
          html,
          attachments,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Odeslání e-mailu ze serveru selhalo.');
      }

      if (workspaceId) {
        await recordInvoiceEmailAction(workspaceId, invoice, isReminder);
      }

      onSent(
        isReminder
          ? `${reminderNum}. upomínka byla odeslána na ${cleanTo} (${attachments.length} příloh).`
          : `Doklad ${invoice.invoiceNumber} byl odeslán na ${cleanTo} (${attachments.length} příloh).`
      );
      onClose();
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Odeslání e-mailu selhalo.');
    } finally {
      setSending(false);
    }
  };

  const handleFallbackMailto = async () => {
    try {
      if (attachPdf && company) {
        const { downloadPdfBytes, generateInvoicePdfBytes } = await import('../lib/pdfExport');
        downloadPdfBytes(
          await generateInvoicePdfBytes(invoice, company, palette),
          `${invoice.invoiceNumber}.pdf`
        );
      }
      if (attachIsdoc && company) {
        const { generateIsdocXml } = await import('../lib/isdocAndTaxXml');
        downloadTextFile(
          generateIsdocXml(invoice, company),
          `${invoice.invoiceNumber}.isdoc`,
          'application/xml;charset=utf-8'
        );
      }
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(`${subject}\n\n${body}`);
      }
    } catch {
      // Continue opening mailto
    }

    const mailtoUrl = `mailto:${encodeURIComponent(to.trim())}?subject=${encodeURIComponent(
      subject
    )}&body=${encodeURIComponent(body)}`;
    const link = document.createElement('a');
    link.href = mailtoUrl;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    if (workspaceId) {
      await recordInvoiceEmailAction(workspaceId, invoice, isReminder);
    }

    onSent(
      `E-mail otevřen v poštovním klientu${attachPdf || attachIsdoc ? ' a přílohy staženy do počítače' : ''}.`
    );
    onClose();
  };

  const handleDownloadClientHtml = () => {
    const html = buildClientHtmlPreview(invoice, company, body);
    downloadTextFile(html, `nahled_${invoice.invoiceNumber}.html`, 'text/html;charset=utf-8');
    onSent(`Klientský online přehled (HTML) pro ${invoice.invoiceNumber} byl stažen.`);
  };

  const handleCopyText = async () => {
    try {
      await navigator.clipboard.writeText(`${subject}\n\n${body}`);
      onSent('Text e-mailu byl zkopírován do schránky.');
    } catch {
      onError('Kopírování do schránky není v tomto prohlížeči povoleno.');
    }
  };

  return (
    <div className="no-print fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4 overflow-y-auto">
      <form
        onSubmit={handleDirectSend}
        className="w-full max-w-xl bg-white border border-slate-200 rounded-xl p-6 space-y-4 my-8"
      >
        <div className="flex items-start justify-between gap-3 border-b border-slate-100 pb-3">
          <div>
            <h3 className="text-base font-semibold text-slate-900 flex items-center gap-2">
              <Mail className="w-4 h-4 text-slate-700" />
              {isReminder
                ? `Odeslat ${reminderNum}. upomínku (${invoice.invoiceNumber})`
                : `Odeslat doklad ${invoice.invoiceNumber} e-mailem`}
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              {invoice.clientName} · {formatCzk(invoice.totalWithVat, curr)}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-700"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Mail server status notice */}
        {config && config.configured ? (
          <div className="bg-emerald-50 border border-emerald-200 rounded-lg px-3.5 py-2.5 text-xs text-emerald-900 flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
            <span>
              Přímé odesílání aktivní ({config.provider === 'RESEND' ? 'Resend API' : 'SMTP'} ·
              odesílatel <span className="font-mono">{config.fromAddress}</span>).
            </span>
          </div>
        ) : (
          <div className="bg-slate-50 border border-slate-200 rounded-lg px-3.5 py-2.5 text-xs text-slate-700 leading-relaxed">
            <p className="font-medium text-slate-900">
              Přímé odesílání ze serveru čeká na SMTP / Resend nastavení
            </p>
            <p className="mt-0.5 text-slate-600">
              Pro odeslání na 1 kliknutí nastavte v prostředí serveru (Vercel / .env){' '}
              <span className="font-mono">RESEND_API_KEY</span> nebo{' '}
              <span className="font-mono">SMTP_HOST/USER/PASS</span>. Do té doby můžete použít
              tlačítko <strong>Otevřít v poště + stáhnout přílohy</strong> níže.
            </p>
          </div>
        )}

        <div className="space-y-3">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Příjemce (e-mail klienta) *
            </label>
            <input
              type="email"
              required
              value={to}
              onChange={(e) => setTo(e.target.value)}
              placeholder="fakturace@klient.cz"
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Předmět *</label>
            <input
              type="text"
              required
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
            />
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="block text-xs font-medium text-slate-700">Text zprávy</label>
              <button
                type="button"
                onClick={handleCopyText}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 hover:text-slate-900"
              >
                <Copy className="w-3 h-3" />
                Kopírovat text
              </button>
            </div>
            <textarea
              rows={7}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              className="w-full px-3 py-2 text-xs font-sans leading-relaxed border border-slate-200 rounded-lg"
            />
          </div>

          <div className="flex flex-wrap items-center gap-4 pt-1">
            <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={attachPdf}
                onChange={(e) => setAttachPdf(e.target.checked)}
                className="rounded border-slate-300"
              />
              <FileText className="w-3.5 h-3.5 text-slate-500" />
              Přiložit PDF ({invoice.invoiceNumber}.pdf)
            </label>
            <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={attachIsdoc}
                onChange={(e) => setAttachIsdoc(e.target.checked)}
                className="rounded border-slate-300"
              />
              <FileCode2 className="w-3.5 h-3.5 text-slate-500" />
              Přiložit ISDOC ({invoice.invoiceNumber}.isdoc)
            </label>
          </div>
        </div>

        <div className="pt-3 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={handleDownloadClientHtml}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-600 hover:text-slate-900 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-lg"
          >
            <Download className="w-3.5 h-3.5" />
            HTML náhled pro klienta
          </button>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleFallbackMailto}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              Otevřít v poště + stáhnout přílohy
            </button>
            {config?.configured && (
              <button
                type="submit"
                disabled={sending}
                style={{ backgroundColor: palette.primary }}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white rounded-lg hover:opacity-95 disabled:opacity-60"
              >
                {sending ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Send className="w-3.5 h-3.5" />
                )}
                Odeslat přímo e-mailem
              </button>
            )}
          </div>
        </div>
      </form>
    </div>
  );
}
