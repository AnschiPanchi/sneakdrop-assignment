const mongoose = require('mongoose');
const Hold = require('../models/Hold');
const User = require('../models/User');
const holdService = require('../services/holdService');
const queueService = require('../services/queueService');
const inventoryService = require('../services/inventoryService');

let io;
let runningCheck = null;

const setIO = (socketIO) => {
  io = socketIO;
};

const processExpiredHold = async (expiredHold) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    // Atomic — if another worker already expired this, returns null and we skip
    const hold = await holdService.expireHold(expiredHold._id, session);
    if (!hold) {
      await session.abortTransaction();
      return;
    }

    let promotedHold = null;
    let promotedUserId = null;

    while (true) {
      const nextInQueue = await queueService.claimNextWaiting(session);
      if (!nextInQueue) break;

      const user = await User.findById(nextInQueue.userId).session(session);
      const existingHold = user
        ? await Hold.findOne({
            userId: nextInQueue.userId,
            status: 'HELD',
            expiresAt: { $gt: new Date() },
          }).session(session)
        : null;

      if (user && user.purchasedCount < 2 && !existingHold) {
        promotedHold = await holdService.createHold(nextInQueue.userId, session);
        promotedUserId = nextInQueue.userId;
        break;
      }
    }

    if (promotedHold) {
      await session.commitTransaction();

      console.log(`Hold expired. Promoted user ${promotedUserId} → hold ${promotedHold._id}`);

      if (io) {
        io.to(`user:${promotedUserId}`).emit('hold:update', {
          status: 'HELD',
          holdId: promotedHold._id,
          expiresAt: promotedHold.expiresAt,
        });
        io.emit('queue:update');
        io.emit('inventory:update');
      }
    } else {
      await inventoryService.incrementAvailable(session);
      await session.commitTransaction();
      console.log(`Hold expired for user ${expiredHold.userId}. Inventory restored.`);

      if (io) io.emit('inventory:update');
    }
  } catch (err) {
    await session.abortTransaction();
    console.error(`Error processing expired hold ${expiredHold._id}:`, err.message);
  } finally {
    session.endSession();
  }
};

const runExpiryCheck = async () => {
  if (runningCheck) return runningCheck;

  runningCheck = (async () => {
    try {
      const expiredHolds = await holdService.findExpiredHolds();
      for (const hold of expiredHolds) {
        await processExpiredHold(hold);
      }
    } catch (err) {
      console.error('Expiry worker error:', err.message);
    } finally {
      runningCheck = null;
    }
  })();

  return runningCheck;
};

const startExpiryWorker = () => {
  console.log('Expiry worker started.');
  setInterval(runExpiryCheck, 2000);
};

module.exports = { startExpiryWorker, runExpiryCheck, setIO };
