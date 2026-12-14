import { body, param } from 'express-validator';

export const ALLOWED_STATUSES = [
  'PENDING_ACCEPT',
  'IN_PROGRESS',
  'COMPLETED',
  'REJECTED',
  'FAILED',
];

export const createTransferValidator = [
  body('files')
    .isArray({ min: 1 })
    .withMessage('files must be a non-empty array'),

  body('files.*.fileName')
    .isString()
    .withMessage('Each file must include a fileName string')
    .trim()
    .notEmpty()
    .withMessage('fileName cannot be empty')
    .isLength({ max: 255 })
    .withMessage('fileName cannot exceed 255 characters'),

  body('files.*.fileSize')
    .isFloat({ gt: 0 })
    .withMessage('Each file must have a positive fileSize in bytes'),

  body('files.*.mimeType')
    .isString()
    .withMessage('Each file must include a mimeType string')
    .trim()
    .notEmpty()
    .withMessage('mimeType cannot be empty'),

  body('files.*.sha256Hash')
    .isString()
    .withMessage('Each file must include a sha256Hash string')
    .trim()
    .matches(/^[a-fA-F0-9]{64}$/)
    .withMessage('sha256Hash must be a valid 64-character hexadecimal SHA-256 digest'),
];

export const sessionIdParamValidator = [
  param('sessionId')
    .isUUID()
    .withMessage('sessionId must be a valid UUID'),
];

export const updateTransferStatusValidator = [
  param('sessionId')
    .isUUID()
    .withMessage('sessionId must be a valid UUID'),

  body('status')
    .isString()
    .withMessage('status must be a string')
    .isIn(ALLOWED_STATUSES)
    .withMessage(`status must be one of: ${ALLOWED_STATUSES.join(', ')}`),
];
