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
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/station';
import { Brain } from './Brain';

interface LiveAgent { bot: string; sessionId: string | null; turnActive: boolean; lastTurnEndedAt: number; state: string; inflightToolCalls: number; agentEnabled?: boolean; converses?: boolean; posture?: 'conversational' | 'listener-only' | 'no-agent' }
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

/** Talk to an agent's REAL session. Posts the utterance to /debug/hear (the
 *  same path a spoken utterance takes — it enters the open session and the
 *  agent answers), then renders the reply from the agent's live `speak` frames
 *  on the `agent` topic. No test phone, no displacement. */
function TalkPanel({ bot, sessionId, listenerOnly, onTurn }: { bot: string; sessionId: string | null; listenerOnly?: boolean; onTurn: () => void }) {
  const [text, setText] = useState('');
  const [log, setLog] = useState<Array<{ who: 'you' | 'agent' | 'sys'; text: string; ts: number }>>([]);
  const [mode, setMode] = useState('idle');
  const [sending, setSending] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const lastAssistantRef = useRef('');

  // live conversation mode (idle/listening/thinking/speaking) for this bot.
  useEffect(() => {
    let alive = true;
    const poll = () => api.get<{ mode?: string }>(`/brain/${encodeURIComponent(bot)}/conversation`)
      .then((c) => { if (alive) setMode(c.mode ?? 'idle'); }).catch(() => {});
    poll(); const t = setInterval(poll, 1500);
    return () => { alive = false; clearInterval(t); };
  }, [bot]);

  // reset transcript when switching agents.
  useEffect(() => { setLog([]); lastAssistantRef.current = ''; }, [bot]);

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [log]);

  // The agent's `speak` frames are directed to the VOICE component, not the
  // browser — so the console can't hear them. Instead we read the session
  // TRANSCRIPT (/history) after a turn and surface the newest assistant text.
  const pollReply = useCallback((tries = 0) => {
    api.get<Array<{ role: string; content: Array<{ type: string; text?: string }> }>>(`/brain/${encodeURIComponent(bot)}/history`)
      .then((h) => {
        const msgs = Array.isArray(h) ? h : [];
        // last assistant message's spoken text (skip thinking blocks).
        const lastAsst = [...msgs].reverse().find((m) => m.role === 'assistant');
        const said = (lastAsst?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join(' ').trim();
        if (said && said !== lastAssistantRef.current) {
          lastAssistantRef.current = said;
          setLog((l) => [...l, { who: 'agent', text: said, ts: Date.now() }]);
          setSending(false);
          return;
        }
        if (tries < 20) setTimeout(() => pollReply(tries + 1), 700); // up to ~14s
        else setSending(false);
      })
      .catch(() => setSending(false));
  }, [bot]);

  const send = useCallback(() => {
    const t = text.trim();
    if (!t) return;
    setSending(true);
    setLog((l) => [...l, { who: 'you', text: t, ts: Date.now() }]);
    setText('');
    // /debug/say FORCES a turn (taps the latch, bypasses the addressed gate) —
    // /debug/hear only feeds the addressed decision, so an idle bot ignores it.
    api.post(`/brain/${encodeURIComponent(bot)}/debug/say`, { text: t, source: 'webagent-console' })
      .then(() => { onTurn(); pollReply(); })
      .catch(() => { setLog((l) => [...l, { who: 'sys', text: '(failed to reach the agent)', ts: Date.now() }]); setSending(false); });
  }, [text, bot, onTurn, pollReply]);

  return (
    <div className="card" style={{ marginTop: 18 }}>
      <h3 style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        Talk to {bot}
        <span className={`pill sm ${mode === 'idle' ? '' : 'good'}`}>{mode}</span>
        <span className="muted" style={{ fontSize: 12, fontWeight: 400 }}>
          {sessionId ? <>drives session <span className="mono">{sessionId}</span> — the real agent, as if spoken to</> : 'no open session — the first message opens one'}
          {listenerOnly && <span title="this Bot has no voice surface, so it never wakes on its mic — but a message here injects a turn directly"> · 👂 listener-only: won't wake on mic, but responds to messages here</span>}
        </span>
      </h3>
      <div style={{ maxHeight: 320, overflowY: 'auto', margin: '8px 0', display: 'grid', gap: 6 }}>
        {log.length === 0 && <div className="muted" style={{ fontSize: 12 }}>Say something below — it enters {bot}'s session and the agent replies here.</div>}
        {log.map((m, i) => (
          <div key={i} style={{ display: 'flex', gap: 8, fontSize: 13 }}>
            <span className="mono" style={{ minWidth: 44, opacity: 0.6, color: m.who === 'you' ? '#7aa2ff' : m.who === 'agent' ? '#8fd6a0' : '#c88' }}>{m.who}</span>
            <span style={{ opacity: m.who === 'sys' ? 0.6 : 1, fontStyle: m.who === 'sys' ? 'italic' : 'normal' }}>{m.text}</span>
          </div>
        ))}
        <div ref={endRef} />
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }}
          placeholder={`Message ${bot}…`}
          style={{ flex: 1, padding: '8px 12px', borderRadius: 8, background: 'var(--panel)', border: '1px solid var(--line)', color: 'var(--fg)', fontSize: 14 }}
        />
        <button className="pill acc" disabled={sending || !text.trim()} onClick={send} style={{ padding: '8px 18px' }}>{sending ? '…' : 'send message to agent'}</button>
      </div>
    </div>
  );
}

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
              <span className={`dot ${a.posture === 'no-agent' ? 'off' : a.sessionId ? 'on' : 'warn'}`} />{a.bot}
            </h3>
            <div className="muted" style={{ fontSize: 12 }}>
              {a.posture === 'no-agent'
                ? <>no agent <span style={{ opacity: 0.7 }}>(agent layer off)</span></>
                : <>
                    {a.posture === 'listener-only'
                      ? <span title="has an agent for tasks/injected turns, but no voice surface — never wakes on its mic">👂 listener-only</span>
                      : <span title="answers spoken input">💬 conversational</span>}
                    {' · '}
                    {a.sessionId
                      ? <>session <span className="mono">{a.sessionId}</span> · {a.state}{a.turnActive ? ' · in a turn' : ''}</>
                      : <span style={{ opacity: 0.7 }}>idle · no open session</span>}
                  </>}
            </div>
          </button>
        ))}
        {agents.length === 0 && <div className="muted">No agents. Claim a Bot in the <a href="#bots">Bots</a> tab.</div>}
      </div>

      {/* No-agent Bot (agent layer off): no profile — senses still feed perception. */}
      {sel && sel.posture === 'no-agent' && (
        <div className="card" style={{ marginTop: 18 }}>
          <h3>{selected} · no agent</h3>
          <p className="muted" style={{ fontSize: 13, lineHeight: 1.6, margin: '4px 0 0' }}>
            This Bot's <b>agent layer is off</b>. Its senses (camera/mic) still flow through perception
            (see <a href="#perception">Perception</a>), but nothing runs a conversation for it. Turn the
            agent on by configuring its <span className="mono">brain*</span> keys in <a href="#config">Config</a>.
          </p>
        </div>
      )}

      {/* TALK — FIRST thing under the roster: driving the agent is the point.
          Drives the selected agent's real session via /debug/say (forces a turn,
          bypasses the addressed gate). Works for listener-only bots too. */}
      {sel && sel.posture !== 'no-agent' && (
        <TalkPanel bot={sel.bot} sessionId={sel.sessionId} listenerOnly={sel.posture === 'listener-only'} onTurn={loadAgents} />
      )}

      {profile && sel && sel.posture !== 'no-agent' && (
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

          {/* advanced: the full test-phone console (model overrides, tool
              inspector) for when you need to drive as a DIFFERENT bot. */}
          <div className="card" style={{ marginTop: 18 }}>
            <h3 style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', fontSize: 13 }} onClick={() => setShowDriver((v) => !v)}>
              {showDriver ? '▾' : '▸'} <span className="muted" style={{ fontWeight: 400 }}>advanced: test-phone console (drive as another bot, model overrides, tool trace)</span>
            </h3>
            {showDriver && <div style={{ marginTop: 10 }}><Brain /></div>}
          </div>
        </>
      )}
    </section>
  );
}
