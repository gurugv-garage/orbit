import { useEffect, useState } from 'react';
import { useConnected } from './lib/useStation';

/** "up 3h 12m" — one fetch of the Brain's start time, then a local 30s ticker
 *  (no polling; drift-free since it's an absolute). Returns display text +
 *  a title (absolute start time) so callers place it where they like. */
function useUptime(): { text: string | null; title: string } {
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [, tick] = useState(0);
  useEffect(() => {
    let alive = true;
    let got = false;
    const load = () => fetch('/api/bots/uptime').then((r) => r.json())
      .then((j: { startedAt?: number; now?: number }) => {
        if (!alive || !j.startedAt) return;
        got = true;
        // anchor to the SERVER clock: skew-corrected startedAt in local time.
        const skew = j.now ? Date.now() - j.now : 0;
        setStartedAt(j.startedAt + skew);
      })
      .catch(() => {});
    load();
    const t = setInterval(() => { tick((n) => n + 1); }, 30_000);
    // retry until the first fetch lands (brain may be mid-restart at mount).
    const r = setInterval(() => { if (got) clearInterval(r); else load(); }, 15_000);
    return () => { alive = false; clearInterval(t); clearInterval(r); };
  }, []);
  if (!startedAt) return { text: null, title: '' };
  let s = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const d = Math.floor(s / 86400); s -= d * 86400;
  const h = Math.floor(s / 3600); s -= h * 3600;
  const m = Math.floor(s / 60);
  const txt = d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
  return { text: `up ${txt}`, title: new Date(startedAt).toLocaleString() };
}
import { BotStatus } from './components/BotStatus';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Overview } from './modules/Overview';
import { Bots } from './modules/Bots';
import { Observability } from './modules/Observability';
import { Timeline } from './modules/Timeline';
import { Agents } from './modules/Agents';
import { Tasks } from './modules/Tasks';
import { Conductor } from './modules/Conductor';
import { Skills } from './modules/Skills';
import { Config } from './modules/Config';
import { BodyLink } from './modules/BodyLink';
import { Bench } from './modules/Bench';
import { Training } from './modules/Training';
import { Ota } from './modules/Ota';
import { Perception } from './modules/Perception';
import { Ego } from './modules/Ego';
import { Memory } from './modules/Memory';
import { Capture } from './modules/Capture';
import { Cost } from './modules/Cost';
import { Data } from './modules/Data';
import { Feedback } from './modules/Feedback';

interface ViewDef { id: string; label: string; ico: string; el: React.ReactNode; }

const VIEWS: ViewDef[] = [
  { id: 'overview', label: 'Overview', ico: '◎', el: <Overview /> },
  { id: 'bots', label: 'Bots', ico: '🛰', el: <Bots /> },
  { id: 'observability', label: 'Observability', ico: '📡', el: <Observability /> },
  { id: 'timeline', label: 'Timeline', ico: '🧵', el: <Timeline /> },
  { id: 'cost', label: 'Cost', ico: '💰', el: <Cost /> },
  { id: 'data', label: 'Data', ico: '💾', el: <Data /> },
  { id: 'agents', label: 'Agents', ico: '🗣', el: <Agents /> },
  { id: 'conductor', label: 'Conductor', ico: '🎼', el: <Conductor /> },
  { id: 'tasks', label: 'Tasks', ico: '⏱', el: <Tasks /> },
  { id: 'skills', label: 'Skills', ico: '🧩', el: <Skills /> },
  { id: 'config', label: 'Config', ico: '⚙', el: <Config /> },
  { id: 'bodylink', label: 'Body', ico: '🦾', el: <BodyLink /> },
  { id: 'perception', label: 'Perception', ico: '🧠', el: <Perception /> },
  { id: 'ego', label: 'Ego', ico: '🪞', el: <Ego /> },
  { id: 'capture', label: 'Capture', ico: '⏺', el: <Capture /> },
  { id: 'memory', label: 'Memory', ico: '🗃', el: <Memory /> },
  { id: 'feedback', label: 'Feedback', ico: '💬', el: <Feedback /> },
  { id: 'ota', label: 'Updates', ico: '⬆', el: <Ota /> },
  { id: 'bench', label: 'Benchmarks', ico: '📊', el: <Bench /> },
  { id: 'training', label: 'Harvest', ico: '🧺', el: <Training /> },
];

function currentHash(): string {
  // tolerate a `?query` suffix on the hash (views may persist filters there,
  // e.g. #cost?window=7d&group=usecase) — route on the bare view id only.
  const h = location.hash.replace('#', '').split('?')[0] ?? '';
  // renamed/removed views → their new home (old bookmarks/links keep working).
  const alias: Record<string, string> = { brain: 'agents', sense: 'perception' };
  const resolved = alias[h] ?? h;
  return VIEWS.some((v) => v.id === resolved) ? resolved : 'overview';
}

export function App() {
  const [view, setView] = useState(currentHash());
  const [navOpen, setNavOpen] = useState(false);
  const [botsOpen, setBotsOpen] = useState(false);
  const connected = useConnected();
  const uptime = useUptime();

  useEffect(() => {
    const onHash = () => setView(currentHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const go = (id: string) => {
    location.hash = id;
    setNavOpen(false);
  };

  return (
    <>
      <div className="stars" />
      <button className="menu-btn" aria-label="menu" onClick={() => setNavOpen((o) => !o)}>☰</button>
      <div className={`app${navOpen ? ' nav-open' : ''}`}>
        <nav className="side">
          <div className="brand">
            <span className="orb" />
            <div>
              <h1>orbit&nbsp;brain</h1>
              <small>one brain · many bots</small>
            </div>
          </div>
          <ul className="navlist">
            {VIEWS.map((v) => (
              <li key={v.id}>
                <button className={v.id === view ? 'active' : ''} onClick={() => go(v.id)}>
                  <span className="ico">{v.ico}</span> {v.label}
                </button>
              </li>
            ))}
          </ul>
          {/* Bots panel: a collapsible drawer above the footer. Collapsed by
              default so the 20-item nav always fits; expand via the footer.
              When open it scrolls internally (flex:1 + overflow) so a long
              fleet never pushes the footer off-screen. */}
          {botsOpen && (
            <div className="side-bots-wrap">
              <div className="side-section-label">Bots</div>
              <BotStatus />
            </div>
          )}
          <button
            className="side-foot"
            onClick={() => setBotsOpen((o) => !o)}
            title={botsOpen ? 'Hide bots' : 'Show bots'}
          >
            <span className={`dot ${connected ? 'on' : 'off'}`} />
            {connected ? 'connected' : 'reconnecting…'}
            {uptime.text && <span className="side-foot-up" title={uptime.title}>· {uptime.text}</span>}
            <span className="side-foot-caret">{botsOpen ? '▾' : '▸'}</span>
          </button>
        </nav>
        <div className="scrim" onClick={() => setNavOpen(false)} />
        <main>
          <ErrorBoundary key={view}>{VIEWS.find((v) => v.id === view)?.el}</ErrorBoundary>
        </main>
      </div>
    </>
  );
}
