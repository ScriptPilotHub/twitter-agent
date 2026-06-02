import express from 'express';
import { approveAll, approveById, rejectById, getPendingSummary } from './approvals.js';
import { getDatabaseStats } from './replies.js';

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;

// Simple shared-secret auth so only you can hit these endpoints
const SECRET = process.env.CONTROL_SECRET || 'change-me';
function auth(req, res, next) {
  const key = req.query.key || req.headers['x-control-key'];
  if (key !== SECRET) return res.status(401).json({ error: 'unauthorized' });
  next();
}

// Health check — keeps Railway happy
app.get('/', (req, res) => {
  res.json({ status: 'running', service: 'moonsteps-twitter-agent' });
});

// See what's waiting for approval
app.get('/pending', auth, async (req, res) => {
  const pending = await getPendingSummary();
  res.json({ count: pending.length, items: pending });
});

// Approve everything queued
app.post('/approve-all', auth, async (req, res) => {
  const count = await approveAll();
  res.json({ approved: count });
});

// Approve one item
app.post('/approve/:id', auth, async (req, res) => {
  await approveById(req.params.id);
  res.json({ approved: req.params.id });
});

// Reject one item
app.post('/reject/:id', auth, async (req, res) => {
  const item = await rejectById(req.params.id);
  res.json({ rejected: req.params.id, item });
});

// Database growth stats
app.get('/stats', auth, async (req, res) => {
  const stats = await getDatabaseStats();
  res.json(stats);
});

export function startServer() {
  app.listen(PORT, () => {
    console.log(`Control server running on port ${PORT}`);
    console.log(`Approve all: POST /approve-all?key=YOUR_SECRET`);
    console.log(`See pending: GET /pending?key=YOUR_SECRET`);
  });
}
