// Railway scheduler script
// This will run as a standalone service in Railway to trigger newsletter generation

// Add dotenv support for local development
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { readFileSync } from 'fs';
import { timingSafeEqual } from 'crypto';
import { config } from 'dotenv';

// Load environment variables from .env file when running locally
const __dirname = dirname(fileURLToPath(import.meta.url));
config({ path: join(__dirname, '.env') });

// Import required packages
import express from 'express';
import cron from 'node-cron';
import { initEnvironment, generateAndSendNewsletter, getIssueDateJST, isValidIssueDate, issueDateInfo } from './lib/newsletter.js';

// Parse command line arguments
const args = process.argv.slice(2);
const isTestMode = args.includes('--test');

// Create Express app
const app = express();
app.disable('x-powered-by');
const port = process.env.PORT || 3333;

const SITE_BASE_URL = (process.env.SITE_BASE_URL || 'https://hn-matome.pages.dev').replace(/\/+$/, '');
const SOCIAL_TIMEOUT_MS = 20000;

// ---------------------------------------------------------------------------
// Social posting
// ---------------------------------------------------------------------------

// Thumbnail for link cards (also served by the site as /og.png).
let OG_IMAGE = null;
try {
  OG_IMAGE = readFileSync(join(__dirname, 'assets', 'og.png'));
} catch {
  console.warn('assets/og.png not found; link cards will have no thumbnail');
}

// issueDate: YYYY-MM-DD (JST). highlights: top story titles, if known.
function buildAnnouncement(issueDate, highlights = []) {
  const { label } = issueDateInfo(issueDate);
  const url = `${SITE_BASE_URL}/${issueDate}`;
  const titles = highlights.filter(Boolean).join(' / ');
  const description = (titles ? `今回の話題: ${titles}` : 'Hacker Newsの前日の人気投稿とコメントを日本語でまとめました。').slice(0, 300);
  return {
    dateStr: issueDate,
    url,
    title: `HN 日々のまとめ - ${label}`,
    description,
    text: `HN 日々のまとめ更新！ ${url}`,
  };
}

const bluesky = {
  name: 'bluesky',
  isConfigured: () => Boolean(process.env.BLUESKY_HANDLE && process.env.BLUESKY_PASSWORD),
  async post({ text, url, title, description }) {
    // Use an App Password (Settings > Privacy and security > App passwords),
    // not the account password.
    const service = (process.env.BLUESKY_SERVICE || 'https://bsky.social').replace(/\/+$/, '');

    const authResponse = await fetch(`${service}/xrpc/com.atproto.server.createSession`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        identifier: process.env.BLUESKY_HANDLE,
        password: process.env.BLUESKY_PASSWORD,
      }),
      signal: AbortSignal.timeout(SOCIAL_TIMEOUT_MS),
    });
    if (!authResponse.ok) {
      throw new Error(`Bluesky auth failed: ${authResponse.status} ${authResponse.statusText}`);
    }
    const authData = await authResponse.json();

    // Bluesky does not fetch link previews itself; the client has to attach
    // an app.bsky.embed.external card (and upload the thumbnail as a blob).
    const external = { uri: url, title, description };
    if (OG_IMAGE) {
      try {
        const blobResponse = await fetch(`${service}/xrpc/com.atproto.repo.uploadBlob`, {
          method: 'POST',
          headers: { 'Content-Type': 'image/png', 'Authorization': `Bearer ${authData.accessJwt}` },
          body: OG_IMAGE,
          signal: AbortSignal.timeout(SOCIAL_TIMEOUT_MS),
        });
        if (!blobResponse.ok) throw new Error(`${blobResponse.status} ${blobResponse.statusText}`);
        external.thumb = (await blobResponse.json()).blob;
      } catch (e) {
        console.warn('Bluesky thumbnail upload failed, posting card without image:', e instanceof Error ? e.message : e);
      }
    }

    const urlStart = text.indexOf(url);
    const byteStart = Buffer.byteLength(text.substring(0, urlStart), 'utf8');
    const byteEnd = byteStart + Buffer.byteLength(url, 'utf8');

    const postResponse = await fetch(`${service}/xrpc/com.atproto.repo.createRecord`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${authData.accessJwt}`,
      },
      body: JSON.stringify({
        repo: authData.did,
        collection: 'app.bsky.feed.post',
        record: {
          $type: 'app.bsky.feed.post',
          text,
          langs: ['ja'],
          facets: [{
            index: { byteStart, byteEnd },
            features: [{ $type: 'app.bsky.richtext.facet#link', uri: url }],
          }],
          embed: { $type: 'app.bsky.embed.external', external },
          createdAt: new Date().toISOString(),
        },
      }),
      signal: AbortSignal.timeout(SOCIAL_TIMEOUT_MS),
    });
    if (!postResponse.ok) {
      throw new Error(`Bluesky post failed: ${postResponse.status} ${postResponse.statusText}`);
    }
    const postData = await postResponse.json();
    return { uri: postData.uri };
  },
};

const mastodon = {
  name: 'mastodon',
  isConfigured: () => Boolean(process.env.MASTODON_INSTANCE_URL && process.env.MASTODON_ACCESS_TOKEN),
  async post({ text, dateStr }) {
    // Token: Preferences > Development > New application, scope write:statuses only.
    const instance = process.env.MASTODON_INSTANCE_URL.replace(/\/+$/, '');
    const response = await fetch(`${instance}/api/v1/statuses`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.MASTODON_ACCESS_TOKEN}`,
        // Mastodon de-duplicates requests carrying the same key (for ~1 hour).
        'Idempotency-Key': `hn-matome-${dateStr}`,
      },
      body: JSON.stringify({
        status: text,
        visibility: process.env.MASTODON_VISIBILITY || 'public',
        language: 'ja',
      }),
      signal: AbortSignal.timeout(SOCIAL_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Mastodon post failed: ${response.status} ${response.statusText}`);
    }
    const data = await response.json();
    return { uri: data.url || data.uri };
  },
};

const POSTERS = [bluesky, mastodon];

// Post the announcement to every configured network. One failing network
// does not affect the others.
async function postToSocial(issueDate = getIssueDateJST(), highlights = []) {
  const announcement = buildAnnouncement(issueDate, highlights);
  const active = POSTERS.filter(p => p.isConfigured());
  const results = {};

  for (const p of POSTERS) {
    if (!p.isConfigured()) results[p.name] = { success: false, reason: 'not_configured' };
  }

  const settled = await Promise.allSettled(active.map(p => p.post(announcement)));
  settled.forEach((r, i) => {
    const name = active[i].name;
    if (r.status === 'fulfilled') {
      console.log(`Posted to ${name}:`, r.value.uri);
      results[name] = { success: true, ...r.value };
    } else {
      const error = r.reason instanceof Error ? r.reason.message : String(r.reason);
      console.error(`Error posting to ${name}:`, error);
      results[name] = { success: false, error };
    }
  });

  return { url: announcement.url, results };
}

// Generate the newsletter, then announce it. Announce only when a new issue
// was actually sent in this run; when today's issue already existed
// (skipped), nothing is posted, so a repeated trigger cannot spam followers.
async function generateNewsletterAndPost(issueDate = getIssueDateJST()) {
  try {
    console.log(`Starting newsletter generation for ${issueDate}...`);
    const newsletterResult = await generateAndSendNewsletter(issueDate);

    if (!newsletterResult.success) {
      console.log('Newsletter generation failed, skipping social posts');
      return { ...newsletterResult, social: { skipped: true, reason: 'newsletter_failed' } };
    }
    if (newsletterResult.skipped) {
      console.log('Issue already existed, skipping social posts');
      return { ...newsletterResult, social: { skipped: true, reason: 'already_sent' } };
    }

    const social = await postToSocial(newsletterResult.issueDate, newsletterResult.highlights);
    return { ...newsletterResult, social };
  } catch (error) {
    console.error('Error in newsletter generation and posting:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      social: { skipped: true, reason: 'newsletter_error' },
    };
  }
}

// ---------------------------------------------------------------------------
// HTTP endpoints
// ---------------------------------------------------------------------------

// Manual triggers require "Authorization: Bearer $TRIGGER_TOKEN".
// If TRIGGER_TOKEN is not set, manual triggers are disabled entirely.
function requireTriggerToken(req, res, next) {
  const expected = process.env.TRIGGER_TOKEN || '';
  if (expected.length < 32) {
    return res.status(403).json({ success: false, error: 'manual trigger disabled' });
  }
  const header = req.get('authorization') || '';
  const supplied = header.startsWith('Bearer ') ? header.slice(7) : '';
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return res.status(401).json({ success: false, error: 'unauthorized' });
  }
  next();
}

// Optional ?date=YYYY-MM-DD on manual triggers (to re-run a missed day).
// Defaults to yesterday in Japan time; today and future dates are rejected.
function issueDateFromRequest(req) {
  const requested = req.query.date;
  if (requested === undefined) return getIssueDateJST();
  if (typeof requested !== 'string' || !isValidIssueDate(requested) || requested > getIssueDateJST()) {
    return null;
  }
  return requested;
}

// Prevent two overlapping runs (e.g. cron + manual trigger).
let running = false;
async function runExclusive(fn) {
  if (running) return { success: false, error: 'a run is already in progress' };
  running = true;
  try {
    return await fn();
  } finally {
    running = false;
  }
}

// Minimal health check: no configuration details are exposed.
app.get('/', (req, res) => {
  res.type('text/plain').send(
    `HN Buddy scheduler: running${isTestMode ? ' (TEST MODE)' : ''}\nNext scheduled run: ${getNextRunTime()}\n`
  );
});

// Kept unauthenticated: used by an uptime monitor to keep the service awake.
app.get('/ping', (req, res) => {
  res.send('pong');
});

// Generate + send newsletter, then post to social networks.
app.post('/trigger', requireTriggerToken, async (req, res) => {
  const issueDate = issueDateFromRequest(req);
  if (!issueDate) return res.status(400).json({ success: false, error: 'date must be YYYY-MM-DD and not later than yesterday (JST)' });
  console.log(`Manual newsletter generation and posting triggered for ${issueDate}`);
  const result = await runExclusive(() => generateNewsletterAndPost(issueDate));
  res.status(result.success ? 200 : 500).json(result);
});

// Re-post the announcement only (e.g. after fixing a social network token).
app.post('/trigger/social', requireTriggerToken, async (req, res) => {
  const issueDate = issueDateFromRequest(req);
  if (!issueDate) return res.status(400).json({ success: false, error: 'date must be YYYY-MM-DD and not later than yesterday (JST)' });
  console.log(`Manual social posting triggered for ${issueDate}`);
  const result = await runExclusive(() => postToSocial(issueDate));
  res.json(result);
});

// ---------------------------------------------------------------------------
// Schedule
// ---------------------------------------------------------------------------

// Schedule: Run every day at 8:00 JST (23:00 UTC, since JST = UTC+9)
// In test mode, run every minute for easier testing
const CRON_SCHEDULE = isTestMode ? '* * * * *' : '0 23 * * *';

// node-cron 3.x has no nextDate(); compute it for the fixed daily schedule.
function getNextRunTime() {
  if (isTestMode) return 'every minute (TEST MODE)';
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 23, 0, 0));
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString();
}

// Print environment info on startup
console.log('======== HN BUDDY NEWSLETTER SCHEDULER ========');
console.log(`Starting scheduler on port ${port}`);
console.log(`Mode: ${isTestMode ? 'TEST' : 'NORMAL'}`);
initEnvironment(process.env);
for (const key of ['LISTMONK_API_URL', 'LISTMONK_API_KEY', 'GOOGLE_AI_API_KEY', 'TRIGGER_TOKEN']) {
  console.log(`${key}: ${process.env[key] ? '✓ configured' : '✗ not configured'}`);
}
for (const p of POSTERS) {
  console.log(`${p.name}: ${p.isConfigured() ? '✓ enabled' : '✗ disabled'}`);
}
console.log(`CRON SCHEDULE: ${CRON_SCHEDULE} (${isTestMode ? 'every minute - TEST MODE' : 'daily at 23:00 UTC (8:00 JST)'})`);
console.log('==============================================');

cron.schedule(CRON_SCHEDULE, async () => {
  console.log(`Newsletter generation and posting triggered by schedule at ${new Date().toISOString()}`);
  const result = await runExclusive(() => generateNewsletterAndPost());
  console.log('Scheduled newsletter and posting result:', JSON.stringify(result));
}, { timezone: 'Etc/UTC' });

app.listen(port, () => {
  console.log(`HN Buddy Newsletter scheduler running on port ${port}`);
});
