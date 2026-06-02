import cron from 'node-cron';
import Redis from 'ioredis';
import { generateDayQueue, postTweet, postThread } from './poster.js';
import { scanAndReply, dailyDiscoverySweep, getDatabaseStats } from './replies.js';
import { clearExpiredApprovals } from './state.js';
import { processApprovals } from './approvals.js';
import { pollEngagement } from './engagement.js';

const redis = new Redis(process.env.REDIS_URL);

const POST_TIMES = {
  '7:00am':  '0 7 * * *',
  '8:30am':  '30 8 * * *',
  '10:00am': '0 10 * * *',
  '11:30am': '30 11 * * *',
  '1:00pm':  '0 13 * * *',
  '2:30pm':  '30 14 * * *',
  '4:00pm':  '0 16 * * *',
  '5:30pm':  '30 17 * * *',
  '6:30pm':  '30 18 * * *',
  '8:00pm':  '0 20 * * *',
};

// Persist day queue to Redis so a restart doesn't wipe it
async function saveDayQueue(queue) {
  await redis.set('day-queue', JSON.stringify(queue));
  await redis.set('day-queue-date', new Date().toDateString());
}

async function loadDayQueue() {
  const raw = await redis.get('day-queue');
  const date = await redis.get('day-queue-date');
  // Only use it if it's from today
  if (raw && date === new Date().toDateString()) {
    return JSON.parse(raw);
  }
  return [];
}

// ─── GENERATE DAY QUEUE — 6:45am ──────────────────────────────────────────────
cron.schedule('45 6 * * *', async () => {
  console.log('Generating day queue...');
  try {
    const queue = await generateDayQueue();
    await saveDayQueue(queue);
    console.log(`Queue ready: ${queue.length} posts scheduled and saved.`);
  } catch (err) {
    console.error('Failed to generate day queue:', err.message);
  }
}, { timezone: 'America/New_York' });

// ─── POST AT EACH SCHEDULED SLOT ──────────────────────────────────────────────
Object.entries(POST_TIMES).forEach(([label, cronExp]) => {
  cron.schedule(cronExp, async () => {
    const queue = await loadDayQueue();
    const post = queue.find(p => p.time === label);
    if (!post) {
      console.log(`No post found for ${label}`);
      return;
    }

    try {
      if (post.isThread && post.threadParts?.length > 0) {
        await postThread(post.threadParts, 'thread');
      } else {
        await postTweet(post.content, post.type);
      }
    } catch (err) {
      console.error(`Post failed at ${label}:`, err.message);
    }
  }, { timezone: 'America/New_York' });
});

// ─── SCAN FOR REPLIES — every 30 min ──────────────────────────────────────────
cron.schedule('*/30 * * * *', async () => {
  console.log('Scanning for reply opportunities...');
  try {
    await scanAndReply();
  } catch (err) {
    console.error('Reply scan failed:', err.message);
  }
}, { timezone: 'America/New_York' });

// ─── PROCESS APPROVALS — every 2 min ──────────────────────────────────────────
cron.schedule('*/2 * * * *', async () => {
  try {
    await processApprovals();
  } catch (err) {
    console.error('Approval processing failed:', err.message);
  }
}, { timezone: 'America/New_York' });

// ─── POLL ENGAGEMENT — hourly ─────────────────────────────────────────────────
cron.schedule('15 * * * *', async () => {
  try {
    await pollEngagement();
  } catch (err) {
    console.error('Engagement poll failed:', err.message);
  }
}, { timezone: 'America/New_York' });

// ─── CLEAR EXPIRED APPROVALS — hourly ─────────────────────────────────────────
cron.schedule('0 * * * *', async () => {
  await clearExpiredApprovals();
}, { timezone: 'America/New_York' });

// ─── DAILY DISCOVERY SWEEP — 2am ──────────────────────────────────────────────
cron.schedule('0 2 * * *', async () => {
  try {
    await dailyDiscoverySweep();
    const stats = await getDatabaseStats();
    console.log(`Account DB: ${stats.total} total (${stats.seedAccounts} seed + ${stats.discoveredAccounts} discovered)`);
  } catch (err) {
    console.error('Discovery sweep failed:', err.message);
  }
}, { timezone: 'America/New_York' });

// ─── WEEKLY REPORT — Sunday 8am ───────────────────────────────────────────────
cron.schedule('0 8 * * 0', async () => {
  try {
    const { generateReport } = await import('./reports.js');
    await generateReport();
  } catch (err) {
    console.error('Report generation failed:', err.message);
  }
}, { timezone: 'America/New_York' });

console.log('Scheduler running. All cron jobs active.');
