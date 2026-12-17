import crypto from 'crypto';
import net from 'net';
import tls from 'tls';

let cachedTransporter = null;

const stripWrappingQuotes = (val) =>
  String(val || '')
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .trim();

const parseFromAddress = (rawFrom, fallbackEmail = 'onboarding@resend.dev') => {
  const cleaned = stripWrappingQuotes(rawFrom);
  if (!cleaned) {
    return { name: 'Drift Drop', email: fallbackEmail, formatted: `Drift Drop <${fallbackEmail}>` };
  }

  const bracketMatch = cleaned.match(/^(.*?)\s*<([^>]+)>$/);
  if (bracketMatch) {
    const email = bracketMatch[2].trim();
    const name = stripWrappingQuotes(bracketMatch[1]) || 'Drift Drop';
    return { name, email, formatted: `${name} <${email}>` };
  }

  const bareEmailMatch = cleaned.match(/([^\s<>]+@[^\s<>]+\.[^\s<>]+)/);
  if (bareEmailMatch) {
    const email = bareEmailMatch[1].trim();
    const name = stripWrappingQuotes(cleaned.replace(email, '').replace(/[<>]/g, '')) || 'Drift Drop';
    return { name, email, formatted: `${name} <${email}>` };
  }

  return { name: 'Drift Drop', email: cleaned, formatted: cleaned };
};

const normalizeSmtpPass = (host, rawPass) => {
  const trimmed = stripWrappingQuotes(rawPass);
  if (host.toLowerCase().includes('gmail')) {
    return trimmed.replace(/\s+/g, '');
  }
  return trimmed;
};

const getNodemailerTransporter = async () => {
  if (cachedTransporter) return cachedTransporter;

  const host = stripWrappingQuotes(process.env.SMTP_HOST);
  const user = stripWrappingQuotes(process.env.SMTP_USER);
  const pass = normalizeSmtpPass(host, process.env.SMTP_PASS);
  const port = Number(process.env.SMTP_PORT || 587);
  const secure = String(process.env.SMTP_SECURE || 'false').toLowerCase() === 'true' || port === 465;

  if (!host || !user || !pass) {
    return null;
  }

  try {
    const mod = await import('nodemailer');
    const nodemailer = mod.default || mod;
    cachedTransporter = nodemailer.createTransport({
      host,
      port,
      secure,
      auth: { user, pass },
    });
    return cachedTransporter;
  } catch {
    return null;
  }
};

const sendViaResendApi = async ({ apiKey, sender, to, subject, text, html }) => {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: sender.formatted,
      to: [to],
      subject,
      text,
      html,
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Resend API error (${res.status}): ${errText.slice(0, 240)}`);
  }
};

const sendViaBrevoApi = async ({ apiKey, sender, to, subject, text, html }) => {
  if (!sender.email || !sender.email.includes('@')) {
    throw new Error('EMAIL_FROM must include a valid verified sender email address for Brevo');
  }

  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': apiKey,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      sender: { name: sender.name, email: sender.email },
      to: [{ email: to }],
      subject,
      textContent: text,
      htmlContent: html,
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Brevo API error (${res.status}): ${errText.slice(0, 240)}`);
  }
};

/**
 * Zero-dependency RFC 5321 / 5322 SMTP client supporting implicit TLS (465),
 * STARTTLS (587), AUTH PLAIN, and AUTH LOGIN.
 */
export const sendRawSmtpMail = ({ host, port, secure, user, pass, from, to, subject, text, html }) =>
  new Promise((resolve, reject) => {
    const useImplicitTls = Boolean(secure) || Number(port) === 465;
    let socket = useImplicitTls
      ? tls.connect({ host, port: Number(port), servername: host })
      : net.connect({ host, port: Number(port) });

    let buffer = '';
    const queue = [];
    let current = null;
    let multiLines = [];
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      while (queue.length > 0) {
        const pending = queue.shift();
        pending.rej(err);
      }
      if (current) {
        const active = current;
        current = null;
        active.rej(err);
      }
      socket.destroy();
      reject(err);
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      socket.end();
      resolve();
    };

    const sendCommand = (cmd, expectedPrefix) =>
      new Promise((res, rej) => {
        if (settled) {
          rej(new Error('SMTP socket closed'));
          return;
        }
        queue.push({ expectedPrefix, res, rej });
        if (cmd !== null) {
          socket.write(`${cmd}\r\n`);
        }
      });

    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (!line) continue;
        if (line.length >= 4 && line[3] === '-') {
          multiLines.push(line);
          continue;
        }

        const collected = [...multiLines, line];
        multiLines = [];

        if (!current) {
          current = queue.shift();
        }
        if (!current) continue;

        const handler = current;
        current = null;
        if (line.startsWith(handler.expectedPrefix)) {
          handler.res(collected);
        } else {
          handler.rej(new Error(`SMTP error: ${line}`));
        }
      }
    };

    const onTimeout = () => fail(new Error('SMTP connection timed out'));

    const attachSocketListeners = (sock) => {
      sock.setTimeout(15000);
      sock.on('timeout', onTimeout);
      sock.on('data', onData);
      sock.on('error', fail);
    };

    const detachSocketListeners = (sock) => {
      sock.setTimeout(0);
      sock.removeListener('timeout', onTimeout);
      sock.removeListener('data', onData);
      sock.removeListener('error', fail);
    };

    attachSocketListeners(socket);

    (async () => {
      try {
        await sendCommand(null, '220');
        let ehloResp = await sendCommand('EHLO driftdrop.local', '250');

        if (!useImplicitTls && Number(port) !== 25) {
          const supportsStartTls = ehloResp.some((l) => l.toUpperCase().includes('STARTTLS'));
          if (supportsStartTls) {
            await sendCommand('STARTTLS', '220');
            const plainSocket = socket;
            detachSocketListeners(plainSocket);

            socket = await new Promise((tlsRes, tlsRej) => {
              const tlsSock = tls.connect({ socket: plainSocket, servername: host }, () => {
                tlsSock.removeListener('error', onEarlyError);
                tlsRes(tlsSock);
              });
              const onEarlyError = (err) => tlsRej(err);
              tlsSock.once('error', onEarlyError);
            });

            buffer = '';
            multiLines = [];
            attachSocketListeners(socket);
            ehloResp = await sendCommand('EHLO driftdrop.local', '250');
          }
        }

        const ehloCapabilities = ehloResp.join(' ').toUpperCase();
        const prefersLogin =
          ehloCapabilities.includes('AUTH') &&
          ehloCapabilities.includes('LOGIN') &&
          !ehloCapabilities.includes('PLAIN');

        if (prefersLogin) {
          await sendCommand('AUTH LOGIN', '334');
          await sendCommand(Buffer.from(user, 'utf8').toString('base64'), '334');
          await sendCommand(Buffer.from(pass, 'utf8').toString('base64'), '235');
        } else {
          try {
            const authToken = Buffer.from(`\0${user}\0${pass}`, 'utf8').toString('base64');
            await sendCommand(`AUTH PLAIN ${authToken}`, '235');
          } catch {
            await sendCommand('AUTH LOGIN', '334');
            await sendCommand(Buffer.from(user, 'utf8').toString('base64'), '334');
            await sendCommand(Buffer.from(pass, 'utf8').toString('base64'), '235');
          }
        }

        const envelopeFrom = (from.match(/<([^>]+)>/)?.[1] || from).trim();
        await sendCommand(`MAIL FROM:<${envelopeFrom}>`, '250');
        await sendCommand(`RCPT TO:<${to}>`, '250');
        await sendCommand('DATA', '354');

        const boundary = `----driftdrop-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
        const msgIdDomain = envelopeFrom.split('@')[1] || 'driftdrop.local';
        const messageLines = [
          `Date: ${new Date().toUTCString()}`,
          `Message-ID: <${crypto.randomUUID()}@${msgIdDomain}>`,
          `From: ${from}`,
          `To: ${to}`,
          `Subject: ${subject}`,
          'MIME-Version: 1.0',
          `Content-Type: multipart/alternative; boundary="${boundary}"`,
          '',
          `--${boundary}`,
          'Content-Type: text/plain; charset=utf-8',
          '',
          ...text.split(/\r?\n/),
          `--${boundary}`,
          'Content-Type: text/html; charset=utf-8',
          '',
          ...html.split(/\r?\n/),
          `--${boundary}--`,
        ];

        const stuffedBody = messageLines
          .map((l) => (l.startsWith('.') ? `.${l}` : l))
          .join('\r\n');

        await sendCommand(`${stuffedBody}\r\n.`, '250');
        await sendCommand('QUIT', '221').catch(() => {});
        finish();
      } catch (err) {
        fail(err);
      }
    })();
  });

export const sendVerificationOtpEmail = async ({ to, username, otp }) => {
  const resendApiKey = stripWrappingQuotes(process.env.RESEND_API_KEY);
  const brevoApiKey = stripWrappingQuotes(process.env.BREVO_API_KEY);
  const host = stripWrappingQuotes(process.env.SMTP_HOST);
  const user = stripWrappingQuotes(process.env.SMTP_USER);
  const pass = normalizeSmtpPass(host, process.env.SMTP_PASS);
  const port = Number(process.env.SMTP_PORT || 587);
  const secure = String(process.env.SMTP_SECURE || 'false').toLowerCase() === 'true' || port === 465;

  const parsedSender = parseFromAddress(
    process.env.EMAIL_FROM || user,
    'onboarding@resend.dev'
  );

  const subject = 'Drift Drop — Verify your email address';
  const text = [
    `Hello @${username},`,
    '',
    `Your Drift Drop verification code is: ${otp}`,
    '',
    'This code expires in 10 minutes. If you did not create an account, ignore this email.',
  ].join('\n');
  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background:#000000; color:#ffffff; padding:32px; border-radius:12px; max-width:460px; margin:0 auto; border:1px solid #262626;">
      <h2 style="margin:0 0 8px; font-size:18px; color:#ffffff;">Drift Drop Verification</h2>
      <p style="margin:0 0 20px; font-size:14px; color:#a3a3a3;">Hello @${username}, enter this 6-digit code to verify your workspace email:</p>
      <div style="background:#0a0a0a; border:1px solid #333333; border-radius:8px; padding:16px; text-align:center; font-family:monospace; font-size:28px; font-weight:700; letter-spacing:8px; color:#ffffff;">
        ${otp}
      </div>
      <p style="margin:20px 0 0; font-size:12px; color:#737373;">Code expires in 10 minutes. Never share this code with anyone.</p>
    </div>
  `;

  try {
    if (resendApiKey) {
      await sendViaResendApi({ apiKey: resendApiKey, sender: parsedSender, to, subject, text, html });
      return { delivered: true, devFallback: false, deliveryMode: 'http-api' };
    }

    if (brevoApiKey) {
      await sendViaBrevoApi({ apiKey: brevoApiKey, sender: parsedSender, to, subject, text, html });
      return { delivered: true, devFallback: false, deliveryMode: 'http-api' };
    }

    if (!host || !user || !pass) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error(
          'Email provider is not configured. Set RESEND_API_KEY, BREVO_API_KEY, or SMTP_* env variables.'
        );
      }
      console.info(
        `\n================ [DRIFT DROP DEV OTP] ================\nRecipient: ${to}\nCode: ${otp}\n(Configure BREVO_API_KEY / RESEND_API_KEY / SMTP_* in server/.env to send real emails)\n======================================================\n`
      );
      return { delivered: false, devFallback: true, deliveryMode: 'dev-console' };
    }

    const transporter = await getNodemailerTransporter();
    if (transporter) {
      await transporter.sendMail({
        from: parsedSender.formatted,
        to,
        subject,
        text,
        html,
      });
      return { delivered: true, devFallback: false, deliveryMode: 'smtp' };
    }

    await sendRawSmtpMail({
      host,
      port,
      secure,
      user,
      pass,
      from: parsedSender.formatted,
      to,
      subject,
      text,
      html,
    });

    return { delivered: true, devFallback: false, deliveryMode: 'smtp' };
  } catch (err) {
    console.error(`[EMAIL DELIVERY FAILED] ${to}: ${err.message}`);
    const deliveryErr = new Error(
      'Unable to send verification email right now. Please verify your email address or server mail settings.'
    );
    deliveryErr.statusCode = 400;
    throw deliveryErr;
  }
};
