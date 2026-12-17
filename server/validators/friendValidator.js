import { body, param, query } from 'express-validator';

export const searchFriendsValidator = [
  query('q')
    .trim()
    .isLength({ min: 1, max: 30 })
    .withMessage('Search query must be 1–30 characters')
    .matches(/^[a-zA-Z0-9_]+$/)
    .withMessage('Search query may only contain letters, numbers, and underscores'),
];

export const friendRequestValidator = [
  body('recipientId')
    .optional()
    .isMongoId()
    .withMessage('recipientId must be a valid user identifier'),
  body('username')
    .optional()
    .trim()
    .isLength({ min: 3, max: 30 })
    .matches(/^[a-zA-Z0-9_]+$/)
    .withMessage('Invalid username format'),
];

export const respondFriendValidator = [
  param('id').isMongoId().withMessage('Invalid friendship identifier'),
  body('action')
    .isString()
    .isIn(['ACCEPT', 'DECLINE'])
    .withMessage('action must be ACCEPT or DECLINE'),
];

export const deleteFriendValidator = [
  param('id').isMongoId().withMessage('Invalid friendship identifier'),
];
