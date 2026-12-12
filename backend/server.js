const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const path = require('path');
require('dotenv').config();
require('dotenv').config({ path: path.join(__dirname, '.env') });
const { connectDB, getDatabaseInfo } = require('./config/db');

const app = express();
const PORT = process.env.PORT || 5000;

// ─── CORS Configuration ───────────────────────────────────────────────────────
const allowedOrigins = [
  process.env.FRONTEND_URL,
  'https://a2-cravings.vercel.app',
  'https://a2-cravings-7am1.vercel.app',
  'http://localhost:3001',
  'http://127.0.0.1:3001',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
].filter(Boolean);

const corsOptions = {
  origin: function (origin, callback) {
    // Allow requests with no origin (e.g. mobile apps, curl, Postman, server-to-server)
    if (!origin) return callback(null, true);

    if (allowedOrigins.includes(origin)) {
      return callback(null, true);
    }

    // Allow any localhost / 127.0.0.1 origin in local development
    if (origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:')) {
      return callback(null, true);
    }

    callback(new Error(`Origin ${origin} not allowed by CORS`));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Accept'],
};

app.use(cors(corsOptions));
app.use(express.json());

// ─── Vercel Path Restoration Middleware ──────────────────────────────────────
app.use((req, res, next) => {
  const realPath = req.headers['x-matched-path'] || req.headers['x-forwarded-url'];
  if ((req.url === '/server.js' || req.url === '/index.js' || req.path === '/server.js') && realPath) {
    req.url = realPath;
  }
  next();
});

// ─── Database Readiness Middleware (Crucial for Vercel Serverless) ─────────────
app.use(async (req, res, next) => {
  if (req.path === '/api/health' || req.path === '/health' || req.path === '/') {
    return next();
  }

  try {
    if (mongoose.connection.readyState !== 1) {
      await connectDB();
    }
    next();
  } catch (err) {
    console.error('❌ Database connection middleware error, retrying once...', err.message);
    try {
      // Short delay for cold-start serverless spikes before retry
      await new Promise((r) => setTimeout(r, 350));
      await connectDB();
      return next();
    } catch (retryErr) {
      console.error('❌ Second database connection attempt failed:', retryErr.message);
      return res.status(503).json({
        success: false,
        message: 'Database connection failed',
        error: retryErr.message,
      });
    }
  }
});

// ─── Health Check Endpoint ────────────────────────────────────────────────────
const handleHealth = (req, res) => {
  const dbInfo = getDatabaseInfo();

  res.status(200).json({
    status: 'ok',
    server: 'running',
    database: dbInfo.status,
    databaseName: dbInfo.databaseName,
    environment: dbInfo.environment,
    corsOrigins: allowedOrigins,
    timestamp: new Date().toISOString(),
  });
};

app.get('/api/health', handleHealth);
app.get('/health', handleHealth);
app.get('/', handleHealth);

// ─── Routes ───────────────────────────────────────────────────────────────────
const categoryRoutes = require('./routes/categoryRoutes');
const productRoutes = require('./routes/productRoutes');
const orderRoutes = require('./routes/orderRoutes');
const adminRoutes = require('./routes/adminRoutes');
const authRoutes = require('./routes/authRoutes');
const deliveryAreaRoutes = require('./routes/deliveryAreaRoutes');

app.use('/api/categories', categoryRoutes);
app.use('/categories', categoryRoutes);
app.use('/api/products', productRoutes);
app.use('/products', productRoutes);
app.use('/api/orders', orderRoutes);
app.use('/orders', orderRoutes);
app.use('/api/admin', adminRoutes);
app.use('/admin', adminRoutes);
app.use('/api/auth', authRoutes);
app.use('/auth', authRoutes);
app.use('/api/delivery-areas', deliveryAreaRoutes);
app.use('/delivery-areas', deliveryAreaRoutes);

// ─── One-Time Secure Migration Endpoint (A2Cravings DB) ──────────────────────
app.post('/api/admin/migrate-a2cravings', async (req, res) => {
  try {
    const key = req.headers['x-migration-key'];
    if (!process.env.JWT_SECRET || key !== process.env.JWT_SECRET) {
      return res.status(401).json({ success: false, message: 'Unauthorized migration request' });
    }
    const db = mongoose.connection.db;
    if (!db || db.databaseName !== 'A2Cravings') {
      return res.status(400).json({
        success: false,
        message: `Refusing to migrate: connected to "${db ? db.databaseName : 'none'}" instead of "A2Cravings"`,
      });
    }
    const payload = req.body || {};
    const results = {};
    for (const colName of ['categories', 'products', 'admins', 'deliveryareas', 'orders', 'users']) {
      const docs = Array.isArray(payload[colName]) ? payload[colName] : [];
      let inserted = 0;
      let skipped = 0;
      for (const rawDoc of docs) {
        const doc = { ...rawDoc };
        if (doc._id && typeof doc._id === 'string' && /^[0-9a-fA-F]{24}$/.test(doc._id)) {
          doc._id = new mongoose.Types.ObjectId(doc._id);
        }
        const existing = await db.collection(colName).findOne({ _id: doc._id });
        if (!existing) {
          await db.collection(colName).insertOne(doc);
          inserted++;
        } else {
          skipped++;
        }
      }
      results[colName] = { total: docs.length, inserted, skipped };
    }
    return res.status(200).json({ success: true, database: db.databaseName, results });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// ─── 404 Handler for unknown routes ──────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({ success: false, message: `Route not found: ${req.originalUrl}` });
});

// ─── Global Error Handler ────────────────────────────────────────────────────
app.use((err, req, res, next) => {
  if (err.message && err.message.includes('CORS')) {
    return res.status(403).json({ success: false, message: err.message });
  }
  console.error('Unhandled Server Error:', err);
  res.status(500).json({ success: false, message: 'Internal server error' });
});

// Export Express app for Vercel / serverless runtime & testing
module.exports = app;

// ─── MongoDB Connection + Server Start ───────────────────────────────────────
if (require.main === module) {
  connectDB()
    .then(() => {
      app.listen(PORT, () => {
        console.log(`🚀 Server running on http://localhost:${PORT}`);
        console.log(`🔍 Health check: http://localhost:${PORT}/api/health`);
      });
    })
    .catch((err) => {
      console.error('❌ MongoDB connection failed:', err.message);
      process.exit(1);
    });
} else {
  // Required as a module / serverless execution: initiate connection
  connectDB().catch((err) => {
    console.error('❌ Serverless MongoDB connection error:', err.message);
  });
}
