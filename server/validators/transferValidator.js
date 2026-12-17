import { body, param } from 'express-validator';

export const ALLOWED_STATUSES = [
  'PENDING_ACCEPT',
  'IN_PROGRESS',
  'COMPLETED',
  'REJECTED',
  'FAILED',
  'CANCELLED',
];

const filesArrayRules = [
  body('files')
    .isArray({ min: 1, max: 100 })
    .withMessage('files must be a non-empty array (max 100 files)'),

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
    .withMessage('Each file must include an integrity digest string')
    .trim()
    .matches(/^[a-fA-F0-9]{64}$/)
    .withMessage('File integrity digest must be a valid 64-character hexadecimal string'),
];

export const createTransferValidator = [...filesArrayRules];

export const createBatchValidator = [
  param('sessionId')
    .isUUID()
    .withMessage('sessionId must be a valid UUID'),
  ...filesArrayRules,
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

  body('batchId')
    .optional()
    .isUUID()
    .withMessage('batchId must be a valid UUID'),

  body('status')
    .isString()
    .withMessage('status must be a string')
    .isIn(ALLOWED_STATUSES)
    .withMessage(`status must be one of: ${ALLOWED_STATUSES.join(', ')}`),
];

export const updateBatchStatusValidator = [
  param('batchId')
    .isUUID()
    .withMessage('batchId must be a valid UUID'),

  body('status')
    .isString()
    .withMessage('status must be a string')
    .isIn(ALLOWED_STATUSES)
    .withMessage(`status must be one of: ${ALLOWED_STATUSES.join(', ')}`),
];
