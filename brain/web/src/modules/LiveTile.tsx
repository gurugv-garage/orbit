/**
 * LiveTile — one bot's live A/V tile: a recvonly RTCPeerConnection + <video>,
 * signaled over the `media` topic, with a per-tile audio toggle (audio is OFF by
 * default — the phone mic ↔ laptop speakers form a feedback loop) and an "enroll
 * the face on screen" button. Extracted from the old Live Wall (LiveStream.tsx)
 * so the Perception view can show the selected bot's live stream inline. See the
 * SFU in brain/server/src/modules/media.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/station';
import { useStationClient, useStationEvents } from '../lib/useStation';

/** What the endpointer reports about the mic, ~10 Hz (see vad-endpoint onLevel). */
type Level = { rms: number; peak: number; voiced: boolean; floor: number; inSpeech: boolean; onset: boolean; speaking: boolean };

/**
 * AudioMeter — the two audio signals, drawn as two DISTINCT things because they
 * are two distinct things:
 *
 *   RMS (the bar)     raw mic energy. Says how loud the room is. Nothing more.
 *   VOICED (the lamp) the endpointer's verdict: did this pass the silence floor.
 *
 * The bar carries a tick at the floor actually in force, so the disagreements are
 * readable at a glance rather than from a log: a clatter is a tall bar with a dark
 * lamp (loud, not speech to the endpointer); far-field speech is a short bar under
 * the tick (someone IS talking and STT will never see it — the sense node's PDM
 * case). The floor MOVES: while the bot speaks it jumps to the elevated
 * SILENCE_RMS_SPEAKING so an interruption can endpoint mid-reply, and watching the
 * tick jump is the cheapest way to see that dual floor working.
 *
 * `inSpeech` = an utterance is open (audio is being buffered for STT). `onset` =
 * the separate, higher barge-in threshold has fired. Both are endpointer state, not
 * energy — hence chips, not bars.
 */
function AudioMeter({ level, bottom = 36 }: { level: Level | null; bottom?: number }) {
  if (!level) return null;
  // Log-ish scale: speech lives ~0.01-0.15, so a linear 0..1 bar would render every
  // normal utterance as a barely-visible stub and make the floor tick invisible.
  const pos = (v: number) => Math.max(0, Math.min(1, Math.log10(Math.max(v, 1e-4) / 1e-4) / Math.log10(1 / 1e-4)));
  const pct = (v: number) => `${(pos(v) * 100).toFixed(1)}%`;
  const lamp = level.voiced ? (level.onset ? '#ff9d5c' : '#7fe08c') : '#2a3550';
  return (
    <div style={{ position: 'absolute', left: 8, right: 8, bottom, pointerEvents: 'none' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 3 }}>
        <span title={level.voiced ? 'voiced — above the silence floor' : 'below the silence floor'}
          style={{ width: 8, height: 8, borderRadius: 50, background: lamp, boxShadow: level.voiced ? `0 0 6px ${lamp}` : 'none', flex: 'none' }} />
        <span className="mono" style={{ fontSize: 10, color: '#cbd5e1', textShadow: '0 1px 2px #000' }}>
          {level.voiced ? 'voiced' : 'silent'}
        </span>
        {level.inSpeech && <span style={{ fontSize: 10, color: '#7fe08c', textShadow: '0 1px 2px #000' }}>● utterance</span>}
        {level.onset && <span style={{ fontSize: 10, color: '#ff9d5c', textShadow: '0 1px 2px #000' }}>⚡ onset</span>}
        {level.speaking && <span style={{ fontSize: 10, color: '#6aa2ff', textShadow: '0 1px 2px #000' }}>🔊 bot speaking</span>}
        <span className="mono" style={{ marginLeft: 'auto', fontSize: 10, color: '#8aa', textShadow: '0 1px 2px #000' }}>
          {level.rms.toFixed(3)}
        </span>
      </div>
      {/* RMS bar: mean body + a peak marker (a 30ms transient would otherwise be
          invisible at a 10 Hz report rate), with the live floor as a tick. */}
      <div style={{ position: 'relative', height: 6, borderRadius: 3, background: 'rgba(7,10,17,0.72)', overflow: 'hidden' }}
        title={`rms ${level.rms.toFixed(4)} · peak ${level.peak.toFixed(4)} · floor ${level.floor.toFixed(4)}`}>
        <div style={{ position: 'absolute', inset: 0, width: pct(level.rms), background: level.voiced ? '#7fe08c' : '#4a5876', transition: 'width 90ms linear' }} />
        <div style={{ position: 'absolute', top: 0, bottom: 0, left: pct(level.peak), width: 2, background: '#e8eefc', opacity: 0.85 }} />
        <div style={{ position: 'absolute', top: -1, bottom: -1, left: pct(level.floor), width: 1, background: '#ffd66b', opacity: 0.95 }} />
      </div>
    </div>
  );
}

/** Subscribe to this stream's ~10 Hz audio-level results; null until one arrives
 *  (a video-only source never emits any, so the meter simply stays hidden). Also
 *  self-clears if the reports stop — a stale frozen bar reads as a live silent
 *  room, which is exactly the wrong thing to believe. */
function useLevel(streamId: string): Level | null {
  const [level, setLevel] = useState<Level | null>(null);
  const atRef = useRef(0);
  useStationEvents('perception', useCallback((e) => {
    if (e.kind !== 'audio-level') return;
    const r = e.payload as { streamId?: string; payload?: Level } | null;
    if (r?.streamId !== streamId || !r.payload) return;
    atRef.current = Date.now();
    setLevel(r.payload);
  }, [streamId]));
  useEffect(() => {
    setLevel(null); atRef.current = 0;
    const t = setInterval(() => { if (atRef.current && Date.now() - atRef.current > 1500) setLevel(null); }, 500);
    return () => clearInterval(t);
  }, [streamId]);
  return level;
}

export function LiveTile({ streamId, label, decoded }: { streamId: string; label: string; decoded?: boolean }) {
  // Decoded sources (the rover's binary /sense ingest) aren't SFU producers —
  // there's no WebRTC track to consume, so the recvonly PC would wait for a
  // `viewer-offer` that never arrives and hang at "connecting…" forever. Render
  // them from the latest-JPEG endpoint instead (the same frames the perception
  // seam sees). Audio still flows through the pipeline (STT); it just has no
  // live-listen path here, which is fine for a monitoring tile.
  if (decoded) return <DecodedTile streamId={streamId} label={label} />;
  return <SfuTile streamId={streamId} label={label} />;
}

/** A decoded source rendered from its latest JPEG. Before the first frame lands
 *  (a just-claimed rover 404s on /frame) we poll slowly and render NO <img> — so
 *  the browser's broken-image glyph never flashes and we don't hammer 404s at
 *  5 req/s; once a frame arrives we speed up to ~5 fps. */
function DecodedTile({ streamId, label }: { streamId: string; label: string }) {
  const [tick, setTick] = useState(0);
  const [ok, setOk] = useState(false);
  // The meter matters MORE here: the rover's PDM mic runs its own silence floor
  // (SENSE_SILENCE_FLOOR), and "why did the rover not hear that" is exactly a
  // bar-vs-tick question.
  const level = useLevel(streamId);
  useEffect(() => {
    // slow probe until the first frame; brisk once flowing.
    const t = setInterval(() => setTick((n) => n + 1), ok ? 200 : 1000);
    return () => clearInterval(t);
  }, [ok]);
  const src = `/api/perception/frame/${encodeURIComponent(streamId)}?t=${tick}`;
  // Hidden probe <img> drives ok on/off without ever showing a broken glyph.
  return (
    <div style={{ position: 'relative', borderRadius: 12, overflow: 'hidden', background: '#0b0e16', border: '2px solid #1c2233', aspectRatio: '4 / 3' }}>
      <img
        src={src}
        alt=""
        onLoad={() => setOk(true)}
        onError={() => setOk(false)}
        style={ok
          ? { width: '100%', display: 'block', aspectRatio: '4 / 3', objectFit: 'cover' }
          : { display: 'none' }}
      />
      {!ok && (
        <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', color: '#8aa', fontSize: 13 }}>
          <div style={{ textAlign: 'center' }}>
            <div style={{ fontSize: 24, marginBottom: 6, opacity: 0.7 }}>📷</div>
            waiting for frame…<br />
            <span style={{ opacity: 0.6, fontSize: 12 }}>{label} · decoded source</span>
          </div>
        </div>
      )}
      <div style={{ position: 'absolute', top: 6, left: 8, fontSize: 12, color: '#cbd5e1', textShadow: '0 1px 2px #000' }}>
        <span className="mono">{label}</span> <span style={{ opacity: 0.6 }}>· decoded</span>
      </div>
      {/* No button row on this tile, so the meter sits at the bottom edge. */}
      <AudioMeter level={level} bottom={8} />
    </div>
  );
}

function SfuTile({ streamId, label }: { streamId: string; label: string }) {
  const client = useStationClient();
  const videoRef = useRef<HTMLVideoElement>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  // One combined stream per tile: the SFU sends audio + video as SEPARATE
  // MediaStreams, so we must collect both tracks into a single stream — else the
  // <video>'s srcObject ends up with only whichever track arrived last (audio
  // gets dropped → silent). Keep our own stream and add each inbound track to it.
  const streamRef = useRef<MediaStream>(new MediaStream());
  const [live, setLive] = useState(false);
  const [audioOn, setAudioOn] = useState(false);
  // Whether video frames are actually decoding. A producer can be advertised with
  // video:true yet send no RTP (a half-dead/idle bot stream) — the PC still
  // connects, so 'connecting…' clears but the picture stays black. We poll
  // getStats for advancing frames/packets and surface a clear overlay so it's
  // obvious it's the bot, not the viewer: distinguish "audio only (no camera)"
  // from "nothing flowing" — an audio-only bot is working, just has no picture.
  const [videoFlowing, setVideoFlowing] = useState(false);
  const [audioFlowing, setAudioFlowing] = useState(false);
  // The Brain's OWN read of this mic — deliberately not the browser's. This is the
  // audio the endpointer actually gates STT on, which is the question being asked
  // when someone stares at this tile wondering why the bot didn't hear them.
  const level = useLevel(streamId);

  const join = useCallback(() => {
    pcRef.current?.close();
    streamRef.current = new MediaStream();
    const pc = new RTCPeerConnection();
    pcRef.current = pc;
    pc.ontrack = (e) => {
      streamRef.current.addTrack(e.track);
      if (videoRef.current) {
        videoRef.current.srcObject = streamRef.current;
        void videoRef.current.play().catch(() => {}); // autoplay may need this nudge
        setLive(true);
      }
    };
    pc.onicecandidate = (e) => {
      if (e.candidate) client.publish('media', 'viewer-ice', { streamId, candidate: e.candidate.toJSON() });
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') setLive(false);
    };
    client.publish('media', 'viewer-ready', { streamId });
  }, [client, streamId]);

  useEffect(() => {
    join();
    return () => {
      client.publish('media', 'viewer-leave', { streamId });
      pcRef.current?.close();
      pcRef.current = null;
    };
  }, [join, client, streamId]);

  // Only this tile's signaling (matching streamId) drives its PC.
  useStationEvents('media', useCallback((e) => {
    const p = e.payload as Record<string, unknown> | null;
    if (p?.streamId !== streamId) return;
    const pc = pcRef.current;
    if (e.kind === 'viewer-offer' && pc && p?.sdp) {
      void (async () => {
        await pc.setRemoteDescription({ type: 'offer', sdp: p.sdp as string });
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        client.publish('media', 'viewer-answer', { streamId, sdp: answer.sdp });
      })();
    } else if (e.kind === 'viewer-ice' && pc && p?.candidate) {
      void pc.addIceCandidate(p.candidate as RTCIceCandidateInit).catch(() => {});
    }
  }, [client, streamId]));

  // Poll inbound stats: a track is "flowing" only if its counter keeps advancing
  // (video → framesDecoded, audio → packetsReceived). Reset whenever the streamId
  // changes (new tile). Tracked separately so audio-only bots read as working.
  useEffect(() => {
    setVideoFlowing(false); setAudioFlowing(false);
    let lastV = -1, lastA = -1, alive = true;
    const t = setInterval(async () => {
      const pc = pcRef.current;
      if (!pc || !alive) return;
      let frames = 0, audioPkts = 0;
      (await pc.getStats()).forEach((s) => {
        if (s.type !== 'inbound-rtp') return;
        const r = s as RTCInboundRtpStreamStats;
        if (r.kind === 'video') frames = r.framesDecoded ?? 0;
        if (r.kind === 'audio') audioPkts = r.packetsReceived ?? 0;
      });
      setVideoFlowing(frames > lastV && frames > 0);
      setAudioFlowing(audioPkts > lastA && audioPkts > 0);
      lastV = frames; lastA = audioPkts;
    }, 2000);
    return () => { alive = false; clearInterval(t); };
  }, [streamId]);

  // Keep the element's mute state in sync and (re)start playback when this tile
  // becomes the audio source — unmuting a media element can require a fresh
  // play() in some browsers, and the user's click on the tile is the gesture
  // that unblocks audio autoplay.
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !audioOn;
    void v.play().catch(() => {});
  }, [audioOn, live]);

  return (
    <div style={{ position: 'relative', borderRadius: 12, overflow: 'hidden', background: '#0b0e16', border: audioOn ? '2px solid #6aa2ff' : '2px solid #1c2233' }}>
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted={!audioOn}
        style={{ width: '100%', display: 'block', aspectRatio: '4 / 3' }}
      />
      <div style={{ position: 'absolute', top: 6, left: 8, fontSize: 12, color: '#cbd5e1', textShadow: '0 1px 2px #000' }}>
        <span className="mono">{label}</span> {!live && '· connecting…'}
      </div>
      {/* Connected but no video frames → either audio-only (working, no camera) or
          nothing flowing (dead stream). Distinguish them instead of a silent black
          box that always reads as "broken". */}
      {live && !videoFlowing && (
        <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center',
          background: 'rgba(7,10,17,0.78)', color: '#8aa', fontSize: 13, textAlign: 'center', padding: 16 }}>
          <div>
            <div style={{ fontSize: 24, marginBottom: 6, opacity: 0.7 }}>{audioFlowing ? '🎙' : '📵'}</div>
            {audioFlowing ? 'audio only' : 'no live video'}<br />
            <span style={{ opacity: 0.6, fontSize: 12 }}>
              {audioFlowing ? `${label} is streaming audio but no camera` : `connected, but ${label} isn’t streaming frames`}
            </span>
          </div>
        </div>
      )}
      {/* After the scrim so the meter stays readable on an audio-only bot — that is
          precisely the case where the audio signals are the only thing to look at. */}
      <AudioMeter level={level} />
      {/* Audio is OFF by default (mic↔speaker feedback). Explicit per-tile enable. */}
      <button
        onClick={() => setAudioOn((a) => !a)}
        title={audioOn ? 'Mute audio' : 'Enable audio (may echo if near the bot)'}
        style={{ position: 'absolute', bottom: 6, left: 6, padding: '4px 8px' }}
      >
        {audioOn ? '🔊 Audio on' : '🔇 Enable audio'}
      </button>
      <EnrollButton streamId={streamId} />
    </div>
  );
}

/** "Enroll this person" — names the face currently on screen into the gallery. */
function EnrollButton({ streamId }: { streamId: string }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const enroll = async () => {
    const name = window.prompt('Name this person (enrolls the face on screen):')?.trim();
    if (!name) return;
    setBusy(true); setMsg(null);
    try {
      const r = await api.post<{ ok: boolean; reason?: string }>('/perception/enroll', { streamId, name });
      setMsg(r.ok ? `✓ enrolled ${name}` : `✗ ${r.reason ?? 'failed'}`);
    } catch { setMsg('✗ error'); }
    setBusy(false);
    setTimeout(() => setMsg(null), 4000);
  };
  return (
    <button
      onClick={enroll}
      disabled={busy}
      title="Enroll the face currently on screen"
      style={{ position: 'absolute', bottom: 6, right: 6, padding: '4px 8px' }}
    >
      {busy ? '…' : msg ?? '🪪 Enroll'}
    </button>
  );
}
