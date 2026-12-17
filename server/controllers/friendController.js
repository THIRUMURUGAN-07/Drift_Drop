import Friendship, { buildPairKey } from '../models/Friendship.js';
import User from '../models/User.js';
import { isUserOnline } from '../utils/presenceStore.js';

const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const searchVerifiedUsers = async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    const regex = new RegExp(`^${escapeRegex(q)}`, 'i');

    const users = await User.find({
      _id: { $ne: req.user.id },
      isEmailVerified: true,
      username: regex,
    })
      .select('_id username')
      .sort({ username: 1 })
      .limit(10);

    const userIds = users.map((u) => u._id);
    const existingRelations = await Friendship.find({
      $or: [
        { requester: req.user.id, recipient: { $in: userIds } },
        { recipient: req.user.id, requester: { $in: userIds } },
      ],
    });

    const relationMap = new Map();
    for (const rel of existingRelations) {
      const otherId =
        rel.requester.toString() === req.user.id
          ? rel.recipient.toString()
          : rel.requester.toString();
      relationMap.set(otherId, rel);
    }

    const results = users.map((u) => {
      const rel = relationMap.get(u._id.toString());
      let relationStatus = 'NONE';
      if (rel) {
        if (rel.status === 'ACCEPTED') {
          relationStatus = 'ACCEPTED';
        } else if (rel.requester.toString() === req.user.id) {
          relationStatus = 'PENDING_OUTGOING';
        } else {
          relationStatus = 'PENDING_INCOMING';
        }
      }
      return {
        id: u._id.toString(),
        username: u.username,
        relationStatus,
        friendshipId: rel ? rel._id.toString() : null,
      };
    });

    return res.status(200).json({
      success: true,
      users: results,
    });
  } catch (error) {
    return next(error);
  }
};

export const getFriendsOverview = async (req, res, next) => {
  try {
    const records = await Friendship.find({
      $or: [{ requester: req.user.id }, { recipient: req.user.id }],
    })
      .sort({ updatedAt: -1 })
      .populate('requester', 'username')
      .populate('recipient', 'username');

    const friends = [];
    const incomingRequests = [];
    const outgoingRequests = [];

    for (const rec of records) {
      const isRequester = rec.requester?._id?.toString() === req.user.id;
      const otherUser = isRequester ? rec.recipient : rec.requester;
      if (!otherUser) continue;

      const otherId = otherUser._id.toString();
      if (rec.status === 'ACCEPTED') {
        friends.push({
          friendshipId: rec._id.toString(),
          user: {
            id: otherId,
            username: otherUser.username,
          },
          isOnline: isUserOnline(otherId),
          acceptedAt: rec.acceptedAt,
        });
      } else if (isRequester) {
        outgoingRequests.push({
          friendshipId: rec._id.toString(),
          user: {
            id: otherId,
            username: otherUser.username,
          },
          createdAt: rec.createdAt,
        });
      } else {
        incomingRequests.push({
          friendshipId: rec._id.toString(),
          user: {
            id: otherId,
            username: otherUser.username,
          },
          createdAt: rec.createdAt,
        });
      }
    }

    friends.sort((a, b) => Number(b.isOnline) - Number(a.isOnline));

    return res.status(200).json({
      success: true,
      friends,
      incomingRequests,
      outgoingRequests,
    });
  } catch (error) {
    return next(error);
  }
};

export const sendFriendRequest = async (req, res, next) => {
  try {
    const { recipientId, username } = req.body;
    if (!recipientId && !username) {
      return res.status(400).json({
        success: false,
        message: 'Provide recipientId or username',
        errors: [],
      });
    }

    const query = recipientId
      ? { _id: recipientId, isEmailVerified: true }
      : { username: String(username).trim(), isEmailVerified: true };

    const target = await User.findOne(query).select('_id username');
    if (!target) {
      return res.status(404).json({
        success: false,
        message: 'Verified user not found',
        errors: [],
      });
    }

    const targetId = target._id.toString();
    if (targetId === req.user.id) {
      return res.status(400).json({
        success: false,
        message: 'You cannot send a friend request to yourself',
        errors: [],
      });
    }

    const pairKey = buildPairKey(req.user.id, targetId);
    const existing = await Friendship.findOne({ pairKey });
    if (existing) {
      if (existing.status === 'ACCEPTED') {
        return res.status(400).json({
          success: false,
          message: `You are already friends with @${target.username}`,
          errors: [],
        });
      }
      const message =
        existing.requester.toString() === req.user.id
          ? `Friend request already sent to @${target.username}`
          : `@${target.username} already sent you a friend request`;
      return res.status(400).json({
        success: false,
        message,
        errors: [],
      });
    }

    const friendship = await Friendship.create({
      requester: req.user.id,
      recipient: targetId,
      pairKey,
      status: 'PENDING',
    });

    const io = req.app.get('io');
    if (io) {
      io.to(`user:${targetId}`).emit('friends-updated', {
        type: 'INCOMING_REQUEST',
        from: { id: req.user.id, username: req.user.username },
      });
      io.to(`user:${req.user.id}`).emit('friends-updated', { type: 'REQUEST_SENT' });
    }

    return res.status(201).json({
      success: true,
      message: `Friend request sent to @${target.username}`,
      friendshipId: friendship._id.toString(),
    });
  } catch (error) {
    return next(error);
  }
};

export const respondToFriendRequest = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { action } = req.body;

    const friendship = await Friendship.findById(id)
      .populate('requester', 'username')
      .populate('recipient', 'username');

    if (!friendship) {
      return res.status(404).json({
        success: false,
        message: 'Friend request not found',
        errors: [],
      });
    }

    if (friendship.recipient._id.toString() !== req.user.id) {
      return res.status(403).json({
        success: false,
        message: 'Only the recipient can respond to this friend request',
        errors: [],
      });
    }

    if (friendship.status !== 'PENDING') {
      return res.status(400).json({
        success: false,
        message: 'Friend request has already been accepted',
        errors: [],
      });
    }

    const requesterId = friendship.requester._id.toString();
    const io = req.app.get('io');

    if (action === 'DECLINE') {
      await Friendship.deleteOne({ _id: friendship._id });
      if (io) {
        io.to(`user:${requesterId}`).emit('friends-updated', { type: 'DECLINED' });
        io.to(`user:${req.user.id}`).emit('friends-updated', { type: 'DECLINED' });
      }
      return res.status(200).json({
        success: true,
        message: 'Friend request declined',
      });
    }

    friendship.status = 'ACCEPTED';
    friendship.acceptedAt = new Date();
    await friendship.save();

    if (io) {
      io.to(`user:${requesterId}`).emit('friends-updated', {
        type: 'ACCEPTED',
        friend: {
          id: req.user.id,
          username: req.user.username,
          isOnline: isUserOnline(req.user.id),
        },
      });
      io.to(`user:${req.user.id}`).emit('friends-updated', {
        type: 'ACCEPTED',
        friend: {
          id: requesterId,
          username: friendship.requester.username,
          isOnline: isUserOnline(requesterId),
        },
      });
    }

    return res.status(200).json({
      success: true,
      message: `You and @${friendship.requester.username} are now friends`,
    });
  } catch (error) {
    return next(error);
  }
};

export const removeFriendship = async (req, res, next) => {
  try {
    const { id } = req.params;
    const friendship = await Friendship.findById(id);

    if (!friendship) {
      return res.status(404).json({
        success: false,
        message: 'Friend record not found',
        errors: [],
      });
    }

    const reqId = friendship.requester.toString();
    const recId = friendship.recipient.toString();

    if (req.user.id !== reqId && req.user.id !== recId) {
      return res.status(403).json({
        success: false,
        message: 'Unauthorized to remove this friendship',
        errors: [],
      });
    }

    await Friendship.deleteOne({ _id: friendship._id });

    const io = req.app.get('io');
    if (io) {
      io.to(`user:${reqId}`).emit('friends-updated', { type: 'REMOVED' });
      io.to(`user:${recId}`).emit('friends-updated', { type: 'REMOVED' });
    }

    return res.status(200).json({
      success: true,
      message: 'Removed successfully',
    });
  } catch (error) {
    return next(error);
  }
};
