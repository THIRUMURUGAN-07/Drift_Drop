import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import User from '../models/User.js';
import { getPublicKeySpkiBase64 } from '../utils/payloadCrypto.js';
import { sendVerificationOtpEmail } from '../utils/emailService.js';

const OTP_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes
const OTP_RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds
const MAX_OTP_ATTEMPTS = 5;

const hashOtp = (otp) => crypto.createHash('sha256').update(String(otp)).digest('hex');

const safeHashEqual = (aHex, bHex) => {
  if (typeof aHex !== 'string' || typeof bHex !== 'string' || aHex.length !== bHex.length) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(aHex, 'hex'), Buffer.from(bHex, 'hex'));
};

const generateOtpCode = () => crypto.randomInt(100000, 1000000).toString();

const signToken = (user) => {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('JWT_SECRET environment variable is not configured');
  }

  return jwt.sign(
    {
      id: user._id.toString(),
      username: user.username,
      email: user.email,
    },
    secret,
    {
      algorithm: 'HS256',
      expiresIn: process.env.JWT_EXPIRES_IN || '2h',
    }
  );
};

const issueFreshOtpForUser = async (user) => {
  const otp = generateOtpCode();
  const now = new Date();

  user.emailOtpHash = hashOtp(otp);
  user.emailOtpExpiresAt = new Date(now.getTime() + OTP_EXPIRY_MS);
  user.emailOtpAttempts = 0;
  user.lastOtpSentAt = now;
  await user.save();

  const result = await sendVerificationOtpEmail({
    to: user.email,
    username: user.username,
    otp,
  });
  return result;
};

export const register = async (req, res, next) => {
  try {
    const { username, email, password } = req.body;

    const existingEmail = await User.findOne({ email }).select('_id isEmailVerified');
    if (existingEmail) {
      if (!existingEmail.isEmailVerified) {
        return res.status(400).json({
          success: false,
          message:
            'This email is already registered and awaiting verification. Switch to Sign In to enter or resend your verification code.',
          errors: [{ field: 'email', message: 'Account pending email verification' }],
        });
      }
      return res.status(400).json({
        success: false,
        message: 'An account with this email already exists',
        errors: [{ field: 'email', message: 'Email is already registered' }],
      });
    }

    const existingUsername = await User.findOne({ username }).select('_id');
    if (existingUsername) {
      return res.status(400).json({
        success: false,
        message: 'Username is already taken',
        errors: [{ field: 'username', message: 'Username is already taken' }],
      });
    }

    const otp = generateOtpCode();
    const now = new Date();

    const user = await User.create({
      username,
      email,
      password,
      isEmailVerified: false,
      emailOtpHash: hashOtp(otp),
      emailOtpExpiresAt: new Date(now.getTime() + OTP_EXPIRY_MS),
      emailOtpAttempts: 0,
      lastOtpSentAt: now,
    });

    let deliveryResult;
    try {
      deliveryResult = await sendVerificationOtpEmail({
        to: user.email,
        username: user.username,
        otp,
      });
    } catch (mailError) {
      // Clean up newly created user if email delivery fails hard
      await User.deleteOne({ _id: user._id }).catch(() => {});
      return next(mailError);
    }

    const isDevFallback = Boolean(deliveryResult?.devFallback);

    return res.status(201).json({
      success: true,
      requiresVerification: true,
      email: user.email,
      cooldownSeconds: 60,
      deliveryMode: deliveryResult?.deliveryMode || 'smtp',
      message: isDevFallback
        ? 'Local dev mode: no SMTP or Email API key configured in server/.env. Check your backend terminal for the 6-digit code.'
        : 'Verification code sent to your email. Enter the 6-digit code to activate your account.',
    });
  } catch (error) {
    return next(error);
  }
};

export const verifyEmail = async (req, res, next) => {
  try {
    const { email, otp } = req.body;

    const user = await User.findOne({ email }).select(
      '+emailOtpHash +emailOtpExpiresAt +emailOtpAttempts +lastOtpSentAt -__v'
    );

    if (!user) {
      return res.status(400).json({
        success: false,
        message: 'Invalid or expired verification request.',
        errors: [],
      });
    }

    if (user.isEmailVerified) {
      return res.status(400).json({
        success: false,
        message: 'Email is already verified. Please sign in.',
        errors: [],
      });
    }

    if ((user.emailOtpAttempts || 0) >= MAX_OTP_ATTEMPTS) {
      return res.status(429).json({
        success: false,
        message: 'Maximum verification attempts exceeded. Please request a new code.',
        errors: [],
      });
    }

    if (!user.emailOtpHash || !user.emailOtpExpiresAt || user.emailOtpExpiresAt < new Date()) {
      return res.status(400).json({
        success: false,
        message: 'Verification code has expired. Please request a new code.',
        errors: [],
      });
    }

    const candidateHash = hashOtp(otp);
    if (!safeHashEqual(candidateHash, user.emailOtpHash)) {
      user.emailOtpAttempts = (user.emailOtpAttempts || 0) + 1;
      await user.save();

      const remaining = Math.max(0, MAX_OTP_ATTEMPTS - user.emailOtpAttempts);
      return res.status(400).json({
        success: false,
        message:
          remaining > 0
            ? `Incorrect verification code. ${remaining} attempt(s) remaining.`
            : 'Incorrect code. Maximum attempts reached — please resend a new code.',
        errors: [],
      });
    }

    user.isEmailVerified = true;
    user.emailOtpHash = null;
    user.emailOtpExpiresAt = null;
    user.emailOtpAttempts = 0;
    await user.save();

    const token = signToken(user);

    return res.status(200).json({
      success: true,
      message: 'Email verified and workspace unlocked',
      token,
      user: {
        id: user._id.toString(),
        username: user.username,
        email: user.email,
        isEmailVerified: true,
      },
    });
  } catch (error) {
    return next(error);
  }
};

export const resendVerification = async (req, res, next) => {
  try {
    const { email } = req.body;

    const user = await User.findOne({ email }).select('+lastOtpSentAt -__v');
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'No account found with this email address.',
        errors: [],
      });
    }

    if (user.isEmailVerified) {
      return res.status(400).json({
        success: false,
        message: 'This email is already verified. Please sign in.',
        errors: [],
      });
    }

    const nowMs = Date.now();
    if (user.lastOtpSentAt) {
      const elapsed = nowMs - new Date(user.lastOtpSentAt).getTime();
      if (elapsed < OTP_RESEND_COOLDOWN_MS) {
        const retryAfterSeconds = Math.ceil((OTP_RESEND_COOLDOWN_MS - elapsed) / 1000);
        return res.status(429).json({
          success: false,
          retryAfterSeconds,
          message: `Please wait ${retryAfterSeconds}s before requesting another verification code.`,
          errors: [],
        });
      }
    }

    const deliveryResult = await issueFreshOtpForUser(user);
    const isDevFallback = Boolean(deliveryResult?.devFallback);

    return res.status(200).json({
      success: true,
      email: user.email,
      cooldownSeconds: 60,
      deliveryMode: deliveryResult?.deliveryMode || 'smtp',
      message: isDevFallback
        ? 'Local dev mode: no SMTP or Email API key configured in server/.env. Check your backend terminal for the 6-digit code.'
        : 'A new 6-digit verification code has been sent to your email.',
    });
  } catch (error) {
    return next(error);
  }
};

export const login = async (req, res, next) => {
  try {
    const { email, password } = req.body;

    const user = await User.findOne({ email }).select(
      '+password +emailOtpExpiresAt +lastOtpSentAt -__v'
    );
    if (!user) {
      return res.status(401).json({
        success: false,
        message: 'Invalid email or password',
        errors: [],
      });
    }

    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
      return res.status(401).json({
        success: false,
        message: 'Invalid email or password',
        errors: [],
      });
    }

    if (!user.isEmailVerified) {
      const nowMs = Date.now();
      const cooldownElapsed =
        !user.lastOtpSentAt || nowMs - new Date(user.lastOtpSentAt).getTime() >= OTP_RESEND_COOLDOWN_MS;

      let deliveryResult = null;
      if (cooldownElapsed) {
        deliveryResult = await issueFreshOtpForUser(user);
      }

      const afterMs = Date.now();
      const cooldownSeconds =
        user.lastOtpSentAt && afterMs - new Date(user.lastOtpSentAt).getTime() < OTP_RESEND_COOLDOWN_MS
          ? Math.ceil((OTP_RESEND_COOLDOWN_MS - (afterMs - new Date(user.lastOtpSentAt).getTime())) / 1000)
          : 0;

      const isDevFallback = Boolean(deliveryResult?.devFallback);

      return res.status(403).json({
        success: false,
        requiresVerification: true,
        email: user.email,
        cooldownSeconds,
        deliveryMode: deliveryResult?.deliveryMode,
        message: isDevFallback
          ? 'Local dev mode: no SMTP/Email key in server/.env. Check backend terminal for the 6-digit code.'
          : 'Please verify your email address with the 6-digit code before signing in.',
        errors: [],
      });
    }

    const token = signToken(user);

    return res.status(200).json({
      success: true,
      message: 'Signed in successfully',
      token,
      user: {
        id: user._id.toString(),
        username: user.username,
        email: user.email,
        isEmailVerified: true,
      },
    });
  } catch (error) {
    return next(error);
  }
};

export const getPublicKey = (req, res) => {
  return res.status(200).json({
    success: true,
    publicKeySpki: getPublicKeySpkiBase64(),
  });
};

export const getMe = async (req, res) => {
  return res.status(200).json({
    success: true,
    user: req.user,
  });
};
