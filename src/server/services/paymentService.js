const mongoose = require('mongoose');
const Payment = require('../models/Payment');
const Hold = require('../models/Hold');
const User = require('../models/User');
const { v4: uuidv4 } = require('uuid');

// Status priority — we never downgrade (SUCCESS can't go back to PENDING)
const STATUS_PRIORITY = { PENDING: 1, FAILED: 2, SUCCESS: 3 };

const initiatePayment = async (holdId, userId) => {
  const eventId = `pay_${uuidv4()}`;
  const payment = new Payment({ eventId, holdId, userId, status: 'PENDING' });
  await payment.save();
  return { eventId, holdId, userId };
};

const processWebhook = async (eventId, holdId, status, getIO) => {
  let payment = await Payment.findOne({ eventId });

  if (payment) {
    const currentPriority = STATUS_PRIORITY[payment.status] || 0;
    const newPriority = STATUS_PRIORITY[status] || 0;

    // Ignore duplicate or out-of-order lower-priority events
    if (newPriority <= currentPriority) {
      return { alreadyProcessed: true, payment };
    }

    payment.status = status;
    if (status !== 'PENDING') payment.processedAt = new Date();
    await payment.save();
  } else {
    const hold = await Hold.findById(holdId);
    if (!hold) throw new Error('Hold not found for payment webhook');

    payment = new Payment({
      eventId,
      holdId,
      userId: hold.userId,
      status,
      processedAt: status !== 'PENDING' ? new Date() : null,
    });
    await payment.save();
  }

  if (status === 'SUCCESS') {
    const completed = await completePurchase(holdId, payment.userId, getIO);
    if (!completed) {
      const latestHold = await Hold.findById(holdId);
      if (!latestHold || latestHold.status !== 'PURCHASED') {
        payment.status = 'FAILED';
        payment.processedAt = new Date();
        await payment.save();
      }
    }
  }

  return { alreadyProcessed: false, payment };
};

const completePurchase = async (holdId, userId, getIO) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    // Atomic transition — only succeeds if still HELD and unexpired
    const hold = await Hold.findOneAndUpdate(
      { _id: holdId, status: 'HELD', expiresAt: { $gt: new Date() } },
      { status: 'PURCHASED', purchasedAt: new Date() },
      { new: true, session }
    );

    if (!hold) {
      await session.abortTransaction();
      return null;
    }

    const user = await User.findByIdAndUpdate(
      userId,
      { $inc: { purchasedCount: 1 } },
      { new: true, session }
    );

    await session.commitTransaction();

    if (getIO) {
      const io = getIO();
      io.to(`user:${userId}`).emit('hold:update', {
        holdId: hold._id,
        status: 'PURCHASED',
        purchasedCount: user.purchasedCount,
      });
      io.emit('inventory:update');
      io.emit('payment:update');
    }

    return { hold, user };
  } catch (err) {
    await session.abortTransaction();
    throw err;
  } finally {
    session.endSession();
  }
};

module.exports = { initiatePayment, processWebhook, completePurchase };
