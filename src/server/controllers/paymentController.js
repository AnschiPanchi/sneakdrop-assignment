const Hold = require('../models/Hold');
const paymentService = require('../services/paymentService');
const { runExpiryCheck } = require('../workers/expiryWorker');

let getIO;
const setGetIO = (fn) => { getIO = fn; };

const initiatePay = async (req, res, next) => {
  try {
    await runExpiryCheck();

    const { holdId } = req.body;

    if (!holdId) return res.status(400).json({ success: false, message: 'holdId is required.' });

    const hold = await Hold.findById(holdId);
    if (!hold) return res.status(404).json({ success: false, message: 'Hold not found.' });
    if (hold.status !== 'HELD') return res.status(409).json({ success: false, message: `Hold is ${hold.status}.` });
    if (new Date() > hold.expiresAt) return res.status(409).json({ success: false, message: 'Hold has expired.' });

    const { eventId } = await paymentService.initiatePayment(holdId, hold.userId);

    // Simulate async payment — in serverless mode, complete before returning so runtime doesn't freeze early
    const delay = Math.floor(Math.random() * 1500) + 500;
    if (process.env.VERCEL) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      const result = await paymentService.processWebhook(eventId, holdId, 'SUCCESS', getIO);
      if (result.payment?.status === 'FAILED') {
        return res.status(409).json({ success: false, message: 'Hold expired before payment completed.' });
      }
      return res.json({ success: true, message: 'Payment completed.', eventId, holdId });
    }

    setTimeout(async () => {
      try {
        await paymentService.processWebhook(eventId, holdId, 'SUCCESS', getIO);
      } catch (err) {
        console.error(`Webhook simulation error for ${eventId}:`, err.message);
      }
    }, delay);

    res.json({ success: true, message: 'Payment initiated.', eventId, holdId });
  } catch (err) {
    next(err);
  }
};

const handleWebhook = async (req, res, next) => {
  try {
    const { eventId, holdId, status } = req.body;

    if (!eventId || !holdId || !status) {
      return res.status(400).json({ success: false, message: 'eventId, holdId, and status are required.' });
    }

    const validStatuses = ['PENDING', 'SUCCESS', 'FAILED'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ success: false, message: `Invalid status: ${status}` });
    }

    const result = await paymentService.processWebhook(eventId, holdId, status, getIO);
    res.json({ success: true, alreadyProcessed: result.alreadyProcessed, payment: result.payment });
  } catch (err) {
    if (err.code === 11000) {
      return res.json({ success: true, alreadyProcessed: true });
    }
    next(err);
  }
};

module.exports = { initiatePay, handleWebhook, setGetIO };
