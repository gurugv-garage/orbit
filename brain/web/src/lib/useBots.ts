import { useCallback, useEffect, useState } from 'react';
import { api } from './station';
import { useStationEvents } from './useStation';
import type { BotInfo } from './protocol';

/**
 * Live bot directory. Polls /api/bots (so ip/lastSeen stay fresh) and refreshes
 * immediately on any `station`-topic event (peer join/leave, bot-updated).
 * Shared by the always-on sidebar status and the Overview view.
 */
export function useBots(pollMs = 4000): BotInfo[] {
  const [bots, setBots] = useState<BotInfo[]>([]);

  const refresh = useCallback(() => {
    api.get<BotInfo[]>('/bots').then(setBots).catch(() => {});
  }, []);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, pollMs);
    return () => clearInterval(t);
  }, [refresh, pollMs]);

  useStationEvents('station', useCallback(() => refresh(), [refresh]));

  return bots;
}

/** A 1s tick for live "seen Ns ago" relative-time rendering. */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

export function relTime(ts: number, now: number): string {
  // FUTURE times read forwards. The clamp used to floor everything ahead of now
  // to zero, so an errand expiring in 40 hours rendered as "just now" — the
  // reading is not merely imprecise, it is the opposite of the truth.
  const ahead = ts > now;
  const s = Math.round(Math.abs(now - ts) / 1000);
  if (s < 2) return 'just now';
  const say = s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m`
    : s < 86_400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86_400)}d`;
  return ahead ? `in ${say}` : `${say} ago`;
}

/** Humanize a millisecond duration knob/value: 300000 → "5m", 3600000 → "1h". The one
 *  shared duration formatter — modules were each rolling their own s/m/h ladder. */
export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${+(ms / 60_000).toFixed(1)}m`.replace('.0m', 'm');
  return `${+(ms / 3_600_000).toFixed(1)}h`.replace('.0h', 'h');
}
