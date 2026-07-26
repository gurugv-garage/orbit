import { useCallback, useEffect, useState } from 'react';
import { api } from './station';
import { useStationEvents } from './useStation';

/** A live device that has dialed in but isn't bound to any bot yet
 *  (docs/modules/runtime-bot-binding.md). */
export interface UnclaimedDevice {
  id: string;
  kind?: string;
  label?: string;
  caps?: string[];
  ip?: string;
  build?: number;
  lastSeen: number;
  connectedAt: number;
}

/**
 * Live list of UNCLAIMED devices — connected peers with no bot binding,
 * waiting to be claimed onto a bot. Polls /api/bots/unclaimed and refreshes
 * on any `station`-topic event (a device joining/leaving or getting claimed).
 */
export function useUnclaimed(pollMs = 4000): { devices: UnclaimedDevice[]; refresh: () => void } {
  const [devices, setDevices] = useState<UnclaimedDevice[]>([]);

  const refresh = useCallback(() => {
    api.get<UnclaimedDevice[]>('/bots/unclaimed').then(setDevices).catch(() => {});
  }, []);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, pollMs);
    return () => clearInterval(t);
  }, [refresh, pollMs]);

  useStationEvents('station', useCallback(() => refresh(), [refresh]));

  return { devices, refresh };
}

/** Bind a device to a bot (claim it). */
export function claimDevice(deviceId: string, bot: string): Promise<unknown> {
  return api.post('/bots/bind', { deviceId, bot });
}

/** Forget a device's binding — it re-parks UNCLAIMED on its next hello. */
export function unbindDevice(deviceId: string): Promise<unknown> {
  return api.del(`/bots/bind/${encodeURIComponent(deviceId)}`);
}
