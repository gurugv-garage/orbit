import { useCallback, useEffect, useState } from 'react';

/**
 * Skills console (docs/decision-traces/server-brain-selfmod.md §1a) — install/list/remove a
 * bot's pi Skills. Tenancy is the folder: each bot has its own skills lane;
 * an installed SKILL.md is picked up by that bot's NEXT brain session.
 */

interface SkillInfo { name: string; description: string; sizeBytes: number; }

const SAMPLE = `---
name: tea-brewing
description: How to brew the perfect cup of tea. Use when the user asks about making tea, steep times, or temperatures.
---

# Brewing tea

When the user asks how to brew tea:
- Green tea: 80°C, 2 minutes.
- Black tea: 95°C, 4 minutes.
- Herbal: boiling, 5+ minutes.

Always ask which kind they have, then give the matching guidance in one short, warm sentence.
`;

export function Skills() {
  const [bots, setBots] = useState<string[]>([]);
  const [bot, setBot] = useState('');
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [draft, setDraft] = useState(SAMPLE);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  // discover bots with a brain lane; keep the field editable for new ones.
  useEffect(() => {
    (async () => {
      try {
        const r = await fetch('/api/brain/bots');
        if (r.ok) {
          const lanes = (await r.json()) as { bot: string }[];
          const names = lanes.map((l) => l.bot);
          setBots(names);
          if (!bot && names.length > 0) setBot(names[0]!);
        }
      } catch { /* ignore */ }
    })();
  }, [bot]);

  const refresh = useCallback(async (d: string) => {
    if (!d.trim()) { setSkills([]); return; }
    try {
      const r = await fetch(`/api/brain/${encodeURIComponent(d)}/skills`);
      if (r.ok) setSkills(await r.json());
      else setSkills([]);
    } catch { setSkills([]); }
  }, []);

  useEffect(() => { void refresh(bot); }, [bot, refresh]);

  const install = useCallback(async () => {
    if (!bot.trim() || !draft.trim()) return;
    setBusy(true); setMsg(null);
    try {
      const r = await fetch(`/api/brain/${encodeURIComponent(bot)}/skills`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: draft }),
      });
      const body = await r.json();
      if (r.ok) {
        setMsg({ kind: 'ok', text: `Installed "${body.name}". The bot's next session will pick it up.` });
        await refresh(bot);
      } else {
        setMsg({ kind: 'err', text: body.error ?? 'install failed' });
      }
    } catch (e) {
      setMsg({ kind: 'err', text: String(e) });
    } finally {
      setBusy(false);
    }
  }, [bot, draft, refresh]);

  const remove = useCallback(async (name: string) => {
    if (!confirm(`Remove skill "${name}" from ${bot}?`)) return;
    try {
      const r = await fetch(`/api/brain/${encodeURIComponent(bot)}/skills/${encodeURIComponent(name)}`, { method: 'DELETE' });
      if (r.ok) { setMsg({ kind: 'ok', text: `Removed "${name}".` }); await refresh(bot); }
      else setMsg({ kind: 'err', text: 'remove failed' });
    } catch (e) { setMsg({ kind: 'err', text: String(e) }); }
  }, [bot, refresh]);

  return (
    <section>
      <h2 className="title">Skills</h2>
      <p className="subtitle">
        Per-bot pi Skills — install a <code>SKILL.md</code> and the bot loads it on its next session
        (progressive disclosure: names in the prompt, full body pulled via <code>invoke_skill</code>).
        Tenancy is the folder; one bot never sees another's skills.
      </p>

      <div className="card">
        <h3>Bot</h3>
        <div className="row" style={{ gap: 8, alignItems: 'center' }}>
          {bots.length > 0 && (
            <select value={bots.includes(bot) ? bot : ''} onChange={(e) => setBot(e.target.value)}>
              <option value="">— pick a bot —</option>
              {bots.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
          )}
          <input
            placeholder="bot name (e.g. web-test)"
            value={bot}
            onChange={(e) => setBot(e.target.value)}
            style={{ minWidth: 200 }}
          />
        </div>
      </div>

      <div className="card">
        <h3>Installed{bot ? ` — ${bot}` : ''}</h3>
        {!bot.trim() ? (
          <div className="muted">Pick a bot to see its skills.</div>
        ) : skills.length === 0 ? (
          <div className="muted">No skills installed. Add one below.</div>
        ) : (
          <div className="feed">
            {skills.map((s) => (
              <div className="ln" key={s.name} style={{ alignItems: 'baseline' }}>
                <span className="tp mono">{s.name}</span>
                <span className="muted" style={{ flex: 1 }}>{s.description}</span>
                <span className="muted mono">{(s.sizeBytes / 1024).toFixed(1)} KB</span>
                <button onClick={() => void remove(s.name)}>remove</button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="card">
        <h3>Install a skill</h3>
        <p className="muted">
          Paste a <code>SKILL.md</code> — YAML frontmatter (<code>name</code>, <code>description</code>) then markdown instructions.
        </p>
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          spellCheck={false}
          rows={16}
          style={{ width: '100%', fontFamily: 'monospace', fontSize: 13 }}
        />
        <div className="row" style={{ gap: 8, marginTop: 8, alignItems: 'center' }}>
          <button onClick={() => void install()} disabled={busy || !bot.trim() || !draft.trim()}>
            {busy ? 'Installing…' : `Install to ${bot || '…'}`}
          </button>
          {msg && <span className={msg.kind === 'ok' ? 'muted' : 'err'}>{msg.text}</span>}
        </div>
      </div>
    </section>
  );
}
