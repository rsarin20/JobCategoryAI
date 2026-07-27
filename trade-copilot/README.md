# Trade Co-Pilot

A **recommendation-only** intraday trade co-pilot for a small, fixed watchlist.

It watches price, volume and technical structure alongside market regime and news. When a
deterministic rule fires, it asks Claude to judge the setup and produces a **DAY-only** trade
instruction with rationale, built to a minimum reward-to-risk ratio, for a human to review and key
into a broker by hand.

**It never places trades. It has no broker connection. It carries nothing overnight.**
There is no order-submission code anywhere in this repository, and adding some would defeat the
point of the design.

---

## Watchlist v1

| Symbol | Type          | R target | Why                                                                     |
| ------ | ------------- | -------- | ----------------------------------------------------------------------- |
| MSFT   | `single_stock`| 3:1      | Company headlines matter; strict earnings guard; idiosyncratic range     |
| SPY    | `index_etf`   | 2:1      | Only macro news/regime moves it; compressed intraday range              |

**Instrument awareness** is not cosmetic — it changes behaviour:

- **single_stock** — ticker headlines are pulled and shown to the model; the earnings guard blocks
  new entries near a report.
- **index_etf** — the news module collapses into the regime module (`newsPolicy()` in
  `src/lib/config/instruments.ts`). A component's earnings is not SPY's event, so the earnings guard
  does not apply; the macro guard becomes the central one. Because index intraday range is small,
  SPY's R target starts at **2**, not 3 — and the backtest, not intuition, decides whether it moves.
- **Vehicle choice** — SPY over VOO. Same index, but SPY is far more liquid intraday (tighter
  spread, deeper book). VOO is a buy-and-hold vehicle, not a trading one.

## The 1:3 rule, and what actually protects you

- Every recommendation must reach its R target at a **real technical level**. If price would have to
  punch through resistance first, the engine returns `STAND_ASIDE` — it never manufactures a target.
- **Downside is controlled by the stop and the size, not by the target.**
  `shares = (equity × risk_pct) / (entry − stop)`, so every loss is the same small known amount.
- At 3:1 the pre-cost break-even hit rate is roughly **25%**. Most of these trades lose. That is the
  design, not a malfunction — and it only works if every loss really is one unit of risk, which is
  why the risk layer overrides the model rather than trusting it.
- **Scale-out** makes 3R realizable: 50% at 1.5R → stop to breakeven → runner to target. Every
  ticket states it explicitly, and the backtest reports what the plan was actually worth.
- Setups are momentum-biased on purpose. Mean-reversion rarely travels 3R.

---

## Architecture

```
[Data]         MarketData interface — Alpaca REST + websocket, or replay
   ↓
[Signals]      pure, unit-tested indicators → 3 setups → SignalEvent | null
   ↓
[Context]      regime (SPY/QQQ/XLK/VIX) + news + event-calendar guard
   ↓
[Rules]        session gate, event guard, cooldown, one-per-ticker, regime, reachability
   ↓
[LLM]          Claude, strict Zod-validated JSON, ≥ R target or STAND_ASIDE
   ↓
[Risk]         re-sizes, re-checks R, enforces daily limits — OVERRIDES the model
   ↓
[UI]           decision-first dashboard, copy-to-broker, no submit button
```

Everything above lives behind `runTick()` in `src/lib/tick.ts`. There is no other path that can
produce a recommendation — the cron route, the backtest and the tests all go through the same code.

### Cadence — decision for v1

**1-minute external cron, not Vercel Cron.** A Cloudflare Workers Cron Trigger (`worker/`) POSTs to
`/api/tick` every minute and filters to US market hours itself. The route runs one tick: pull bars →
compute signals → check rules → on a trigger call Claude → persist.

- LLM inference is 0.5–5s, so a 1-minute cadence is all this design can use anyway. This is not a
  scalper and cannot become one.
- External cron can drift or drop a firing under load. Acceptable at this cadence; not acceptable
  for anything time-critical.
- **Upgrade path:** if you ever want sub-minute reaction, replace cron + route with a single
  always-on worker holding the Alpaca websocket (own machine during market hours, an Oracle Cloud
  Always-Free VM, or Fly.io). The `MarketData` interface means no signal, rule, risk or LLM code
  changes — Vercel then only renders the dashboard.

### The setups (all momentum-biased, all validated or withheld)

| Setup                        | Trigger                                                                  | Stop                     |
| ---------------------------- | ------------------------------------------------------------------------ | ------------------------ |
| `opening_range_breakout`     | Close outside the 15m range, right side of VWAP, EMAs aligned, ≥1.5× rel-vol, not extended past 1 ATR | Below the breakout bar / range edge |
| `vwap_reclaim`               | ≥5 of 10 bars on the wrong side, then a volume-backed close through VWAP  | Recent swing             |
| `ema_pullback_continuation`  | 9 > 20 > 50 with price on the trend side of VWAP, dip into the 9EMA, close back out | Pullback swing    |

A structural stop wider than 2.5 ATR **rejects the setup** rather than being tightened. Never loosen
a stop to reach a target; never tighten one into the noise to manufacture a ratio.

---

## Running it

```bash
npm install
cp .env.example .env.local     # fill in keys — none may be NEXT_PUBLIC_
npm run test                   # 230+ unit and integration tests
npm run typecheck
npm run dev                    # http://localhost:3000
```

### Backtest — do not skip this

```bash
npm run backtest -- --symbol MSFT --days 30           # real Alpaca history
npm run backtest -- --symbol SPY --days 30 --target-r 2
npm run backtest -- --synthetic --sessions 40         # no keys needed; plumbing only
```

Replays history through the **same** signal, rule and risk engine, with every live limit in force,
and reports per setup: trigger count, target hit rate, win rate, average R, expectancy, max
drawdown, and what the scale-out plan was worth. Results land in `backtest-reports/` and
`src/data/approvals.json`.

**The gate:** a setup appears as an actionable recommendation in the dashboard only while
`approvals.json` marks it approved — which requires ≥20 trades and positive expectancy at its R
target. Everything else is rendered in a "held back — no passing backtest" section with the reason
visible. The repo ships with nothing approved, so a fresh clone recommends nothing until you have
run the harness on real data.

A synthetic run validates the plumbing, never the edge: a random walk has no structure to exploit.
The report says so on every synthetic run.

### Deploying

1. **Vercel** — import the repo, set the project root to `trade-copilot/`, add the environment
   variables from `.env.example` as server-side secrets.
2. **KV** — attach Vercel KV or Upstash Redis and set `KV_REST_API_URL` / `KV_REST_API_TOKEN`.
   Without it, risk counters and the recommendation log do not survive between serverless
   invocations, and `/api/health` reports the degradation.
3. **Cron** — `cd worker && wrangler deploy`, then
   `wrangler secret put CRON_SECRET` (same value as the app) and `wrangler secret put TICK_URL`.
4. `GET /api/health` — reports config, provider connectivity, store type, and whether any setup has
   passed the backtest gate.

---

## Security

- Every provider, Anthropic and news key is server-side only. `src/lib/config/env.ts` imports
  `server-only`, so a client component that touches it is a build error, and
  `assertNoClientExposedSecrets()` throws if any credential is named `NEXT_PUBLIC_*`.
- **No broker execution credentials exist anywhere**, because there is nothing to execute with.
- `POST /api/tick` requires a shared secret and refuses to run without one configured — an
  unauthenticated tick route is a way to burn the day's LLM budget.
- LLM calls are hard-capped per session (`RISK_MAX_LLM_CALLS`) and only fire on a rule trigger.
- The recommendation log is append-only and timestamped; user actions patch state, never rewrite it.

## Standing reminders

- Outputs are hypotheses, not validated alpha. **Paper-trade first** and measure the realized 3R hit
  rate against the backtest report.
- DAY-only. Nothing overnight. The dashboard surfaces a flatten-by-close warning near the bell.
- Fewer validated setups beat many unvalidated ones.
- Downside = stop + size (fixed). Upside = the R target + the runner. Never loosen the stop to force
  a 3R.

## Layout

```
src/lib/config/        instruments, risk limits, server-only env access
src/lib/marketdata/    MarketData interface, Alpaca, replay, rolling buffer
src/lib/signals/       indicators (pure) + the three setups
src/lib/context/       regime, news, event-calendar guard, prompt context
src/lib/rules/         the deterministic gate in front of the LLM
src/lib/llm/           JSON contract, prompts, Claude client, backtest stub
src/lib/risk/          sizing + code-enforced limits that override the model
src/lib/recommendations/  live validity lifecycle
src/lib/backtest/      trade simulator, harness, report, approval gate
src/lib/tick.ts        the one path from data to recommendation
src/app/api/           health, tick, state, recommendation actions
src/components/        decision-first dashboard
worker/                Cloudflare cron trigger
```
