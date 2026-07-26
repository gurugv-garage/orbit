import { useCallback, useEffect, useState } from 'react';
import { useStationEvents } from '../lib/useStation';
import { useBots, useNow, relTime } from '../lib/useBots';
import { api } from '../lib/station';
import type { AgentEventDto, PeerInfo } from '../lib/protocol';

export function Overview() {
  const [peers, setPeers] = useState<PeerInfo[]>([]);
  const bots = useBots();
  const now = useNow();
  const [uptime, setUptime] = useState<number | null>(null);
  const [turns, setTurns] = useState(0);
  // REAL agent-session count (server truth), not "observed this UI session".
  const [brainBots, setBrainBots] = useState<Array<{ bot: string; sessionId: string | null; turnActive: boolean }>>([]);

  const refresh = useCallback(() => {
    api.get<PeerInfo[]>('/station/peers').then(setPeers).catch(() => {});
    api.get<{ uptimeSec: number }>('/station/health').then((h) => setUptime(h.uptimeSec)).catch(() => {});
    api.get<Array<{ bot: string; sessionId: string | null; turnActive: boolean }>>('/brain/bots').then(setBrainBots).catch(() => {});
  }, []);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 4000);
    return () => clearInterval(t);
  }, [refresh]);

  // station topic: peer join/leave → refresh peers/uptime
  useStationEvents('station', useCallback(() => refresh(), [refresh]));
  useStationEvents('obs', useCallback((e) => {
    const ev = e.payload as AgentEventDto;
    if (ev.kind === 'TurnStart') setTurns((n) => n + 1);
  }, []));

  const botsOnline = bots.filter((b) => b.components.some((c) => c.online)).length;
  const devices = peers.filter((p) => p.role === 'device');
  const consoles = peers.filter((p) => p.role === 'browser').length;
  const tasks = peers.filter((p) => (p.role as string) === 'task').length;
  const openSessions = brainBots.filter((b) => b.sessionId != null).length;
  const activeTurns = brainBots.filter((b) => b.turnActive).length;

  return (
    <section>
      <h2 className="title">Overview</h2>
      <p className="subtitle">Live state of the orbit fleet.</p>

      <div className="grid">
        <div className="card"><h3>Bots</h3><div className="stat">{botsOnline}<span className="muted" style={{ fontSize: 16 }}> / {bots.length}</span></div><div className="muted">online / total (bindings of components)</div></div>
        <div className="card"><h3>Components connected</h3><div className="stat">{devices.length}</div><div className="muted">{consoles} console{consoles === 1 ? '' : 's'} · {tasks} task{tasks === 1 ? '' : 's'}</div></div>
        <div className="card"><h3>Agent sessions</h3><div className="stat">{openSessions}</div><div className="muted">open now · {activeTurns} in a turn</div></div>
        <div className="card"><h3>Brain uptime</h3><div className="stat">{uptime == null ? '—' : fmtUptime(uptime)}</div><div className="muted">{turns} turns this console session</div></div>
      </div>

      <div className="muted" style={{ margin: '18px 0 0' }}>
        Manage bots & claim devices in the <a href="#bots">Bots</a> tab.
      </div>

      <div className="card" style={{ marginTop: 18 }}>
        <h3>Raw peer roster</h3>
        {peers.length === 0 ? (
          <div className="muted">No peers connected. Start the bot app, ESP32, or run <code>npm run smoke</code>.</div>
        ) : (
          <table>
            <thead><tr><th>role</th><th>id</th><th>bot</th><th>component</th><th>build</th><th>ip</th><th>seen</th></tr></thead>
            <tbody>
              {peers.map((p) => (
                <tr key={p.id + p.role} style={{ background: ROLE_TINT[p.role] ?? 'transparent', opacity: p.role === 'device' && p.bot == null ? 0.75 : 1 }}>
                  <td><span className={`pill ${roleClass(p.role)}`}>{p.role}</span></td>
                  <td className="mono">{p.id}</td>
                  <td className="mono">{p.bot ?? '—'}</td>
                  <td className="mono">{p.component ?? '—'}</td>
                  <td className="mono">{p.build ?? '—'}</td>
                  <td className="muted mono">{p.ip ?? '—'}</td>
                  <td className="muted" title={new Date(p.lastSeen).toLocaleString()}>{relTime(p.lastSeen, now)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}

/** Row tint by role: components (devices) green, consoles blue, tasks violet. */
const ROLE_TINT: Record<string, string> = {
  device: '#8fd6a012',
  browser: '#7aa2ff10',
  task: '#9a86c812',
};
function roleClass(role: string): string {
  return role === 'device' ? 'good' : role === 'task' ? 'warn' : 'acc';
}
function fmtUptime(s: number): string {
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
