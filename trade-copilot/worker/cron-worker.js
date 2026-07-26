/**
 * Cloudflare Worker — 1-minute cron trigger for the monitor tick.
 *
 * Why this and not Vercel Cron: the tick has to run every minute, but only during US market hours,
 * and Vercel's cron model is a poor fit for that cadence. A Workers Cron Trigger is free, fires on
 * the minute, and keeps the scheduling concern outside the app.
 *
 * Deploy:
 *   wrangler deploy
 *   wrangler secret put CRON_SECRET      # must equal the app's CRON_SECRET
 *   wrangler secret put TICK_URL         # https://<your-app>.vercel.app/api/tick
 *
 * Timing caveat: external cron can drift or drop a firing under load. That is acceptable at a
 * 1-minute cadence with an LLM in the loop — it is NOT acceptable for anything time-critical. If
 * you ever need sub-minute reaction, replace this with an always-on worker holding the Alpaca
 * websocket; the `MarketData` interface means no signal, rule or risk code changes.
 */

/** Regular US equity session in UTC minutes, for both DST offsets. */
const SESSION = {
  // 09:30-16:00 ET is 13:30-20:00 UTC during EDT and 14:30-21:00 UTC during EST.
  edt: { start: 13 * 60 + 30, end: 20 * 60 },
  est: { start: 14 * 60 + 30, end: 21 * 60 },
};

function isMarketHours(date) {
  const day = date.getUTCDay();
  if (day === 0 || day === 6) return false;

  // Derive the actual ET offset rather than guessing the DST boundary dates.
  const etHour = Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hour: '2-digit',
      hour12: false,
    }).format(date),
  );
  const utcHour = date.getUTCHours();
  const offset = (utcHour - etHour + 24) % 24; // 4 during EDT, 5 during EST
  const window = offset === 4 ? SESSION.edt : SESSION.est;

  const minuteOfDay = utcHour * 60 + date.getUTCMinutes();
  return minuteOfDay >= window.start && minuteOfDay < window.end;
}

export default {
  async scheduled(event, env, ctx) {
    const now = new Date(event.scheduledTime);
    if (!isMarketHours(now)) return;

    ctx.waitUntil(
      fetch(env.TICK_URL, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.CRON_SECRET}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ source: 'cloudflare-cron', scheduledTime: event.scheduledTime }),
      })
        .then(async (response) => {
          if (!response.ok) {
            console.error('tick failed', response.status, await response.text());
          }
        })
        .catch((error) => console.error('tick request failed', error)),
    );
  },

  /** Manual trigger for smoke-testing the wiring. Does not bypass the app's own auth. */
  async fetch(request, env) {
    if (new URL(request.url).pathname !== '/run') {
      return new Response('trade-copilot cron worker', { status: 200 });
    }
    const response = await fetch(env.TICK_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.CRON_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'manual' }),
    });
    return new Response(await response.text(), { status: response.status });
  },
};
