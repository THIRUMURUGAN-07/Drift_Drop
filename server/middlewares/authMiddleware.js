import jwt from 'jsonwebtoken';
import User from '../models/User.js';

export const verifyToken = (token) => {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('JWT_SECRET environment variable is not configured');
  }
  return jwt.verify(token, secret, { algorithms: ['HS256'] });
};

export const protect = async (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      success: false,
      message: 'Authentication required. Please provide a valid Bearer token.',
      errors: [],
    });
  }

  const token = authHeader.split(' ')[1];

  try {
    const decoded = verifyToken(token);
    const user = await User.findById(decoded.id).select('-password -__v');

    if (!user) {
      return res.status(401).json({
        success: false,
        message: 'User account no longer exists.',
        errors: [],
      });
    }

    if (process.env.REQUIRE_EMAIL_VERIFICATION !== 'false' && !user.isEmailVerified) {
      return res.status(403).json({
        success: false,
        message: 'Account email is not verified. Verify your email or sign in with Google.',
        errors: [],
      });
    }

    req.user = {
      id: user._id.toString(),
      username: user.username,
      email: user.email,
      avatarUrl: user.avatarUrl || '',
      authProvider: user.authProvider || 'local',
      isEmailVerified: Boolean(user.isEmailVerified),
    };
    return next();
  } catch {
    return res.status(401).json({
      success: false,
      message: 'Invalid or expired authentication token.',
      errors: [],
    });
  }
};
