import express from 'express';
import {
  getFriendsOverview,
  removeFriendship,
  respondToFriendRequest,
  searchVerifiedUsers,
  sendFriendRequest,
} from '../controllers/friendController.js';
import {
  deleteFriendValidator,
  friendRequestValidator,
  respondFriendValidator,
  searchFriendsValidator,
} from '../validators/friendValidator.js';
import validateRequest from '../middlewares/validateRequest.js';
import { protect } from '../middlewares/authMiddleware.js';

const router = express.Router();

router.use(protect);

router.get('/', getFriendsOverview);
router.get('/search', searchFriendsValidator, validateRequest, searchVerifiedUsers);
router.post('/request', friendRequestValidator, validateRequest, sendFriendRequest);
router.patch('/:id/respond', respondFriendValidator, validateRequest, respondToFriendRequest);
router.delete('/:id', deleteFriendValidator, validateRequest, removeFriendship);

export default router;
