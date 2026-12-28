require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const connectDB = require('./config/db');
const errorHandler = require('./middleware/errorHandler');
const userRoutes = require('./routes/userRoutes');
const dropRoutes = require('./routes/dropRoutes');
const paymentRoutes = require('./routes/paymentRoutes');

const { setGetIO: setDropIO } = require('./controllers/dropController');
const { setGetIO: setPaymentIO } = require('./controllers/paymentController');
const { startExpiryWorker, setIO: setWorkerIO } = require('./workers/expiryWorker');

const app = express();
const server = http.createServer(app);

const getAllowedOrigins = () => {
  const origins = new Set(['http://localhost:5173', 'http://localhost:3000']);
  if (process.env.CLIENT_URL) {
    for (const url of process.env.CLIENT_URL.split(',')) {
      const trimmed = url.trim();
      if (trimmed) origins.add(trimmed);
    }
  }
  for (const host of [
    process.env.VERCEL_URL,
    process.env.VERCEL_BRANCH_URL,
    process.env.VERCEL_PROJECT_PRODUCTION_URL,
  ]) {
    if (host) origins.add(`https://${host}`);
  }
  return origins;
};

const isOriginAllowed = (origin, reqHost) => {
  if (!origin) return true;
  if (getAllowedOrigins().has(origin)) return true;
  if (reqHost && (origin === `https://${reqHost}` || origin === `http://${reqHost}`)) {
    return true;
  }
  if (process.env.NODE_ENV !== 'production' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
    return true;
  }
  return false;
};

const io = new Server(server, {
  cors: {
    origin: (origin, callback) => {
      callback(null, isOriginAllowed(origin));
    },
    methods: ['GET', 'POST'],
  },
});

app.use((req, res, next) => {
  const reqHost = req.headers['x-forwarded-host'] || req.headers.host;
  cors({
    origin: (origin, callback) => {
      callback(null, isOriginAllowed(origin, reqHost));
    },
  })(req, res, next);
});
app.use(express.json());

let initPromise = null;

const ensureReady = async () => {
  if (!initPromise) {
    initPromise = (async () => {
      await connectDB();

      // Auto-seed inventory on first run
      const Inventory = require('./models/Inventory');
      const existing = await Inventory.findOne();
      if (!existing) {
        await new Inventory({ total: 20, available: 20 }).save();
        console.log('Inventory seeded: 20 sneakers.');
      }
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
};

app.use(async (req, res, next) => {
  try {
    await ensureReady();
    next();
  } catch (err) {
    next(err);
  }
});

app.use('/api/users', userRoutes);
app.use('/api/drop', dropRoutes);
app.use('/api/payment', paymentRoutes);
app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

app.use(errorHandler);

io.on('connection', (socket) => {
  console.log(`Socket connected: ${socket.id}`);

  // Client joins their own room to receive targeted updates
  socket.on('join', (userId) => {
    if (userId) socket.join(`user:${userId}`);
  });

  socket.on('disconnect', () => {
    console.log(`Socket disconnected: ${socket.id}`);
  });
});

const getIO = () => io;
setDropIO(getIO);
setPaymentIO(getIO);
setWorkerIO(io);

const PORT = process.env.PORT || 5000;

const start = async () => {
  await ensureReady();
  startExpiryWorker();

  server.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
};

if (require.main === module) {
  start().catch((err) => {
    console.error('Failed to start:', err);
    process.exit(1);
  });
}

module.exports = server;
