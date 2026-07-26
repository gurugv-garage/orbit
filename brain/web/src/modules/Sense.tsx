import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Sense console — POC view for the ESP32-S3 sense node (XIAO ESP32S3 Sense).
 *
 * Temporary home while the node is a POC: shows each connected node's live
 * camera (latest-JPEG refresh, ~5 fps), frame rate, mic level, and lets you
 * pull + play the last 10 s of mic audio. Once the node feeds perception
 * proper, this folds into the Perception studio as another source.
 */

interface NodeMeta {
  id: string;
  label?: string;
  kind?: string;
  online: boolean;
  connectedAt: number;
  lastSeen: number;
  frames: number;
  frameBytes: number;
  jpegTs: number;
  fps: number;
  audioChunks: number;
  level: number;
  audioSeconds: number;
}

export function Sense() {
  const [nodes, setNodes] = useState<NodeMeta[]>([]);
  const [tick, setTick] = useState(0);       // drives the <img> cache-bust

  useEffect(() => {
    let alive = true;
    const poll = async () => {
      try {
        const r = await fetch('/api/sense/');
        if (r.ok && alive) setNodes(((await r.json()) as { nodes: NodeMeta[] }).nodes);
      } catch { /* station away — keep last */ }
    };
    void poll();
    const meta = setInterval(poll, 500);
    const frame = setInterval(() => setTick((t) => t + 1), 200);
    return () => { alive = false; clearInterval(meta); clearInterval(frame); };
  }, []);

  return (
    <div style={{ maxWidth: 1000 }}>
      <h2 style={{ marginTop: 0 }}>📡 Sense nodes <span style={{ fontSize: 12, opacity: 0.5, fontWeight: 400 }}>POC — ESP32 camera+mic streaming over /sense</span></h2>
      {nodes.length === 0 && (
        <div style={{ opacity: 0.5, fontSize: 13, lineHeight: 1.6 }}>
          No sense node has connected yet.<br />
          Flash <code>bot-rover-r1/poc</code> and power the board — it joins Wi-Fi and
          streams here on its own.
        </div>
      )}
      {nodes.map((n) => <NodeCard key={n.id} n={n} tick={tick} />)}
    </div>
  );
}

function NodeCard({ n, tick }: { n: NodeMeta; tick: number }) {
  const [clipUrl, setClipUrl] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement>(null);

  const loadClip = useCallback(() => {
    setClipUrl(`/api/sense/audio/${encodeURIComponent(n.id)}?t=${Date.now()}`);
    // play once the element picks up the new src
    setTimeout(() => audioRef.current?.play().catch(() => { /* user gesture rules */ }), 150);
  }, [n.id]);

  const stale = Date.now() - n.lastSeen > 5000;
  const live = n.online && !stale;

  return (
    <div style={{
      display: 'flex', gap: 18, flexWrap: 'wrap', alignItems: 'flex-start',
      padding: 14, marginBottom: 14, borderRadius: 10,
      background: '#ffffff06', border: '1px solid #ffffff10',
    }}>
      <div>
        {n.frames > 0 ? (
          <img
            src={`/api/sense/frame/${encodeURIComponent(n.id)}?t=${tick}`}
            alt={`${n.id} camera`}
            style={{ width: 480, maxWidth: '100%', borderRadius: 8, display: 'block', opacity: live ? 1 : 0.35 }}
          />
        ) : (
          <div style={{ width: 480, maxWidth: '100%', aspectRatio: '4/3', borderRadius: 8, background: '#ffffff08', display: 'grid', placeItems: 'center', fontSize: 12, opacity: 0.4 }}>
            no frame yet
          </div>
        )}
      </div>
      <div style={{ minWidth: 240, flex: 1 }}>
        <div style={{ fontSize: 15, fontWeight: 700 }}>
          <span style={{ color: live ? '#8fd6a0' : '#ff9a9a', marginRight: 8 }}>{live ? '●' : '○'}</span>
          {n.label ?? n.id}
        </div>
        <div style={{ fontSize: 11, opacity: 0.5, fontFamily: 'monospace', marginTop: 2 }}>{n.id} · {n.kind}</div>

        <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '6px 12px', fontSize: 13, marginTop: 12 }}>
          <span style={{ opacity: 0.55 }}>camera</span>
          <span>{n.fps.toFixed(1)} fps · {(n.frameBytes / 1024).toFixed(0)} KB/frame · {n.frames.toLocaleString()} frames</span>
          <span style={{ opacity: 0.55 }}>mic</span>
          <span>
            <span style={{ display: 'inline-block', width: 120, height: 8, borderRadius: 4, background: '#ffffff14', verticalAlign: 'middle', marginRight: 8 }}>
              <span style={{
                display: 'block', height: '100%', borderRadius: 4,
                width: `${Math.min(100, n.level * 400)}%`,
                background: n.level > 0.02 ? '#8fd6a0' : '#7aa2ff',
                transition: 'width 0.3s',
              }} />
            </span>
            RMS {(n.level * 100).toFixed(1)}% · {n.audioSeconds.toFixed(0)}s buffered
          </span>
          <span style={{ opacity: 0.55 }}>last seen</span>
          <span>{stale ? `${Math.round((Date.now() - n.lastSeen) / 1000)}s ago` : 'now'}</span>
        </div>

        <div style={{ marginTop: 14 }}>
          <button onClick={loadClip} disabled={n.audioSeconds < 1} style={{
            background: '#7aa2ff22', border: '1px solid #7aa2ff66', color: '#cfe0ff',
            borderRadius: 8, cursor: 'pointer', padding: '6px 14px', fontSize: 13, fontWeight: 600,
          }}>▶ Last 10 s of mic</button>
          {clipUrl && <audio ref={audioRef} controls src={clipUrl} style={{ display: 'block', marginTop: 10, width: '100%' }} />}
        </div>

        {/* Speech + vision live in the perception pipeline now — claim the node
            into a bot (Bots tab), then watch Perception Studio like any source. */}
        <div style={{ marginTop: 16, fontSize: 12, opacity: 0.55 }}>
          🎙👁 converged: once this node is claimed into a bot, its speech + vision
          run through the perception pipeline — see <a href="#perception" style={{ color: '#7aa2ff' }}>Perception Studio</a>.
        </div>
      </div>
    </div>
  );
}
