import { body, param } from 'express-validator';

export const ALLOWED_STATUSES = [
  'PENDING_ACCEPT',
  'IN_PROGRESS',
  'PAUSED',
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
    .isInt({ min: 0 })
    .withMessage('Each file must have a non-negative integer fileSize in bytes'),

  body('files.*.mimeType')
    .isString()
    .withMessage('Each file must include a mimeType string')
    .trim()
    .notEmpty()
    .withMessage('mimeType cannot be empty'),

  body('files.*.sha256Hash')
    .optional({ nullable: true, checkFalsy: true })
    .isString()
    .withMessage('File integrity digest must be a string when provided')
    .trim()
    .matches(/^[a-fA-F0-9]{64}$/)
    .withMessage('File integrity digest must be a valid 64-character hexadecimal string'),
];

export const createTransferValidator = [...filesArrayRules];

export const createBatchValidator = [
  param('sessionId').isUUID().withMessage('sessionId must be a valid UUID'),
  ...filesArrayRules,
];

export const sessionIdParamValidator = [
  param('sessionId').isUUID().withMessage('sessionId must be a valid UUID'),
];

export const joinByCodeValidator = [
  body('code')
    .isString()
    .withMessage('Room code is required')
    .trim()
    .isLength({ min: 8, max: 12 })
    .withMessage('Room code must be 8 characters (XXXX-XXXX)'),
];

export const directInviteValidator = [
  body('friendId').isMongoId().withMessage('friendId must be a valid user identifier'),
];

export const respondDirectInviteValidator = [
  param('sessionId').isUUID().withMessage('sessionId must be a valid UUID'),
  body('action')
    .isString()
    .isIn(['ACCEPT', 'DECLINE'])
    .withMessage('action must be ACCEPT or DECLINE'),
];

export const updateTransferStatusValidator = [
  param('sessionId').isUUID().withMessage('sessionId must be a valid UUID'),

  body('batchId').optional().isUUID().withMessage('batchId must be a valid UUID'),

  body('status')
    .isString()
    .withMessage('status must be a string')
    .isIn(ALLOWED_STATUSES)
    .withMessage(`status must be one of: ${ALLOWED_STATUSES.join(', ')}`),
];

export const updateBatchStatusValidator = [
  param('batchId').isUUID().withMessage('batchId must be a valid UUID'),

  body('status')
    .isString()
    .withMessage('status must be a string')
    .isIn(ALLOWED_STATUSES)
    .withMessage(`status must be one of: ${ALLOWED_STATUSES.join(', ')}`),
];
