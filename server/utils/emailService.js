import net from 'net';
import tls from 'tls';

let cachedTransporter = null;

const getNodemailerTransporter = async () => {
  if (cachedTransporter) return cachedTransporter;

  const host = (process.env.SMTP_HOST || '').trim();
  const user = (process.env.SMTP_USER || '').trim();
  const pass = (process.env.SMTP_PASS || '').trim();
  const port = Number(process.env.SMTP_PORT || 587);
  const secure = String(process.env.SMTP_SECURE || 'false').toLowerCase() === 'true';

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

/**
 * Lightweight zero-dependency SMTP client over Node tls/net used when nodemailer
 * is not present in node_modules, supporting implicit TLS (465) and STARTTLS (587).
 */
const sendRawSmtpMail = ({ host, port, secure, user, pass, from, to, subject, text, html }) =>
  new Promise((resolve, reject) => {
    let socket = secure
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port });

    let buffer = '';
    const queue = [];
    let current = null;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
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
        // Multi-line SMTP responses have '-' at index 3; final line has space ' '
        if (line.length >= 4 && line[3] === '-') {
          continue;
        }
        if (!current) {
          current = queue.shift();
        }
        if (!current) continue;

        const handler = current;
        current = null;
        if (line.startsWith(handler.expectedPrefix)) {
          handler.res(line);
        } else {
          handler.rej(new Error(`SMTP error: ${line}`));
        }
      }
    };

    const attachSocketListeners = (sock) => {
      sock.setTimeout(15000, () => fail(new Error('SMTP connection timed out')));
      sock.on('data', onData);
      sock.on('error', fail);
    };

    attachSocketListeners(socket);

    (async () => {
      try {
        await sendCommand(null, '220');
        await sendCommand(`EHLO driftdrop.local`, '250');

        if (!secure && port !== 25) {
          await sendCommand('STARTTLS', '220');
          socket.removeAllListeners('data');
          socket.removeAllListeners('error');
          socket = tls.connect({ socket, servername: host });
          attachSocketListeners(socket);
          await sendCommand(`EHLO driftdrop.local`, '250');
        }

        const authToken = Buffer.from(`\0${user}\0${pass}`).toString('base64');
        await sendCommand(`AUTH PLAIN ${authToken}`, '235');

        const envelopeFrom = (from.match(/<([^>]+)>/)?.[1] || from).trim();
        await sendCommand(`MAIL FROM:<${envelopeFrom}>`, '250');
        await sendCommand(`RCPT TO:<${to}>`, '250');
        await sendCommand('DATA', '354');

        const boundary = `----driftdrop-${Date.now()}`;
        const rawBody = [
          `From: ${from}`,
          `To: ${to}`,
          `Subject: ${subject}`,
          'MIME-Version: 1.0',
          `Content-Type: multipart/alternative; boundary="${boundary}"`,
          '',
          `--${boundary}`,
          'Content-Type: text/plain; charset=utf-8',
          '',
          text,
          `--${boundary}`,
          'Content-Type: text/html; charset=utf-8',
          '',
          html,
          `--${boundary}--`,
          '.',
        ].join('\r\n');

        await sendCommand(rawBody, '250');
        await sendCommand('QUIT', '221').catch(() => {});
        finish();
      } catch (err) {
        fail(err);
      }
    })();
  });

export const sendVerificationOtpEmail = async ({ to, username, otp }) => {
  const host = (process.env.SMTP_HOST || '').trim();
  const user = (process.env.SMTP_USER || '').trim();
  const pass = (process.env.SMTP_PASS || '').trim();
  const port = Number(process.env.SMTP_PORT || 587);
  const secure = String(process.env.SMTP_SECURE || 'false').toLowerCase() === 'true';
  const fromAddress = (process.env.EMAIL_FROM || user || 'no-reply@driftdrop.local').trim();

  if (!host || !user || !pass) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('Email service is not configured for production verification.');
    }
    console.info(`[DEV EMAIL VERIFICATION] Code for ${to}: ${otp}`);
    return { delivered: false, devFallback: true };
  }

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

  const transporter = await getNodemailerTransporter();
  if (transporter) {
    await transporter.sendMail({
      from: fromAddress,
      to,
      subject,
      text,
      html,
    });
    return { delivered: true, devFallback: false };
  }

  await sendRawSmtpMail({
    host,
    port,
    secure,
    user,
    pass,
    from: fromAddress,
    to,
    subject,
    text,
    html,
  });

  return { delivered: true, devFallback: false };
};
