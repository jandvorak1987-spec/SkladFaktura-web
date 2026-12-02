import nodemailer from 'nodemailer';

const EMAIL_REGEX = /^[^\s@<>()[\],;:"\\]+@[^\s@<>()[\],;:"\\]+\.[^\s@<>()[\],;:"\\]{2,}$/;
const MAX_TOTAL_ATTACHMENT_BYTES = 6 * 1024 * 1024; // 6 MB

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
        'Přímé odesílání e-mailů ze serveru zatím není nakonfigurováno (nastavte SMTP_HOST/SMTP_USER/SMTP_PASS nebo RESEND_API_KEY v Environment Variables).',
    });
    return;
  }

  const to = String(req.body?.to || '').trim();
  const replyTo = String(req.body?.replyTo || '').trim();
  const subject = String(req.body?.subject || '').trim();
  const text = String(req.body?.text || '').trim();
  const html = String(req.body?.html || '').trim();
  const rawAttachments = Array.isArray(req.body?.attachments) ? req.body.attachments : [];

  if (!to || !EMAIL_REGEX.test(to) || hasHeaderInjection(to)) {
    res.status(400).json({ error: 'Zadejte platnou e-mailovou adresu příjemce.' });
    return;
  }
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

  let totalBytes = 0;
  const attachments = [];
  for (const att of rawAttachments.slice(0, 4)) {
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
          to: [to],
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
        res.status(resp.status).json({
          error: payload?.message || `Odeslání přes Resend selhalo (HTTP ${resp.status}).`,
        });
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
      to,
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
    const msg = err instanceof Error ? err.message : 'neznámá chyba';
    res.status(502).json({ error: `Odeslání e-mailu selhalo: ${msg}` });
  }
}
