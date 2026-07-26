/**
 * Agents — the agent control surface (was the "Brain" test console).
 *
 * The v2 model (docs/inprogress/terminology.md): the Brain hosts one AGENT
 * per Bot — a pi session with that Bot's PROFILE (persona/model/skills, the
 * `brain*` config). A Bot may have NO agent (rover-den: listener-only →
 * sessionId null). This view is the place to:
 *   • see every agent + its profile (model, persona, skills, composition)
 *   • see its sessions (open + past, with summaries)
 *   • connect to / end a session
 *   • drive a turn (the old test console, embedded as the "talk" panel)
 *
 * Data (all live server truth):
 *   GET /api/brain/bots            — live agents (bot, open sessionId, state)
 *   GET /api/brain/:bot/profile    — the agent's profile (config, prompt, skills…)
 *   GET /api/brain/:bot/sessions   — session history (summaries + turn counts)
 *   POST /api/brain/:bot/resume | /session/end — session lifecycle
 */
import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/station';
import { Brain } from './Brain';

interface LiveAgent { bot: string; sessionId: string | null; turnActive: boolean; lastTurnEndedAt: number; state: string; inflightToolCalls: number }
interface Profile {
  bot: string;
  config: Record<string, unknown>;
  composition?: { components: Array<{ component: string; kind?: string; caps?: string[]; online: boolean; build?: number }> };
  memory?: string;
  skills?: Array<{ name: string; description: string }>;
  openSession?: string | null;
  systemPrompt?: string;
  state?: string;
  listening?: boolean;
}
interface SessionRow { sessionId: string; openedAt: number; lastTurnEndedAt?: number; turns: number; summary?: string }

export function Agents() {
  const [agents, setAgents] = useState<LiveAgent[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [showPrompt, setShowPrompt] = useState(false);
  const [showDriver, setShowDriver] = useState(false);
  const [busy, setBusy] = useState(false);

  const loadAgents = useCallback(() => {
    api.get<LiveAgent[]>('/brain/bots').then((a) => {
      setAgents(a);
      setSelected((cur) => cur ?? a.find((x) => x.sessionId)?.bot ?? a[0]?.bot ?? null);
    }).catch(() => {});
  }, []);

  useEffect(() => { loadAgents(); const t = setInterval(loadAgents, 4000); return () => clearInterval(t); }, [loadAgents]);

  useEffect(() => {
    if (!selected) { setProfile(null); setSessions([]); return; }
    api.get<Profile>(`/brain/${encodeURIComponent(selected)}/profile`).then(setProfile).catch(() => setProfile(null));
    api.get<SessionRow[]>(`/brain/${encodeURIComponent(selected)}/sessions`).then((s) => setSessions(Array.isArray(s) ? s : [])).catch(() => setSessions([]));
  }, [selected]);

  const endSession = useCallback((bot: string) => {
    if (!confirm(`End ${bot}'s open session? It compacts to a memory note; the next turn opens fresh.`)) return;
    setBusy(true);
    api.post(`/brain/${encodeURIComponent(bot)}/session/end`, {}).catch(() => {}).finally(() => { setBusy(false); loadAgents(); });
  }, [loadAgents]);

  const resumeSession = useCallback((bot: string, sessionId: string) => {
    setBusy(true);
    api.post(`/brain/${encodeURIComponent(bot)}/resume`, { sessionId }).catch(() => {}).finally(() => { setBusy(false); loadAgents(); });
  }, [loadAgents]);

  const cfg = (profile?.config ?? {}) as Record<string, unknown>;
  const sel = agents.find((a) => a.bot === selected);

  return (
    <section>
      <h2 className="title">Agents</h2>
      <p className="subtitle">One agent per Bot — its profile, its sessions, and a place to talk to it. An agent with no session isn't running (e.g. a listener-only Bot).</p>

      {/* AGENT ROSTER — one card per Bot's agent */}
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))' }}>
        {agents.map((a) => (
          <button key={a.bot} onClick={() => setSelected(a.bot)}
            className="card" style={{ textAlign: 'left', cursor: 'pointer', border: a.bot === selected ? '1px solid var(--accent)' : undefined }}>
            <h3 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className={`dot ${a.sessionId ? 'on' : 'off'}`} />{a.bot}
            </h3>
            <div className="muted" style={{ fontSize: 12 }}>
              {a.sessionId
                ? <>session <span className="mono">{a.sessionId}</span> · {a.state}{a.turnActive ? ' · in a turn' : ''}</>
                : <>no session — <span style={{ opacity: 0.7 }}>agent not running</span></>}
            </div>
          </button>
        ))}
        {agents.length === 0 && <div className="muted">No agents. Claim a Bot in the <a href="#bots">Bots</a> tab.</div>}
      </div>

      {profile && sel && (
        <>
          {/* PROFILE — the agent's config/persona/skills/composition */}
          <div className="card" style={{ marginTop: 18 }}>
            <h3 style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              {selected} · profile
              <span className="muted" style={{ fontSize: 12, fontWeight: 400 }}>the agent's configuration (per-Bot `brain*` keys)</span>
            </h3>
            <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '4px 14px', fontSize: 13, marginTop: 6 }}>
              <span className="muted">model</span><span className="mono">{String(cfg.brainModel ?? '—')}</span>
              <span className="muted">persona</span><span>{String(cfg.brainPersona ?? '—')}</span>
              <span className="muted">thinking</span><span>{String(cfg.brainThinkingLevel ?? '—')}</span>
              <span className="muted">turn timeout</span><span>{cfg.brainTurnTimeoutMs ? `${Number(cfg.brainTurnTimeoutMs) / 1000}s` : '—'}</span>
              <span className="muted">composition</span>
              <span style={{ fontSize: 12 }}>
                {(profile.composition?.components ?? []).map((c) => (
                  <span key={c.component} className={`pill sm ${c.online ? 'good' : 'warn'}`} style={{ marginRight: 6 }} title={`${c.kind ?? ''}${c.build ? ' · build ' + c.build : ''}`}>
                    {c.component}{c.online ? '' : ' (off)'}
                  </span>
                ))}
              </span>
              <span className="muted">skills</span>
              <span style={{ fontSize: 12 }}>
                {(profile.skills ?? []).map((s) => <span key={s.name} className="pill sm acc" style={{ marginRight: 6 }} title={s.description}>{s.name}</span>)}
                {(profile.skills ?? []).length === 0 && <span className="muted">none</span>}
              </span>
            </div>
            {profile.memory && (
              <div style={{ marginTop: 10, fontSize: 12 }}>
                <span className="muted">memory (rolling): </span>
                <span style={{ opacity: 0.85 }}>{profile.memory.length > 260 ? profile.memory.slice(0, 260) + '…' : profile.memory}</span>
              </div>
            )}
            {profile.systemPrompt && (
              <div style={{ marginTop: 10 }}>
                <button className="pill sm" onClick={() => setShowPrompt((v) => !v)}>{showPrompt ? '▾' : '▸'} system prompt · {profile.systemPrompt.length.toLocaleString()} chars</button>
                {showPrompt && <pre style={{ marginTop: 8, maxHeight: 320, overflow: 'auto', fontSize: 11, background: '#ffffff06', border: '1px solid #ffffff10', borderRadius: 8, padding: 12, whiteSpace: 'pre-wrap' }}>{profile.systemPrompt}</pre>}
              </div>
            )}
          </div>

          {/* SESSIONS — open + past, with connect/resume/end */}
          <div className="card" style={{ marginTop: 18 }}>
            <h3>{selected} · sessions <span className="muted" style={{ fontSize: 12, fontWeight: 400 }}>— this agent's conversations</span></h3>
            {sessions.length === 0 ? <div className="muted">No sessions yet.</div> : (
              <table>
                <thead><tr><th>session</th><th>state</th><th>turns</th><th>opened</th><th>summary</th><th></th></tr></thead>
                <tbody>
                  {sessions.map((s) => {
                    const isOpen = sel.sessionId === s.sessionId;
                    return (
                      <tr key={s.sessionId} style={{ background: isOpen ? '#8fd6a010' : undefined }}>
                        <td className="mono">{s.sessionId}</td>
                        <td>{isOpen ? <span className="pill good sm">● open</span> : <span className="pill sm">closed</span>}</td>
                        <td className="mono">{s.turns}</td>
                        <td className="muted" title={new Date(s.openedAt).toLocaleString()}>{new Date(s.openedAt).toLocaleTimeString()}</td>
                        <td className="muted" style={{ fontSize: 12, maxWidth: 360 }} title={s.summary}>{s.summary ? (s.summary.length > 90 ? s.summary.slice(0, 90) + '…' : s.summary) : '—'}</td>
                        <td>
                          {isOpen
                            ? <button className="pill bad sm" disabled={busy} onClick={() => endSession(sel.bot)}>end</button>
                            : <button className="pill acc sm" disabled={busy} onClick={() => resumeSession(sel.bot, s.sessionId)}>resume</button>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>

          {/* DRIVE — the old test console, embedded: talk to this agent */}
          <div className="card" style={{ marginTop: 18 }}>
            <h3 style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer' }} onClick={() => setShowDriver((v) => !v)}>
              {showDriver ? '▾' : '▸'} Drive a turn
              <span className="muted" style={{ fontSize: 12, fontWeight: 400 }}>connect a test phone + send a turn to this agent (the old Brain console)</span>
            </h3>
            {showDriver && <div style={{ marginTop: 10 }}><Brain /></div>}
          </div>
        </>
      )}
    </section>
  );
}
