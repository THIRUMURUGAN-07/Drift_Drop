const OTP_TTL_MINUTES = 10;

const EMAIL_REGEX = /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/;

const stripMatchingQuotes = (value) => {
  let result = String(value ?? '').trim();
  while (
    result.length >= 2 &&
    ((result.startsWith('"') && result.endsWith('"')) ||
      (result.startsWith("'") && result.endsWith("'")))
  ) {
    result = result.slice(1, -1).trim();
  }
  return result;
};

export const parseSenderAddress = (rawFrom) => {
  const fallbackName = 'Drift Drop';
  const cleaned = stripMatchingQuotes(rawFrom);

  if (!cleaned) {
    return null;
  }

  const angleMatch = cleaned.match(/^([^<>]*?)\s*<\s*([^<>]+)\s*>$/);
  if (angleMatch) {
    const parsedName = stripMatchingQuotes(angleMatch[1]) || fallbackName;
    const parsedEmail = stripMatchingQuotes(angleMatch[2]);
    if (!EMAIL_REGEX.test(parsedEmail)) {
      return null;
    }
    return { name: parsedName, email: parsedEmail };
  }

  if (EMAIL_REGEX.test(cleaned)) {
    return { name: fallbackName, email: cleaned };
  }

  return null;
};

export const resolveActiveProvider = () => {
  if ((process.env.BREVO_API_KEY || '').trim()) {
    return 'brevo';
  }
  if ((process.env.RESEND_API_KEY || '').trim()) {
    return 'resend';
  }
  if (
    (process.env.SMTP_HOST || '').trim() &&
    (process.env.SMTP_USER || '').trim() &&
    (process.env.SMTP_PASS || '').trim()
  ) {
    return 'smtp';
  }
  return 'none';
};

const buildOtpEmailContent = ({ username, otp }) => {
  const safeName = String(username || 'there').replace(/[<>]/g, '');
  const subject = 'Verify your Drift Drop account';
  const textContent = [
    `Hi ${safeName},`,
    '',
    `Your Drift Drop verification code is: ${otp}`,
    '',
    `This code expires in ${OTP_TTL_MINUTES} minutes. If you did not create an account, you can safely ignore this message.`,
  ].join('\n');

  const htmlContent = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #DEDCDC; padding: 28px 16px; color: #080E1E;">
      <div style="max-width: 440px; margin: 0 auto; background: #E8E6E6; border-radius: 22px; padding: 28px; border: 1px solid #F2F0F0;">
        <h2 style="margin: 0 0 8px; font-size: 20px; color: #080E1E;">Drift Drop</h2>
        <p style="margin: 0 0 18px; font-size: 14px; color: #252A36;">Hi @${safeName}, enter the 6-digit code below to verify your email address.</p>
        <div style="background: #080E1E; color: #DEDCDC; border-radius: 14px; padding: 16px; text-align: center; font-family: monospace; font-size: 28px; font-weight: 700; letter-spacing: 8px;">
          ${otp}
        </div>
        <p style="margin: 18px 0 0; font-size: 12px; color: #4E4B4B;">
          This code expires in ${OTP_TTL_MINUTES} minutes. If you did not request this, you can safely ignore this email.
        </p>
      </div>
    </div>
  `.trim();

  return { subject, textContent, htmlContent };
};

const sendViaBrevo = async ({ sender, to, subject, textContent, htmlContent }) => {
  const apiKey = (process.env.BREVO_API_KEY || '').trim();
  console.info(`Dispatching Brevo email with sender: ${sender.email}`);
  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    signal: AbortSignal.timeout(10000),
    headers: {
      'Content-Type': 'application/json',
      'api-key': apiKey,
      Accept: 'application/json',
    },
    body: JSON.stringify({
      sender: { name: sender.name, email: sender.email },
      replyTo: { name: sender.name, email: sender.email },
      to: [{ email: to }],
      subject,
      textContent,
      htmlContent,
    }),
  });

  if (!response.ok) {
    const errBody = await response.json().catch(() => ({}));
    const err = new Error(errBody?.message || `Mail provider rejected request (HTTP ${response.status})`);
    err.statusCode = response.status === 401 || response.status === 403 ? 503 : 502;
    err.provider = 'brevo';
    err.httpStatus = response.status;
    throw err;
  }

  const data = await response.json().catch(() => ({}));
  return { provider: 'brevo', messageId: data?.messageId || 'sent' };
};

const sendViaResend = async ({ sender, to, subject, textContent, htmlContent }) => {
  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    signal: AbortSignal.timeout(10000),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      from: `${sender.name} <${sender.email}>`,
      reply_to: sender.email,
      to: [to],
      subject,
      text: textContent,
      html: htmlContent,
    }),
  });

  if (!response.ok) {
    const errBody = await response.json().catch(() => ({}));
    const err = new Error(errBody?.message || `Mail provider rejected request (HTTP ${response.status})`);
    err.statusCode = response.status === 401 || response.status === 403 ? 503 : 502;
    err.provider = 'resend';
    err.httpStatus = response.status;
    throw err;
  }

  const data = await response.json().catch(() => ({}));
  return { provider: 'resend', messageId: data?.id || 'sent' };
};

const sendViaSmtp = async ({ sender, to, subject, textContent, htmlContent }) => {
  let nodemailerModule;
  try {
    nodemailerModule = await import('nodemailer');
  } catch {
    const err = new Error('SMTP mail package (nodemailer) is not installed on the server. Run npm install nodemailer in server/ or configure BREVO_API_KEY / RESEND_API_KEY.');
    err.statusCode = 503;
    throw err;
  }
  const nodemailer = nodemailerModule.default || nodemailerModule;
  const host = (process.env.SMTP_HOST || '').trim();
  const port = Number(process.env.SMTP_PORT || 587);
  const secureEnv = String(process.env.SMTP_SECURE || '').trim().toLowerCase();
  const secure = secureEnv ? secureEnv === 'true' : port === 465;

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure,
    auth: {
      user: (process.env.SMTP_USER || '').trim(),
      pass: (process.env.SMTP_PASS || '').trim(),
    },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  });

  const info = await transporter.sendMail({
    from: `"${sender.name}" <${sender.email}>`,
    replyTo: sender.email,
    to,
    subject,
    text: textContent,
    html: htmlContent,
  });

  return { provider: 'smtp', messageId: info?.messageId || 'sent' };
};

export const sendVerificationOtpEmail = async ({ to, username, otp }) => {
  const provider = resolveActiveProvider();
  const isProd = process.env.NODE_ENV === 'production';

  if (provider === 'none') {
    if (!isProd) {
      console.info(`[DEV MAIL] No mail provider configured. OTP for ${to}: ${otp}`);
      return { provider: 'dev-console', messageId: 'dev-local' };
    }
    const err = new Error('Email verification delivery is temporarily unavailable. Please use Continue with Google.');
    err.statusCode = 503;
    throw err;
  }

  const sender = parseSenderAddress(process.env.EMAIL_FROM);
  if (!sender) {
    console.error('Email configuration error: EMAIL_FROM is missing or not a valid email address.');
    const err = new Error('Server EMAIL_FROM is not configured with a valid verified sender.');
    err.statusCode = 503;
    throw err;
  }

  const { subject, textContent, htmlContent } = buildOtpEmailContent({ username, otp });

  if (sender.email && to && sender.email.toLowerCase() === String(to).toLowerCase()) {
    console.warn('Email warning: sender and recipient address match (some mail providers suppress self-send mail).');
  }

  try {
    let result;
    if (provider === 'brevo') {
      result = await sendViaBrevo({ sender, to, subject, textContent, htmlContent });
    } else if (provider === 'resend') {
      result = await sendViaResend({ sender, to, subject, textContent, htmlContent });
    } else {
      result = await sendViaSmtp({ sender, to, subject, textContent, htmlContent });
    }
    console.info(`Verification email dispatched via ${result.provider} from ${sender.email} (id: ${result.messageId})`);
    return result;
  } catch (err) {
    const safeStatus = err?.httpStatus || err?.code || 'unknown';
    console.error(`Verification email failed via ${provider} (sender: ${sender.email}, status: ${safeStatus}): ${err?.message || 'delivery error'}`);
    const deliveryErr = new Error(
      'Unable to deliver verification code right now. Please retry or use Continue with Google.'
    );
    deliveryErr.statusCode = err?.statusCode || 502;
    throw deliveryErr;
  }
};
