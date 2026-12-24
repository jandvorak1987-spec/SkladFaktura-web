import nodemailer from 'nodemailer';

const EMAIL_REGEX = /^[^\s@<>()[\],;:"\\]+@[^\s@<>()[\],;:"\\]+\.[^\s@<>()[\],;:"\\]{2,}$/;
// Zadání 1a: přílohy celkem max 15 MB. Stávající 6 MB je přísnější (a Vercel stejně
// omezuje tělo požadavku na ~4,5 MB), proto zůstává.
export const MAX_TOTAL_ATTACHMENT_BYTES = 6 * 1024 * 1024; // 6 MB
export const MAX_RECIPIENTS = 10;
const MAX_ATTACHMENTS = 4;

/**
 * Rozparsuje příjemce (řetězec oddělený čárkou/středníkem nebo pole).
 * Vrací { recipients } nebo { error }.
 */
export function parseRecipients(raw) {
  const list = (Array.isArray(raw) ? raw : String(raw || '').split(/[,;]/))
    .map((r) => String(r || '').trim())
    .filter(Boolean);
  if (list.length === 0) return { error: 'Zadejte platnou e-mailovou adresu příjemce.' };
  if (list.length > MAX_RECIPIENTS) {
    return { error: `E-mail lze odeslat nejvýše ${MAX_RECIPIENTS} příjemcům najednou.` };
  }
  for (const r of list) {
    if (!EMAIL_REGEX.test(r) || hasHeaderInjection(r)) {
      return { error: 'Zadejte platnou e-mailovou adresu příjemce.' };
    }
  }
  return { recipients: Array.from(new Set(list)) };
}

function hasHeaderInjection(str) {
  return /[\r\n]/.test(String(str || ''));
}

function sanitizeFileName(name) {
  return (
    String(name || 'priloha.pdf')
      .replace(/[/\\:*?"<>|\r\n]+/g, '_')
      .slice(0, 120) || 'priloha.pdf'
  );
}

export function getEmailConfigStatus() {
  const resendKey = String(process.env.RESEND_API_KEY || '').trim();
  const smtpHost = String(process.env.SMTP_HOST || '').trim();
  const smtpUser = String(process.env.SMTP_USER || '').trim();
  const smtpPass = String(process.env.SMTP_PASS || '').trim();
  const fromAddress = String(process.env.SMTP_FROM || smtpUser || '').trim();

  if (resendKey && fromAddress) {
    return { configured: true, provider: 'RESEND', fromAddress };
  }
  if (smtpHost && smtpUser && smtpPass) {
    return { configured: true, provider: 'SMTP', fromAddress: fromAddress || smtpUser };
  }
  return { configured: false, provider: 'NONE', fromAddress: '' };
}

export async function handleSendEmailRequest(req, res) {
  if (req.method === 'GET') {
    res.json(getEmailConfigStatus());
    return;
  }

  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Metoda není povolena.' });
    return;
  }

  const config = getEmailConfigStatus();
  if (!config.configured) {
    res.status(400).json({
      code: 'EMAIL_NOT_CONFIGURED',
      error:
        'Přímé odesílání e-mailů ze serveru zatím není nakonfigurováno. Kontaktujte prosím správce.',
    });
    return;
  }

  const parsedTo = parseRecipients(req.body?.to);
  const replyTo = String(req.body?.replyTo || '').trim();
  const subject = String(req.body?.subject || '').trim();
  const text = String(req.body?.text || '').trim();
  const html = String(req.body?.html || '').trim();
  const rawAttachments = Array.isArray(req.body?.attachments) ? req.body.attachments : [];

  if (parsedTo.error) {
    res.status(400).json({ error: parsedTo.error });
    return;
  }
  const recipients = parsedTo.recipients;
  if (replyTo && (!EMAIL_REGEX.test(replyTo) || hasHeaderInjection(replyTo))) {
    res.status(400).json({ error: 'Neplatná e-mailová adresa pro odpověď (Reply-To).' });
    return;
  }
  if (!subject || subject.length > 240 || hasHeaderInjection(subject)) {
    res.status(400).json({ error: 'Zadejte platný předmět e-mailu.' });
    return;
  }
  if (!text && !html) {
    res.status(400).json({ error: 'Text e-mailu nesmí být prázdný.' });
    return;
  }

  if (rawAttachments.length > MAX_ATTACHMENTS) {
    res.status(400).json({ error: `E-mail může mít nejvýše ${MAX_ATTACHMENTS} přílohy.` });
    return;
  }

  let totalBytes = 0;
  const attachments = [];
  for (const att of rawAttachments) {
    const contentBase64 = String(att?.contentBase64 || '').trim();
    if (!contentBase64) continue;
    const approxBytes = Math.ceil((contentBase64.length * 3) / 4);
    totalBytes += approxBytes;
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      res.status(400).json({ error: 'Přílohy překračují maximální velikost 6 MB.' });
      return;
    }
    attachments.push({
      filename: sanitizeFileName(att?.filename),
      contentBase64,
      contentType: String(att?.contentType || 'application/octet-stream').slice(0, 80),
    });
  }

  try {
    if (config.provider === 'RESEND') {
      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: config.fromAddress,
          to: recipients,
          ...(replyTo ? { reply_to: replyTo } : {}),
          subject,
          text: text || undefined,
          html: html || undefined,
          attachments: attachments.map((a) => ({
            filename: a.filename,
            content: a.contentBase64,
          })),
        }),
        signal: AbortSignal.timeout(15000),
      });

      const payload = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        console.error('send-email: Resend vrátil chybu', resp.status, payload?.name || '');
        res.status(502).json({ error: 'Odeslání e-mailu selhalo. Zkuste to prosím znovu.' });
        return;
      }

      res.json({ ok: true, provider: 'RESEND', messageId: payload?.id || '' });
      return;
    }

    // SMTP via nodemailer
    const port = Number(process.env.SMTP_PORT || 587);
    const secure =
      String(process.env.SMTP_SECURE || '').toLowerCase() === 'true' || port === 465;

    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
      connectionTimeout: 12000,
      socketTimeout: 15000,
    });

    const info = await transporter.sendMail({
      from: config.fromAddress,
      to: recipients.join(', '),
      ...(replyTo ? { replyTo } : {}),
      subject,
      text: text || undefined,
      html: html || undefined,
      attachments: attachments.map((a) => ({
        filename: a.filename,
        content: Buffer.from(a.contentBase64, 'base64'),
        contentType: a.contentType,
      })),
    });

    res.json({ ok: true, provider: 'SMTP', messageId: info.messageId || '' });
  } catch (err) {
    console.error('send-email selhal:', err instanceof Error ? err.name : err);
    res.status(502).json({ error: 'Odeslání e-mailu selhalo. Zkuste to prosím znovu.' });
  }
}
