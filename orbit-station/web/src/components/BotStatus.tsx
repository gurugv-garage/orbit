import { useBots, useNow, relTime } from '../lib/useBots';
import type { BotInfo, BotComponent } from '../lib/protocol';

/**
 * Compact, always-on bot status for the sidebar. Shows every named bot with
 * its app + firmware online dots — visible from every page, not just Overview.
 */
export function BotStatus() {
  const bots = useBots();
  const now = useNow();

  if (bots.length === 0) {
    return <div className="side-bots"><div className="muted" style={{ fontSize: 11 }}>no bots</div></div>;
  }
  return (
    <div className="side-bots">
      {bots.map((d) => <SideBot key={d.name} bot={d} now={now} />)}
    </div>
  );
}

function SideBot({ bot, now }: { bot: BotInfo; now: number }) {
  return (
    <div className="side-bot">
      <div className="side-bot-name">{bot.name}</div>
      {bot.components.map((c) => <MemberLine key={c.component} kind={c.component} m={c} now={now} />)}
    </div>
  );
}

function MemberLine({ kind, m, now }: { kind: string; m?: BotComponent; now: number }) {
  const cls = !m ? 'off' : m.online ? 'on' : 'wait';
  return (
    <div className="side-bot-row" title={memberTitle(kind, m)}>
      <span className={`dot ${cls}`} />
      <span className="side-bot-kind">{kind}</span>
      <span className="side-bot-when">
        {!m ? '—' : m.online ? 'online' : (m.lastSeen != null ? relTime(m.lastSeen, now) : 'offline')}
      </span>
    </div>
  );
}

function memberTitle(kind: string, m?: BotComponent): string {
  if (!m) return `${kind}: not connected`;
  const parts = [m.id];
  if (m.build != null) parts.push(`build ${m.build}`);
  // link health (from the device heartbeat): rssi is the at-a-glance signal —
  // the lesson from the C3 range debug, so "why offline?" is visible here.
  if (m.health?.rssi != null) parts.push(`rssi ${m.health.rssi}dBm`);
  if (m.health?.reconnects != null) parts.push(`reconnects ${m.health.reconnects}`);
  if (m.ip) parts.push(m.ip);
  if (m.lastSeen) parts.push(`seen ${new Date(m.lastSeen).toLocaleTimeString()}`);
  return `${kind}: ${m.online ? 'online' : 'offline'} · ${parts.join(' · ')}`;
}
