const express = require('express');
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

// ==========================================
// CONFIGURATION (Customize or use Environment Variables)
// ==========================================
const CONFIG = {
  brandNameEn: 'KabulTether',
  brandNameFa: 'کابل تتر',
  commissionPercent: Number(process.env.COMMISSION_PERCENT || 1.5), // 1.5% commission
  minUsdt: Number(process.env.MIN_USDT || 5),
  maxUsdt: Number(process.env.MAX_USDT || 5000),
  fallbackUsdtAfnRate: Number(process.env.FALLBACK_RATE || 66.0),
  hesabPayAccountName: process.env.HESABPAY_NAME || 'KabulTether Exchange',
  hesabPayAccountNumber: process.env.HESABPAY_NUMBER || '07027929038',
  adminKey: process.env.ADMIN_KEY || 'change-this-secret-key',
  rateCacheMs: 5 * 60 * 1000, // Refresh live rate every 5 minutes
};

const DATA_DIR = path.join(__dirname, 'data');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');

app.use(express.json({ limit: '64kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ==========================================
// STORAGE HELPERS
// ==========================================
function ensureStorage() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(ORDERS_FILE)) {
    fs.writeFileSync(ORDERS_FILE, JSON.stringify([], null, 2), 'utf8');
  }
}

function readOrders() {
  ensureStorage();
  try {
    const raw = fs.readFileSync(ORDERS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeOrders(orders) {
  ensureStorage();
  fs.writeFileSync(ORDERS_FILE, JSON.stringify(orders, null, 2), 'utf8');
}

function maskWallet(address) {
  if (!address || address.length < 10) return '****';
  return `${address.slice(0, 5)}...${address.slice(-4)}`;
}

// ==========================================
// REALISTIC LIVE MOCK FEED & SOCIAL PROOF ENGINE
// ==========================================
const BASE58_CHARS = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const HEX_CHARS = '0123456789abcdefABCDEF';
const REALISTIC_AMOUNTS = [
  25, 35, 45, 50, 65, 75, 85, 100, 120, 140, 150, 175,
  200, 225, 250, 300, 320, 350, 400, 450, 500, 620, 750, 850, 1000, 1250
];

function randomChars(charset, len) {
  let out = '';
  for (let i = 0; i < len; i++) {
    out += charset[crypto.randomInt(0, charset.length)];
  }
  return out;
}

function generateUniqueWallet(network) {
  if (network === 'BEP20') {
    return '0x' + randomChars(HEX_CHARS, 40);
  }
  return 'T' + randomChars(BASE58_CHARS, 33);
}

function generateMockTransfer(timestamp) {
  const network = crypto.randomInt(0, 100) < 76 ? 'TRC20' : 'BEP20';
  const walletAddress = generateUniqueWallet(network);
  const usdtAmount = REALISTIC_AMOUNTS[crypto.randomInt(0, REALISTIC_AMOUNTS.length)];
  const txHash = randomChars('0123456789abcdef', 10);
  return {
    id: 'HP-' + crypto.randomInt(10500, 99999),
    walletAddress,
    walletMasked: maskWallet(walletAddress),
    network,
    usdtAmount,
    txShort: `${txHash.slice(0, 4)}...${txHash.slice(-4)}`,
    timestamp,
  };
}

// In-memory rolling state for prototype social proof & live payout feed
const mockState = {
  peoplePaid: 1482 + crypto.randomInt(0, 35),
  totalUsdtTransferred: 418950 + crypto.randomInt(100, 1800),
  avgDeliveryMins: 4,
  successRate: 99.8,
  feed: [],
  nextUpdateAt: 0,
};

function initMockFeed() {
  const now = Date.now();
  // Create 8 uniquely staggered realistic transactions from ~1m to ~48m ago
  const offsetsMins = [1, 4, 8, 13, 19, 27, 36, 47];
  mockState.feed = offsetsMins.map((mins) =>
    generateMockTransfer(now - mins * 60 * 1000 - crypto.randomInt(5, 50) * 1000)
  );
  mockState.nextUpdateAt = now + crypto.randomInt(14000, 22000);
}

function maybeAdvanceMockFeed() {
  if (mockState.feed.length === 0) {
    initMockFeed();
    return;
  }
  const now = Date.now();
  if (now >= mockState.nextUpdateAt) {
    const fresh = generateMockTransfer(now - crypto.randomInt(2, 12) * 1000);
    mockState.feed.unshift(fresh);
    if (mockState.feed.length > 10) {
      mockState.feed.pop();
    }
    mockState.peoplePaid += 1;
    mockState.totalUsdtTransferred += fresh.usdtAmount;
    mockState.nextUpdateAt = now + crypto.randomInt(14000, 24000);
  }
}

initMockFeed();

// ==========================================
// LIVE EXCHANGE RATE FETCHER (USD->AFN & USDT->USD)
// ==========================================
let rateCache = {
  usdtAfn: CONFIG.fallbackUsdtAfnRate,
  source: 'fallback',
  updatedAt: 0,
};

function fetchJson(url, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      { headers: { 'User-Agent': 'KabulTether/1.0' } },
      (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('Request timeout'));
    });
    req.on('error', reject);
  });
}

async function getLiveRate() {
  const now = Date.now();
  if (now - rateCache.updatedAt < CONFIG.rateCacheMs && rateCache.updatedAt > 0) {
    return rateCache;
  }

  try {
    const [fxData, usdtData] = await Promise.all([
      fetchJson('https://open.er-api.com/v6/latest/USD'),
      fetchJson('https://api.coingecko.com/api/v3/simple/price?ids=tether&vs_currencies=usd').catch(() => null),
    ]);

    const usdToAfn = fxData?.rates?.AFN;
    const usdtToUsd = usdtData?.tether?.usd || 1.0;

    if (typeof usdToAfn === 'number' && usdToAfn > 10) {
      rateCache = {
        usdtAfn: Number((usdToAfn * usdtToUsd).toFixed(2)),
        source: 'live',
        updatedAt: now,
      };
      return rateCache;
    }
  } catch (err) {
    console.warn('Rate fetch failed, using cached/fallback rate:', err.message);
  }

  if (rateCache.updatedAt === 0) {
    rateCache.updatedAt = now;
  }
  return rateCache;
}

function calculateQuote(usdtAmount, rateAfn) {
  const subtotalAfn = Math.round(usdtAmount * rateAfn);
  const commissionAfn = Math.round(subtotalAfn * (CONFIG.commissionPercent / 100));
  const totalAfn = subtotalAfn + commissionAfn;
  return {
    usdtAmount: Number(usdtAmount.toFixed(2)),
    rateAfn,
    commissionPercent: CONFIG.commissionPercent,
    subtotalAfn,
    commissionAfn,
    totalAfn,
  };
}

function isValidWallet(address, network) {
  if (typeof address !== 'string') return false;
  const trimmed = address.trim();
  if (network === 'TRC20') {
    return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(trimmed);
  }
  if (network === 'BEP20') {
    return /^0x[a-fA-F0-9]{40}$/.test(trimmed);
  }
  return false;
}

// ==========================================
// PUBLIC API ROUTES
// ==========================================
app.get('/api/config', async (req, res) => {
  const rate = await getLiveRate();
  res.json({
    brandNameEn: CONFIG.brandNameEn,
    brandNameFa: CONFIG.brandNameFa,
    rateAfn: rate.usdtAfn,
    rateSource: rate.source,
    rateUpdatedAt: rate.updatedAt,
    commissionPercent: CONFIG.commissionPercent,
    minUsdt: CONFIG.minUsdt,
    maxUsdt: CONFIG.maxUsdt,
    hesabPayAccountName: CONFIG.hesabPayAccountName,
    hesabPayAccountNumber: CONFIG.hesabPayAccountNumber,
  });
});

app.get('/api/recent-transfers', (req, res) => {
  maybeAdvanceMockFeed();

  const orders = readOrders();
  const realCompleted = orders
    .filter((o) => o.status === 'completed' && !o.demo)
    .map((o) => ({
      id: o.id,
      walletMasked: maskWallet(o.walletAddress),
      network: o.network,
      usdtAmount: o.usdtAmount,
      txShort: o.id,
      timestamp: o.completedAt || o.createdAt,
    }));

  const combined = [...realCompleted, ...mockState.feed]
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, 8);

  const realUsdtSum = realCompleted.reduce((acc, item) => acc + Number(item.usdtAmount || 0), 0);

  res.json({
    transfers: combined,
    stats: {
      peoplePaid: mockState.peoplePaid + realCompleted.length,
      totalUsdtTransferred: Math.round(mockState.totalUsdtTransferred + realUsdtSum),
      avgDeliveryMins: mockState.avgDeliveryMins,
      successRate: mockState.successRate,
    },
  });
});

app.post('/api/orders', async (req, res) => {
  const amount = Number(req.body?.usdtAmount);
  const network = req.body?.network === 'BEP20' ? 'BEP20' : 'TRC20';
  const walletAddress = String(req.body?.walletAddress || '').trim();

  if (!Number.isFinite(amount) || amount < CONFIG.minUsdt || amount > CONFIG.maxUsdt) {
    return res.status(400).json({
      error: `Amount must be between ${CONFIG.minUsdt} and ${CONFIG.maxUsdt} USDT.`,
      errorCode: 'INVALID_AMOUNT',
    });
  }

  if (!isValidWallet(walletAddress, network)) {
    return res.status(400).json({
      error: `Invalid ${network} wallet address.`,
      errorCode: 'INVALID_WALLET',
    });
  }

  const rate = await getLiveRate();
  const quote = calculateQuote(amount, rate.usdtAfn);
  const id = 'HP-' + crypto.randomInt(10000, 99999);

  const newOrder = {
    id,
    walletAddress,
    network,
    usdtAmount: quote.usdtAmount,
    rateAfn: quote.rateAfn,
    commissionPercent: quote.commissionPercent,
    subtotalAfn: quote.subtotalAfn,
    commissionAfn: quote.commissionAfn,
    afnTotal: quote.totalAfn,
    receiptId: null,
    status: 'awaiting_receipt',
    createdAt: Date.now(),
    completedAt: null,
  };

  const orders = readOrders();
  orders.push(newOrder);
  writeOrders(orders);

  res.status(201).json({
    order: {
      id: newOrder.id,
      walletAddress: newOrder.walletAddress,
      network: newOrder.network,
      usdtAmount: newOrder.usdtAmount,
      rateAfn: newOrder.rateAfn,
      commissionPercent: newOrder.commissionPercent,
      subtotalAfn: newOrder.subtotalAfn,
      commissionAfn: newOrder.commissionAfn,
      afnTotal: newOrder.afnTotal,
      status: newOrder.status,
      createdAt: newOrder.createdAt,
    },
  });
});

app.post('/api/orders/:id/receipt', (req, res) => {
  const orderId = String(req.params.id || '').trim();
  const receiptId = String(req.body?.receiptId || '').trim();

  if (!/^[a-zA-Z0-9\-_]{4,40}$/.test(receiptId)) {
    return res.status(400).json({
      error: 'Please enter a valid HesabPay receipt number (4-40 characters).',
      errorCode: 'INVALID_RECEIPT',
    });
  }

  const orders = readOrders();
  const duplicate = orders.find(
    (o) => o.receiptId && o.receiptId.toLowerCase() === receiptId.toLowerCase() && o.id !== orderId
  );
  if (duplicate) {
    return res.status(409).json({
      error: 'This receipt number has already been submitted.',
      errorCode: 'DUPLICATE_RECEIPT',
    });
  }

  const index = orders.findIndex((o) => o.id === orderId);
  if (index === -1) {
    return res.status(404).json({ error: 'Order not found.', errorCode: 'NOT_FOUND' });
  }

  orders[index].receiptId = receiptId;
  orders[index].status = 'pending';
  orders[index].receiptSubmittedAt = Date.now();
  writeOrders(orders);

  const o = orders[index];
  res.json({
    order: {
      id: o.id,
      walletAddress: o.walletAddress,
      network: o.network,
      usdtAmount: o.usdtAmount,
      afnTotal: o.afnTotal,
      receiptId: o.receiptId,
      status: o.status,
      createdAt: o.createdAt,
    },
  });
});

app.get('/api/orders/:id', (req, res) => {
  const orderId = String(req.params.id || '').trim();
  const orders = readOrders();
  const o = orders.find((item) => item.id === orderId);
  if (!o) {
    return res.status(404).json({ error: 'Order not found.' });
  }
  res.json({
    order: {
      id: o.id,
      walletAddress: o.walletAddress,
      network: o.network,
      usdtAmount: o.usdtAmount,
      rateAfn: o.rateAfn,
      subtotalAfn: o.subtotalAfn,
      commissionAfn: o.commissionAfn,
      afnTotal: o.afnTotal,
      receiptId: o.receiptId,
      status: o.status,
      createdAt: o.createdAt,
      completedAt: o.completedAt,
    },
  });
});

// ==========================================
// ADMIN API (Verify receipts & mark completed)
// ==========================================
function requireAdmin(req, res, next) {
  const key = req.headers['x-admin-key'] || req.query.key;
  if (!key || key !== CONFIG.adminKey) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

app.get('/api/admin/orders', requireAdmin, (req, res) => {
  const orders = readOrders()
    .filter((o) => !o.demo)
    .sort((a, b) => b.createdAt - a.createdAt);
  res.json({ orders });
});

app.post('/api/admin/orders/:id/status', requireAdmin, (req, res) => {
  const { status } = req.body || {};
  if (!['pending', 'completed', 'rejected'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }

  const orders = readOrders();
  const idx = orders.findIndex((o) => o.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Order not found' });

  orders[idx].status = status;
  if (status === 'completed') {
    orders[idx].completedAt = Date.now();
  }
  writeOrders(orders);

  res.json({ order: orders[idx] });
});

app.listen(PORT, '0.0.0.0', () => {
  ensureStorage();
  console.log(`Server running on http://0.0.0.0:${PORT}`);
});
