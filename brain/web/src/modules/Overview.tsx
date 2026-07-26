import { useCallback, useEffect, useState } from 'react';
import { useStationEvents } from '../lib/useStation';
import { useBots, useNow, relTime } from '../lib/useBots';
import { api } from '../lib/station';
import type { AgentEventDto, PeerInfo } from '../lib/protocol';

interface StreamDef { name: string; payload: string; direction: string; shape?: string; transport?: string; lineage?: string[]; note?: string }
interface ComponentDef { kind: string; family?: string; component: string; caps: string[]; streams: StreamDef[]; consumes: string[]; note?: string }
interface BotSlotDef { name: string; kinds: string[]; required: boolean }
interface BotDef { name: string; description: string; slots: BotSlotDef[] }
interface DefsPayload {
  components: Record<string, ComponentDef>;
  bots: Record<string, BotDef>;
  derivedStreams: Array<StreamDef & { producer: string }>;
}
interface SidecarStatus { name: string; kind: string; url: string; up: boolean; model?: string; latencyMs?: number }
/** Which sidecars the server can start/stop (the rest are status-only). */
const CONTROLLABLE = new Set(['vision', 'speech']);

export function Overview() {
  const [peers, setPeers] = useState<PeerInfo[]>([]);
  const bots = useBots();
  const now = useNow();
  const [uptime, setUptime] = useState<number | null>(null);
  const [turns, setTurns] = useState(0);
  // REAL agent-session count (server truth), not "observed this UI session".
  const [brainBots, setBrainBots] = useState<Array<{ bot: string; sessionId: string | null; turnActive: boolean }>>([]);
  // The declaration registry: Bot types + BotComponent definitions (static — one fetch).
  const [defs, setDefs] = useState<DefsPayload | null>(null);
  // Perception sidecars (STT/vision/addressed) — status + control.
  const [sidecars, setSidecars] = useState<SidecarStatus[]>([]);
  const [scBusy, setScBusy] = useState<string | null>(null);

  const refresh = useCallback(() => {
    api.get<PeerInfo[]>('/station/peers').then(setPeers).catch(() => {});
    api.get<{ uptimeSec: number }>('/station/health').then((h) => setUptime(h.uptimeSec)).catch(() => {});
    api.get<Array<{ bot: string; sessionId: string | null; turnActive: boolean }>>('/brain/bots').then(setBrainBots).catch(() => {});
    api.get<SidecarStatus[]>('/perception/sidecars').then(setSidecars).catch(() => {});
  }, []);

  useEffect(() => { api.get<DefsPayload>('/bots/defs').then(setDefs).catch(() => {}); }, []);

  const sidecarOp = useCallback((name: string, op: 'start' | 'stop' | 'restart') => {
    setScBusy(`${name}:${op}`);
    api.post(`/perception/sidecars/${name}/${op}`, {})
      .catch(() => {})
      .finally(() => {
        // give the process a beat to bind/unbind, then re-poll status.
        setTimeout(() => { api.get<SidecarStatus[]>('/perception/sidecars').then(setSidecars).catch(() => {}); setScBusy(null); }, 1500);
      });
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
        <h3>Perception sidecars <span className="muted" style={{ fontSize: 12, fontWeight: 400 }}>— the Brain's stream-health models (STT · vision · addressed-gate)</span></h3>
        {sidecars.length === 0 ? (
          <div className="muted">No sidecar status (perception module offline?).</div>
        ) : (
          <table>
            <thead><tr><th>sidecar</th><th>status</th><th>model</th><th>latency</th><th>url</th><th>control</th></tr></thead>
            <tbody>
              {sidecars.map((s) => (
                <tr key={s.name}>
                  <td><b>{s.name}</b></td>
                  <td><span className={`pill ${s.up ? 'good' : 'warn'}`}>{s.up ? '● up' : '○ down'}</span></td>
                  <td className="mono" style={{ fontSize: 12 }}>{(s.model ?? s.kind).replace(/^.*\//, '')}</td>
                  <td className="muted mono">{s.up && s.latencyMs != null ? `${s.latencyMs}ms` : '—'}</td>
                  <td className="muted mono" style={{ fontSize: 12 }}>{s.url.replace('http://', '')}</td>
                  <td>
                    {CONTROLLABLE.has(s.name) ? (
                      <span style={{ display: 'flex', gap: 6 }}>
                        {!s.up && <button className="pill acc" disabled={scBusy != null} onClick={() => sidecarOp(s.name, 'start')}>{scBusy === `${s.name}:start` ? '…' : 'start'}</button>}
                        {s.up && <button className="pill acc" disabled={scBusy != null} onClick={() => sidecarOp(s.name, 'restart')}>{scBusy === `${s.name}:restart` ? '…' : 'restart'}</button>}
                        {s.up && <button className="pill warn" disabled={scBusy != null} onClick={() => sidecarOp(s.name, 'stop')}>{scBusy === `${s.name}:stop` ? '…' : 'stop'}</button>}
                      </span>
                    ) : <span className="muted" style={{ fontSize: 12 }}>status only</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {defs && (
        <div className="card" style={{ marginTop: 18 }}>
          <h3>Definitions <span className="muted" style={{ fontSize: 12, fontWeight: 400 }}>— the declaration registry (what a Bot can be)</span></h3>

          <div className="muted" style={{ margin: '4px 0 8px', fontSize: 12, textTransform: 'uppercase', letterSpacing: '0.08em' }}>Bot types</div>
          <table>
            <thead><tr><th>bot type</th><th>description</th><th>slots (component roles)</th></tr></thead>
            <tbody>
              {Object.values(defs.bots).map((b) => (
                <tr key={b.name}>
                  <td className="mono"><b>{b.name}</b></td>
                  <td className="muted">{b.description}</td>
                  <td style={{ fontSize: 12 }}>
                    {b.slots.map((sl) => (
                      <span key={sl.name} className="pill acc" style={{ marginRight: 6, opacity: sl.required ? 1 : 0.6 }}
                        title={`${sl.required ? 'required' : 'optional'} · accepts: ${sl.kinds.join(', ')}`}>
                        {sl.name}{sl.required ? '' : '?'}
                      </span>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <div className="muted" style={{ margin: '16px 0 8px', fontSize: 12, textTransform: 'uppercase', letterSpacing: '0.08em' }}>BotComponent definitions</div>
          <table>
            <thead><tr><th>kind (OTA target)</th><th>type (family)</th><th>role</th><th>streams</th><th>caps</th></tr></thead>
            <tbody>
              {Object.values(defs.components).map((c) => (
                <tr key={c.kind}>
                  <td className="mono">{c.kind}</td>
                  <td className="mono">{c.family ?? c.kind}</td>
                  <td>{c.component}</td>
                  <td style={{ fontSize: 12 }}>
                    {c.streams.map((st) => (
                      <span key={st.name} className="pill" style={{ marginRight: 5, background: '#7aa2ff18', border: '1px solid #7aa2ff33' }}
                        title={`${st.payload}${st.transport ? ' · ' + st.transport : ''}${st.note ? ' · ' + st.note : ''}`}>
                        {st.name}
                      </span>
                    ))}
                    {c.consumes.length > 0 && <span className="muted" style={{ fontSize: 11 }}> ← {c.consumes.join(' ')}</span>}
                  </td>
                  <td className="muted mono" style={{ fontSize: 11 }}>{c.caps.join(' ')}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <div className="muted" style={{ margin: '16px 0 8px', fontSize: 12, textTransform: 'uppercase', letterSpacing: '0.08em' }}>Derived streams <span style={{ textTransform: 'none', letterSpacing: 0 }}>(Brain stream-health — enrich raw feeds)</span></div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {defs.derivedStreams.map((d) => (
              <span key={d.name} className="pill" style={{ background: '#8fd6a015', border: '1px solid #8fd6a033' }}
                title={`${d.shape ?? 'event'} · from: ${d.lineage?.join(', ') || 'raw'} · by ${d.producer}`}>
                {d.name}
              </span>
            ))}
          </div>
        </div>
      )}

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
