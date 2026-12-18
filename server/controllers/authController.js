import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { OAuth2Client } from 'google-auth-library';
import User from '../models/User.js';
import { getPublicKeySpkiBase64 } from '../utils/payloadCrypto.js';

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

export const register = async (req, res, next) => {
  try {
    const { username, email, password } = req.body;

    const existingEmail = await User.findOne({ email }).select('_id');
    if (existingEmail) {
      return res.status(400).json({
        success: false,
        message: 'An account with this email already exists. Sign in or continue with Google.',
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
      message: 'Account created successfully',
      token,
      user: formatUserPayload(user),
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

    // Automatically unblock any legacy pending-OTP accounts on valid password sign-in
    if (!user.isEmailVerified) {
      user.isEmailVerified = true;
      user.emailOtpHash = null;
      user.emailOtpExpiresAt = null;
      user.emailOtpAttempts = 0;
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
      // Auto-unblock legacy unverified Brevo OTP accounts & link Google ID cleanly
      user.googleId = googleId;
      user.isEmailVerified = true;
      user.emailOtpHash = null;
      user.emailOtpExpiresAt = null;
      user.emailOtpAttempts = 0;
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
