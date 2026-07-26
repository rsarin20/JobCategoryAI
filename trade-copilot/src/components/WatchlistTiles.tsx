import type { WatchlistTile } from '@/lib/server/dashboard';
import { SETUP_LABELS, money, pct, signed } from './format';

/** Compact per-ticker state. Secondary information — it must never compete with the hero card. */
export function WatchlistTiles({ tiles }: { tiles: WatchlistTile[] }) {
  return (
    <section>
      <h2 className="mb-2 text-xs font-semibold uppercase tracking-wider text-ink-400">Watchlist</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        {tiles.map((tile) => (
          <div key={tile.symbol} className="rounded-lg border border-ink-700 bg-ink-900 px-4 py-3">
            <div className="flex items-baseline justify-between">
              <div className="flex items-baseline gap-2">
                <span className="text-lg font-semibold">{tile.symbol}</span>
                <span className="text-xs text-ink-400">
                  {tile.type === 'index_etf' ? 'index ETF' : 'single stock'}
                </span>
              </div>
              <div className="flex items-baseline gap-2">
                <span className="tabular text-lg">{tile.last === null ? '—' : money(tile.last)}</span>
                <span
                  className={`tabular text-sm ${
                    (tile.changePct ?? 0) > 0 ? 'text-long-400' : (tile.changePct ?? 0) < 0 ? 'text-short-400' : 'text-ink-400'
                  }`}
                >
                  {pct(tile.changePct)}
                </span>
              </div>
            </div>

            <dl className="mt-3 grid grid-cols-4 gap-2 text-xs">
              <Stat label="Rel vol" value={tile.relVol === null ? '—' : `${tile.relVol.toFixed(2)}x`} />
              <Stat label="vs VWAP" value={signed(tile.vwapDistance)} />
              <Stat label="vs OR" value={signed(tile.orbDistance)} />
              <Stat label="Spread" value={tile.spread === null ? '—' : money(tile.spread)} />
            </dl>

            <div className="mt-3 flex items-center gap-2 text-xs">
              <span
                className={`h-2 w-2 rounded-full ${tile.setupForming ? 'bg-warn-400' : 'bg-ink-600'}`}
                aria-hidden
              />
              <span className={tile.setupForming ? 'text-warn-400' : 'text-ink-400'}>
                {tile.setupForming
                  ? `${SETUP_LABELS[tile.formingLabel ?? ''] ?? tile.formingLabel} forming`
                  : 'no setup'}
              </span>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-ink-400">{label}</dt>
      <dd className="tabular text-ink-200">{value}</dd>
    </div>
  );
}
