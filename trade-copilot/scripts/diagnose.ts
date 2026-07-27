/**
 * Signal-level diagnostics for a bar file: how many raw signals each setup produced before the rule
 * engine touched them, and the ATR/relative-volume distribution that gates them.
 *
 * Answers "why did this setup never fire?" — which a backtest report showing 0 trades cannot.
 */
import { readFileSync } from 'node:fs';
import { computeFeatures, MIN_BARS_FOR_SIGNALS } from '../src/lib/signals/features';
import { openingRangeBreakout, vwapReclaim, emaPullbackContinuation } from '../src/lib/signals/setups';
import { requireInstrument } from '../src/lib/config/instruments';
import { sessionDateKey, minutesSinceOpen } from '../src/lib/time';
import type { Bar } from '../src/lib/types';

const [file, symbolArg] = process.argv.slice(2);
if (!file) throw new Error('usage: tsx scripts/diagnose.ts <bars.json> [SYMBOL]');
const symbol = (symbolArg ?? 'MSFT').toUpperCase();

const bySymbol = JSON.parse(readFileSync(file, 'utf8')) as Record<string, Bar[]>;
const bars = bySymbol[symbol] ?? [];
const instrument = requireInstrument(symbol);

const counts = { opening_range_breakout: 0, vwap_reclaim: 0, ema_pullback_continuation: 0 };
const atrs: number[] = [];
const relVols: number[] = [];
let evaluated = 0;
let belowAtrFloor = 0;
/** Bars where an ORB was structurally possible: range complete, inside the chase window. */
let orbWindow = 0;
let orbBeyondRange = 0;
let orbTooExtended = 0;

for (let i = MIN_BARS_FOR_SIGNALS; i < bars.length; i += 1) {
  const window = bars.slice(Math.max(0, i + 1 - 400), i + 1);
  const f = computeFeatures(symbol, window);
  if (!f) continue;
  evaluated += 1;
  if (f.atr14 !== null) {
    atrs.push(f.atr14);
    if (f.atr14 < instrument.minAtr) belowAtrFloor += 1;
  }
  if (f.relVol !== null) relVols.push(f.relVol);

  if (openingRangeBreakout(f)) counts.opening_range_breakout += 1;
  if (vwapReclaim(f)) counts.vwap_reclaim += 1;
  if (emaPullbackContinuation(f)) counts.ema_pullback_continuation += 1;

  // Why ORB stayed quiet: was price even outside the opening range in the window?
  const or = f.or15;
  if (or?.complete && f.minutesSinceOpen >= 15 && f.minutesSinceOpen <= 120 && f.atr14) {
    orbWindow += 1;
    const beyond = f.last.c > or.high + 0.1 * f.atr14 || f.last.c < or.low - 0.1 * f.atr14;
    if (beyond) {
      orbBeyondRange += 1;
      const extension = f.last.c > or.high ? f.last.c - or.high : or.low - f.last.c;
      if (extension > f.atr14) orbTooExtended += 1;
    }
  }
}

const pctile = (values: number[], p: number): number => {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] as number;
};

const sessions = [...new Set(bars.map((b) => sessionDateKey(b.t)))];
console.log(`${symbol}: ${bars.length} bars over ${sessions.length} session dates (${sessions.join(', ')})`);
console.log(`bars evaluated after warm-up: ${evaluated}`);
console.log(`\nATR(14): p10=${pctile(atrs, 0.1).toFixed(3)} median=${pctile(atrs, 0.5).toFixed(3)} p90=${pctile(atrs, 0.9).toFixed(3)}`);
console.log(`minAtr floor for ${symbol}: ${instrument.minAtr} → ${belowAtrFloor}/${atrs.length} bars below it (${((belowAtrFloor / atrs.length) * 100).toFixed(1)}%)`);
console.log(`rel volume: median=${pctile(relVols, 0.5).toFixed(2)} p90=${pctile(relVols, 0.9).toFixed(2)} p99=${pctile(relVols, 0.99).toFixed(2)}`);
console.log(`\nraw signals (before the rule engine):`);
for (const [setup, n] of Object.entries(counts)) console.log(`  ${setup}: ${n}`);
console.log(`\nORB funnel:`);
console.log(`  bars in the ORB window (range complete, <=120m in): ${orbWindow}`);
console.log(`  ...of which closed beyond the range edge: ${orbBeyondRange}`);
console.log(`  ...of which were already >1 ATR extended (a chase, rejected): ${orbTooExtended}`);

const firstOpen = bars.find((b) => minutesSinceOpen(b.t) === 0);
console.log(`\nfirst full session in the file starts at bar index ${firstOpen ? bars.indexOf(firstOpen) : -1}`);

// Extension distribution at the moment price closes beyond the opening range, in ATRs. This is the
// number the ORB chase filter is compared against, so it decides whether the filter is calibrated.
const extensions: number[] = [];
for (let i = MIN_BARS_FOR_SIGNALS; i < bars.length; i += 1) {
  const f = computeFeatures(symbol, bars.slice(Math.max(0, i + 1 - 400), i + 1));
  if (!f?.or15?.complete || !f.atr14) continue;
  if (f.minutesSinceOpen < 15 || f.minutesSinceOpen > 120) continue;
  const or = f.or15;
  const beyond =
    f.last.c > or.high ? f.last.c - or.high : f.last.c < or.low ? or.low - f.last.c : null;
  if (beyond !== null && beyond > 0.1 * f.atr14) extensions.push(beyond / f.atr14);
}
console.log(`\nORB extension beyond the range, in ATRs (n=${extensions.length}):`);
for (const p of [0.1, 0.25, 0.5, 0.75, 0.9]) {
  console.log(`  p${(p * 100).toFixed(0)}: ${pctile(extensions, p).toFixed(2)} ATR`);
}
console.log(`  current cap: 1.00 ATR → passes ${extensions.filter((e) => e <= 1).length}/${extensions.length}`);

// How many bars are TRUE range crossings (previous close inside the range, this close outside)?
// The current setup tests only "close is outside the range", which stays true for the rest of the
// session once price has left it — so the extension cap ends up doing crossing detection by proxy.
let crossings = 0;
let crossingsWithVolume = 0;
for (let i = MIN_BARS_FOR_SIGNALS; i < bars.length; i += 1) {
  const f = computeFeatures(symbol, bars.slice(Math.max(0, i + 1 - 400), i + 1));
  if (!f?.or15?.complete || !f.atr14 || !f.prev || f.relVol === null) continue;
  if (f.minutesSinceOpen < 15 || f.minutesSinceOpen > 120) continue;
  const or = f.or15;
  const prevInside = f.prev.c <= or.high && f.prev.c >= or.low;
  const nowOutside = f.last.c > or.high + 0.1 * f.atr14 || f.last.c < or.low - 0.1 * f.atr14;
  if (prevInside && nowOutside) {
    crossings += 1;
    if (f.relVol >= 1.5) crossingsWithVolume += 1;
  }
}
console.log(`\ntrue range crossings (prev close inside → this close outside): ${crossings}`);
console.log(`  ...with rel-volume >= 1.5: ${crossingsWithVolume}`);
