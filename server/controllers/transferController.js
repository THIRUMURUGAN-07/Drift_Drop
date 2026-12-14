import { v4 as uuidv4 } from 'uuid';
import TransferLog from '../models/TransferLog.js';

export const createTransferSession = async (req, res, next) => {
  try {
    const { files } = req.body;

    const normalizedFiles = files.map((file) => ({
      fileName: file.fileName.trim(),
      fileSize: Number(file.fileSize),
      mimeType: file.mimeType.trim(),
      sha256Hash: file.sha256Hash.toLowerCase(),
    }));

    const totalSize = normalizedFiles.reduce((acc, file) => acc + file.fileSize, 0);

    const transfer = await TransferLog.create({
      sessionId: uuidv4(),
      sender: req.user.id,
      files: normalizedFiles,
      totalSize,
      status: 'PENDING_ACCEPT',
    });

    await transfer.populate('sender', 'username email');

    return res.status(201).json({
      success: true,
      message: 'Transfer session created',
      transfer,
    });
  } catch (error) {
    return next(error);
  }
};

export const getMyTransfers = async (req, res, next) => {
  try {
    const transfers = await TransferLog.find({
      $or: [{ sender: req.user.id }, { receiver: req.user.id }],
    })
      .sort({ createdAt: -1 })
      .limit(30)
      .populate('sender', 'username email')
      .populate('receiver', 'username email');

    return res.status(200).json({
      success: true,
      transfers,
    });
  } catch (error) {
    return next(error);
  }
};

export const getTransferBySessionId = async (req, res, next) => {
  try {
    const { sessionId } = req.params;

    const transfer = await TransferLog.findOne({ sessionId })
      .populate('sender', 'username email')
      .populate('receiver', 'username email');

    if (!transfer) {
      return res.status(404).json({
        success: false,
        message: 'Transfer session not found',
        errors: [],
      });
    }

    return res.status(200).json({
      success: true,
      transfer,
    });
  } catch (error) {
    return next(error);
  }
};

export const updateTransferStatus = async (req, res, next) => {
  try {
    const { sessionId } = req.params;
    const { status } = req.body;

    const transfer = await TransferLog.findOne({ sessionId });

    if (!transfer) {
      return res.status(404).json({
        success: false,
        message: 'Transfer session not found',
        errors: [],
      });
    }

    const isSender = transfer.sender.toString() === req.user.id;
    const hasReceiver = Boolean(transfer.receiver);
    const isReceiver = hasReceiver && transfer.receiver.toString() === req.user.id;

    // Prevent unrelated third parties from modifying an already claimed session
    if (hasReceiver && !isSender && !isReceiver) {
      return res.status(403).json({
        success: false,
        message: 'You are not authorized to update this transfer session',
        errors: [],
      });
    }

    if (!hasReceiver && !isSender) {
      transfer.receiver = req.user.id;
    }

    transfer.status = status;

    if (status === 'COMPLETED') {
      const now = new Date();
      transfer.acknowledgedAt = now;
      transfer.completedAt = now;
    }

    await transfer.save();
    await transfer.populate('sender', 'username email');
    await transfer.populate('receiver', 'username email');

    return res.status(200).json({
      success: true,
      message: `Transfer status updated to ${status}`,
      transfer,
    });
  } catch (error) {
    return next(error);
  }
};
