import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { OAuth2Client } from 'google-auth-library';
import User from '../models/User.js';
import { getPublicKeySpkiBase64 } from '../utils/payloadCrypto.js';
import { sendVerificationOtpEmail } from '../utils/emailService.js';

const OTP_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes
const OTP_RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds
const OTP_MAX_ATTEMPTS = 5;

const isEmailVerificationRequired = () =>
  process.env.REQUIRE_EMAIL_VERIFICATION !== 'false';

export const generateOtpCode = () =>
  crypto.randomInt(100000, 1000000).toString();

export const hashOtpCode = (otp) => {
  const secret = process.env.JWT_SECRET || 'drift-drop-otp-salt';
  return crypto
    .createHash('sha256')
    .update(`${secret}:${String(otp || '').trim()}`)
    .digest('hex');
};

export const verifyOtpHashConstantTime = (otp, expectedHashHex) => {
  if (typeof expectedHashHex !== 'string' || !expectedHashHex) {
    return false;
  }
  const actualHex = hashOtpCode(otp);
  if (actualHex.length !== expectedHashHex.length) {
    return false;
  }
  return crypto.timingSafeEqual(
    Buffer.from(actualHex, 'hex'),
    Buffer.from(expectedHashHex, 'hex')
  );
};

const clearOtpFields = (user) => {
  user.emailOtpHash = null;
  user.emailOtpExpiresAt = null;
  user.emailOtpAttempts = 0;
  user.emailOtpLastSentAt = null;
};

const getGoogleClient = () => {
  const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
  if (!clientId) {
    return null;
  }
  return new OAuth2Client(clientId);
};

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

const sanitizeBaseUsername = (rawName, email) => {
  const fallback = String(email || 'user').split('@')[0];
  const candidate = String(rawName || fallback)
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');

  let base = candidate || 'user';
  if (base.length < 3) {
    base = `${base}_user`.slice(0, 24);
  }
  return base.slice(0, 24);
};

const allocateUniqueUsername = async (preferred, email) => {
  const base = sanitizeBaseUsername(preferred, email);
  const exactExists = await User.findOne({ username: base }).select('_id');
  if (!exactExists) {
    return base;
  }

  for (let i = 0; i < 12; i += 1) {
    const suffix = crypto.randomInt(100, 9999);
    const candidate = `${base.slice(0, 25)}_${suffix}`.slice(0, 30);
    const taken = await User.findOne({ username: candidate }).select('_id');
    if (!taken) {
      return candidate;
    }
  }
  return `user_${crypto.randomBytes(4).toString('hex')}`;
};

const formatUserPayload = (user) => ({
  id: user._id.toString(),
  username: user.username,
  email: user.email,
  avatarUrl: user.avatarUrl || '',
  authProvider: user.authProvider || 'local',
  isEmailVerified: Boolean(user.isEmailVerified),
});

export const getAuthConfig = (req, res) => {
  return res.status(200).json({
    success: true,
    emailVerificationRequired: isEmailVerificationRequired(),
    googleClientConfigured: Boolean((process.env.GOOGLE_CLIENT_ID || '').trim()),
  });
};

export const register = async (req, res, next) => {
  try {
    const { username, email, password } = req.body;
    const requireVerification = isEmailVerificationRequired();

    const existingEmailUser = await User.findOne({ email }).select(
      '+password +emailOtpHash +emailOtpExpiresAt +emailOtpAttempts +emailOtpLastSentAt'
    );

    if (existingEmailUser && existingEmailUser.isEmailVerified) {
      return res.status(409).json({
        success: false,
        message: 'An account with this email already exists. Please sign in or continue with Google.',
        errors: [{ field: 'email', message: 'Email is already registered' }],
      });
    }

    // Refresh stale unverified signup cleanly instead of locking the user out
    if (existingEmailUser && !existingEmailUser.isEmailVerified) {
      const takenUsername = await User.findOne({
        username,
        _id: { $ne: existingEmailUser._id },
      }).select('_id');
      if (takenUsername) {
        return res.status(400).json({
          success: false,
          message: 'Username is already taken',
          errors: [{ field: 'username', message: 'Username is already taken' }],
        });
      }

      existingEmailUser.username = username;
      existingEmailUser.password = password;
      existingEmailUser.authProvider = existingEmailUser.googleId ? 'both' : 'local';

      if (!requireVerification) {
        existingEmailUser.isEmailVerified = true;
        clearOtpFields(existingEmailUser);
        await existingEmailUser.save();
        const token = signToken(existingEmailUser);
        return res.status(200).json({
          success: true,
          requiresVerification: false,
          message: 'Account verified and ready',
          token,
          user: formatUserPayload(existingEmailUser),
        });
      }

      const otp = generateOtpCode();
      existingEmailUser.emailOtpHash = hashOtpCode(otp);
      existingEmailUser.emailOtpExpiresAt = new Date(Date.now() + OTP_EXPIRY_MS);
      existingEmailUser.emailOtpAttempts = 0;
      existingEmailUser.emailOtpLastSentAt = new Date();
      await existingEmailUser.save();

      await sendVerificationOtpEmail({ to: existingEmailUser.email, username, otp });

      return res.status(200).json({
        success: true,
        requiresVerification: true,
        email: existingEmailUser.email,
        resendAvailableIn: 60,
        message: 'A fresh 6-digit verification code was sent to your email.',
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

    if (!requireVerification) {
      const user = await User.create({
        username,
        email,
        password,
        authProvider: 'local',
        isEmailVerified: true,
      });

      const token = signToken(user);
      return res.status(201).json({
        success: true,
        requiresVerification: false,
        message: 'Account created successfully',
        token,
        user: formatUserPayload(user),
      });
    }

    const otp = generateOtpCode();
    const user = await User.create({
      username,
      email,
      password,
      authProvider: 'local',
      isEmailVerified: false,
      emailOtpHash: hashOtpCode(otp),
      emailOtpExpiresAt: new Date(Date.now() + OTP_EXPIRY_MS),
      emailOtpAttempts: 0,
      emailOtpLastSentAt: new Date(),
    });

    await sendVerificationOtpEmail({ to: user.email, username: user.username, otp });

    return res.status(201).json({
      success: true,
      requiresVerification: true,
      email: user.email,
      resendAvailableIn: 60,
      message: 'Verification code sent. Enter the 6-digit code from your email.',
    });
  } catch (error) {
    return next(error);
  }
};

export const verifyEmail = async (req, res, next) => {
  try {
    const { email, otp } = req.body;

    const user = await User.findOne({ email }).select(
      '+emailOtpHash +emailOtpExpiresAt +emailOtpAttempts +emailOtpLastSentAt -__v'
    );

    if (!user) {
      return res.status(400).json({
        success: false,
        message: 'Invalid verification email or code.',
        errors: [],
      });
    }

    if (user.isEmailVerified) {
      const token = signToken(user);
      return res.status(200).json({
        success: true,
        message: 'Email already verified.',
        token,
        user: formatUserPayload(user),
      });
    }

    if ((user.emailOtpAttempts || 0) >= OTP_MAX_ATTEMPTS) {
      return res.status(429).json({
        success: false,
        message: 'Maximum verification attempts reached. Request a new verification code.',
        errors: [],
      });
    }

    if (!user.emailOtpHash || !user.emailOtpExpiresAt || user.emailOtpExpiresAt < new Date()) {
      return res.status(400).json({
        success: false,
        message: 'Verification code has expired. Tap Resend Code to get a new one.',
        errors: [],
      });
    }

    const matches = verifyOtpHashConstantTime(otp, user.emailOtpHash);
    if (!matches) {
      user.emailOtpAttempts = (user.emailOtpAttempts || 0) + 1;
      await user.save();
      const remaining = Math.max(0, OTP_MAX_ATTEMPTS - user.emailOtpAttempts);
      return res.status(400).json({
        success: false,
        message:
          remaining > 0
            ? `Incorrect verification code. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`
            : 'Too many incorrect attempts. Please request a new code.',
        remainingAttempts: remaining,
        errors: [],
      });
    }

    user.isEmailVerified = true;
    clearOtpFields(user);
    await user.save();

    const token = signToken(user);
    return res.status(200).json({
      success: true,
      message: 'Email verified successfully.',
      token,
      user: formatUserPayload(user),
    });
  } catch (error) {
    return next(error);
  }
};

export const resendVerification = async (req, res, next) => {
  try {
    const { email } = req.body;

    const user = await User.findOne({ email }).select(
      '+emailOtpHash +emailOtpExpiresAt +emailOtpAttempts +emailOtpLastSentAt -__v'
    );

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'No pending account found for this email address.',
        errors: [],
      });
    }

    if (user.isEmailVerified) {
      return res.status(400).json({
        success: false,
        message: 'This account is already verified. Please sign in.',
        errors: [],
      });
    }

    if (user.emailOtpLastSentAt) {
      const elapsed = Date.now() - new Date(user.emailOtpLastSentAt).getTime();
      if (elapsed < OTP_RESEND_COOLDOWN_MS) {
        const retryAfterSeconds = Math.ceil((OTP_RESEND_COOLDOWN_MS - elapsed) / 1000);
        return res.status(429).json({
          success: false,
          retryAfterSeconds,
          message: `Please wait ${retryAfterSeconds}s before requesting another code.`,
          errors: [],
        });
      }
    }

    const otp = generateOtpCode();
    user.emailOtpHash = hashOtpCode(otp);
    user.emailOtpExpiresAt = new Date(Date.now() + OTP_EXPIRY_MS);
    user.emailOtpAttempts = 0;
    user.emailOtpLastSentAt = new Date();
    await user.save();

    await sendVerificationOtpEmail({ to: user.email, username: user.username, otp });

    return res.status(200).json({
      success: true,
      resendAvailableIn: 60,
      message: 'A new 6-digit verification code has been sent.',
    });
  } catch (error) {
    return next(error);
  }
};

export const login = async (req, res, next) => {
  try {
    const { email, password } = req.body;

    const user = await User.findOne({ email }).select('+password -__v');
    if (!user) {
      return res.status(401).json({
        success: false,
        message: 'Invalid email or password',
        errors: [],
      });
    }

    if (!user.password && user.authProvider === 'google') {
      return res.status(400).json({
        success: false,
        message: 'This account uses Google Sign-In. Click Continue with Google above.',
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

    if (isEmailVerificationRequired() && !user.isEmailVerified) {
      return res.status(403).json({
        success: false,
        requiresVerification: true,
        email: user.email,
        message: 'Please verify your email to continue.',
        errors: [],
      });
    }

    if (!user.isEmailVerified) {
      user.isEmailVerified = true;
      clearOtpFields(user);
      await user.save();
    }

    const token = signToken(user);

    return res.status(200).json({
      success: true,
      message: 'Signed in successfully',
      token,
      user: formatUserPayload(user),
    });
  } catch (error) {
    return next(error);
  }
};

export const googleAuth = async (req, res, next) => {
  try {
    const client = getGoogleClient();
    const audience = (process.env.GOOGLE_CLIENT_ID || '').trim();
    if (!client || !audience) {
      return res.status(503).json({
        success: false,
        message: 'Google Sign-In is not configured on the server yet.',
        errors: [],
      });
    }

    const { credential, username: requestedUsername } = req.body;

    let ticket;
    try {
      ticket = await client.verifyIdToken({
        idToken: credential,
        audience,
      });
    } catch {
      return res.status(401).json({
        success: false,
        message: 'Invalid or expired Google Sign-In token. Please try again.',
        errors: [],
      });
    }

    const payload = ticket.getPayload();
    if (!payload || !payload.email || payload.email_verified !== true || !payload.sub) {
      return res.status(401).json({
        success: false,
        message: 'Google account email must be verified to sign in.',
        errors: [],
      });
    }

    const googleId = payload.sub;
    const normalizedEmail = payload.email.toLowerCase().trim();
    const picture = payload.picture || '';

    let user = await User.findOne({
      $or: [{ googleId }, { email: normalizedEmail }],
    }).select('+password -__v');

    if (user) {
      user.googleId = googleId;
      user.isEmailVerified = true;
      clearOtpFields(user);
      if (picture) {
        user.avatarUrl = picture;
      }
      user.authProvider = user.password ? 'both' : 'google';
      await user.save();

      const token = signToken(user);
      return res.status(200).json({
        success: true,
        message: 'Signed in with Google',
        token,
        user: formatUserPayload(user),
      });
    }

    const uniqueUsername = await allocateUniqueUsername(
      requestedUsername || payload.name,
      normalizedEmail
    );

    user = await User.create({
      username: uniqueUsername,
      email: normalizedEmail,
      googleId,
      authProvider: 'google',
      avatarUrl: picture,
      isEmailVerified: true,
    });

    const token = signToken(user);
    return res.status(201).json({
      success: true,
      message: 'Google account linked and verified',
      token,
      user: formatUserPayload(user),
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
