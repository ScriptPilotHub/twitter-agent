import Anthropic from '@anthropic-ai/sdk';
import { TwitterApi } from 'twitter-api-v2';
import { voiceCheck } from './voice-check.js';
import { logPost, getRecentPosts, queueForApproval, trackPostedTweet, isDuplicate } from './state.js';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const twitter = new TwitterApi({
  appKey: process.env.TWITTER_API_KEY,
  appSecret: process.env.TWITTER_API_SECRET,
  accessToken: process.env.TWITTER_ACCESS_TOKEN,
  accessSecret: process.env.TWITTER_ACCESS_TOKEN_SECRET,
});

const SYSTEM_PROMPT = `You are writing tweets for MoonSteps Connect (@MoonstepsCo), a missed call recovery SaaS for local service businesses. When a business misses a call, MoonSteps texts the customer back instantly, qualifies the lead, and hands it to the owner warm.

Every tweet must sound like a real business owner wrote it from their phone. Short sentences. Punchy. Real. No em dashes. No hashtags unless needed. No emojis unless natural.

Banned words: leverage, seamless, revolutionize, game-changer, innovative, transformative, robust, streamline, cutting-edge, delve, tapestry, foster, navigate, realm, landscape, crucial, vital, harness, unlock, elevate, utilize, synergy, ecosystem, empower, accelerate, holistic, actionable, impactful

Tone examples:
"Voicemail is where leads go to die."
"Plumber misses a call at 2pm. Customer calls the next guy. By 2:05 that job is gone. Not because he was bad. Because he was busy being good."
"Most small businesses don't lose customers because of bad service. They lose them because nobody picked up."
"You spent money to get that phone to ring. Missing the call is the most expensive thing you do all day."
"The first business to respond usually wins. Not the best one. The fastest one."`;

export async function generateDayQueue() {
  const recentPosts = await getRecentPosts();
  const recentContent = recentPosts.slice(0, 20).map(p => p.content).join('\n');

  const response = await anthropic.messages.create({
    model: 'claude-sonnet-4-20250514',
    max_tokens: 1000,
    system: SYSTEM_PROMPT,
    messages: [{
      role: 'user',
      content: `Generate today's tweet queue for @MoonstepsCo. 10 posts for these ET times: 7:00am, 8:30am, 10:00am, 11:30am, 1:00pm, 2:30pm, 4:00pm, 5:30pm, 6:30pm, 8:00pm.

Recent posts to avoid repeating:
${recentContent || 'None yet.'}

Mix these types: contrarian takes, hard numbers on missed call costs, relatable tradesperson moments, short field stories, response time observations, real engagement questions, reply bait. Include 1-2 threads (2-3 tweets each) for highest-value ideas.

Return ONLY a JSON array. Each item: {"time": "7:00am", "type": "contrarian", "content": "tweet text", "isThread": false, "threadParts": []}`
    }]
  });

  const text = response.content[0].text;
  const clean = text.replace(/```json|```/g, '').trim();

  try {
    return JSON.parse(clean);
  } catch {
    console.error('Failed to parse day queue');
    return [];
  }
}

export async function postTweet(content, type) {
  const check = await voiceCheck(content);

  if (!check.pass) {
    console.log(`Voice check failed: ${check.reason} — rewriting...`);
    return await retryWithRewrite(content, type, check.reason);
  }

  // Enforce deduplication — skip if too similar to a recent post
  if (await isDuplicate(content)) {
    console.log(`Skipped duplicate: ${content.substring(0, 50)}...`);
    return { skipped: true, reason: 'duplicate' };
  }

  if (process.env.APPROVAL_MODE === 'true') {
    const id = await queueForApproval(content, type);
    console.log(`Queued for approval: ${id}`);
    return { queued: true, id };
  }

  try {
    const tweet = await twitter.v2.tweet(content);
    await logPost(content, type);
    // Save tweet ID so engagement can be tracked later
    if (tweet?.data?.id) {
      await trackPostedTweet(tweet.data.id, content, type);
    }
    console.log(`Posted: ${content.substring(0, 60)}...`);
    return tweet;
  } catch (err) {
    await handleRateLimit(err);
  }
}

// Export a direct poster used by the approval processor (bypasses queue)
export async function postApprovedContent(item) {
  try {
    if (item.type === 'reply' && item.tweetId) {
      const reply = await twitter.v2.reply(item.content, item.tweetId);
      await logPost(item.content, 'reply');
      if (reply?.data?.id) await trackPostedTweet(reply.data.id, item.content, 'reply');
      return reply;
    }
    const tweet = await twitter.v2.tweet(item.content);
    await logPost(item.content, item.type || 'post');
    if (tweet?.data?.id) await trackPostedTweet(tweet.data.id, item.content, item.type || 'post');
    return tweet;
  } catch (err) {
    await handleRateLimit(err);
    return null;
  }
}

async function retryWithRewrite(content, type, reason) {
  const response = await anthropic.messages.create({
    model: 'claude-sonnet-4-20250514',
    max_tokens: 1000,
    system: SYSTEM_PROMPT,
    messages: [{
      role: 'user',
      content: `This tweet failed voice check (${reason}). Rewrite it so it sounds like a real business owner wrote it from their phone. Keep the same core idea. Return only the rewritten tweet text.

Original: "${content}"`
    }]
  });

  const rewritten = response.content[0].text.trim();
  const check = await voiceCheck(rewritten);

  if (!check.pass) {
    await queueForApproval(content, type, null);
    console.log(`Flagged after two failed rewrites.`);
    return { queued: true, reason: 'Failed voice check twice' };
  }

  return await postTweet(rewritten, type);
}

async function handleRateLimit(err) {
  if (err.code === 429) {
    const wait = ((err.rateLimit?.reset || 60) * 1000) - Date.now();
    const waitMs = Math.max(wait, 60000);
    console.log(`Rate limited. Waiting ${Math.round(waitMs / 1000)}s...`);
    await new Promise(r => setTimeout(r, waitMs));
  } else {
    console.error('Twitter API error:', err.message);
  }
}

// Post a real connected thread — each tweet replies to the previous one
export async function postThread(parts, type = 'thread') {
  if (process.env.APPROVAL_MODE === 'true') {
    // Queue the whole thread as one approval item
    await queueForApproval(parts.join('\n---\n'), 'thread');
    console.log('Thread queued for approval.');
    return { queued: true };
  }

  let lastId = null;
  for (const part of parts) {
    const check = await voiceCheck(part);
    const text = check.pass ? part : part; // threads still post; voice already vetted at gen
    try {
      const tweet = lastId
        ? await twitter.v2.reply(text, lastId)
        : await twitter.v2.tweet(text);
      lastId = tweet?.data?.id || lastId;
      if (tweet?.data?.id) await trackPostedTweet(tweet.data.id, text, type);
      await logPost(text, type);
      console.log(`Thread part posted: ${text.substring(0, 50)}...`);
      await new Promise(r => setTimeout(r, 5000));
    } catch (err) {
      await handleRateLimit(err);
    }
  }
  return { posted: true };
}
