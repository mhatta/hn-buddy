# HN Buddy Newsletter Scheduler

This is a standalone service that schedules and sends the daily HN Buddy newsletter.

## How it works

The scheduler runs as a separate service on Railway and:

1. Triggers daily at 8:00 UTC
2. Fetches latest Hacker News content
3. Generates an AI summary using Google Gemini
4. Creates and sends a campaign via Listmonk

## Project Structure

- `scheduler.js` - The main scheduler service that runs the cron job
- `lib/newsletter.js` - Newsletter generation code 
- `package.json` - Dependencies and configuration for Railway

## Local Testing

Before deploying to Railway, you can test locally:

1. Create a `.env` file in the `scripts` directory with:
   ```
   LISTMONK_API_URL=http://your-listmonk-url:9000
   LISTMONK_API_KEY=your-listmonk-api-key
   GOOGLE_AI_API_KEY=your-google-ai-api-key
   ```

2. Install dependencies:
   ```bash
   npm install
   ```

3. Run in test mode (runs every minute instead of daily):
   ```bash
   npm run test
   ```

4. Check the service and trigger a run manually:
   ```bash
   curl http://localhost:3333/
   curl -X POST -H "Authorization: Bearer $TRIGGER_TOKEN" http://localhost:3333/trigger
   ```

## Deployment to Railway

### Prerequisites

1. Install Railway CLI: `npm install -g @railway/cli`
2. Login to Railway: `railway login`

### Deployment Steps

1. Navigate to the scripts directory:
   ```bash
   cd scripts
   ```

2. Set up your Railway project:
   ```bash
   # Log in to Railway if you haven't already
   railway login

   # Create a new project (first time only)
   railway init
   # OR link to an existing project
   railway link
   ```

3. Create a service:
   ```bash
   # Create a new service named "scheduler" in your project
   railway add --service scheduler
   ```

4. Add necessary environment variables:
   ```bash
   # Set variables for your service
   railway variables --set "LISTMONK_API_URL=http://your-listmonk-url:9000" --set "LISTMONK_API_KEY=your-listmonk-api-key" --set "GOOGLE_AI_API_KEY=your-google-ai-api-key"
   ```

5. Deploy to Railway:
   ```bash
   railway up
   ```

6. Open the dashboard to verify deployment:
   ```bash
   railway open
   ```

## Managing the Scheduler

- **View logs**: `railway logs`
- **Restart service**: `railway redeploy`
- **Update service**: Make changes and run `railway up` again

## Testing

Manual triggers require `Authorization: Bearer $TRIGGER_TOKEN` and are disabled when `TRIGGER_TOKEN` is unset (or shorter than 32 characters).

- `POST /trigger` — generate and send the newsletter, then announce it on the configured social networks. If today's issue already exists, nothing is sent or posted.
- `POST /trigger/social` — post the announcement only (e.g. after fixing a social network token).
- Both accept `?date=YYYY-MM-DD` (a day in Japan time, not later than yesterday) to re-run a specific issue, e.g. after a failed morning run. Without it, the issue for yesterday (JST) is used, whatever time it is run.
- `GET /` — health check; `GET /ping` — keep-alive.

## Environment Variables

| Variable | Description | Required |
|----------|-------------|----------|
| `LISTMONK_API_URL` | URL of your Listmonk instance | Yes |
| `LISTMONK_API_KEY` | API key for Listmonk | Yes |
| `GOOGLE_AI_API_KEY` | Google AI API key for Gemini | Yes |
| `LISTMONK_LIST_IDS` | Comma-separated list IDs each issue is sent to (default: `1`) | No |
| `TRIGGER_TOKEN` | Secret for manual triggers (`openssl rand -hex 32`) | No (manual triggers disabled if unset) |
| `SITE_BASE_URL` | Public site URL used in announcements (default: `https://hn-matome.pages.dev`) | No |
| `BLUESKY_HANDLE` / `BLUESKY_PASSWORD` | Bluesky handle and **App Password** | No |
| `BLUESKY_SERVICE` | PDS URL (default: `https://bsky.social`) | No |
| `MASTODON_INSTANCE_URL` | e.g. `https://mastodon.social` | No |
| `MASTODON_ACCESS_TOKEN` | Access token with the `write:statuses` scope only | No |
| `MASTODON_VISIBILITY` | `public` (default), `unlisted`, `private` | No |
| `PORT` | Port for the service (default: 3333) | No |

## Customizing the Schedule

Edit the `CRON_SCHEDULE` variable in `scheduler.js` to change when the newsletter is sent. The default is `0 8 * * *` (daily at 8:00 UTC).

## Features

- **Daily Newsletters**: Automated daily digest of top Hacker News content
- **AI Summaries**: Uses Google Gemini AI to create conversational summaries
- **Listmonk Integration**: Sends newsletters via Listmonk email platform
- **Public Archive**: Automatically publishes newsletters to Listmonk's public archive
- **Railway Deployment**: Easy deployment to Railway's platform

## Listmonk Public Archive

The scheduler automatically publishes each newsletter to Listmonk's public archive. This creates a browsable collection of past newsletters that can be accessed without subscribing.

### Accessing the Archive

To view the public archive:

1. Go to your Listmonk instance's web interface
2. Navigate to the public pages (typically at `/public` or `/archive`)
3. Browse past newsletter issues by date

### Configuration

Public archiving is enabled by default. The following metadata is included:

- **Title**: The newsletter subject line
- **Description**: Brief description including the date
- **Tags**: "daily-digest", "hacker-news", and the date

To disable public archiving, edit `scripts/lib/newsletter.js` and change `archive: true` to `archive: false` in the `campaignPayload` object. 