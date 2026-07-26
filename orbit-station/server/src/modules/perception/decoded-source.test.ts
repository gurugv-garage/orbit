/**
 * Decoded-source seam (single-brain refactor): a non-RTP transport (the rover's
 * binary /sense ingest) pushes already-decoded JPEG/PCM into the
 * PerceptionProcessingHub and the SAME processor machinery runs — lifecycle,
 * bot-binding gating, source filtering, result routing.
 *
 *   npx tsx --test src/modules/perception/decoded-source.test.ts
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Bus } from '../../core/bus.js';
import { PerceptionProcessingHub } from './perception-processing-hub.js';
import type { StreamContext, StreamProcessor } from './processor.js';
import type { MediaKind } from '../media/tap.js';
import { FrameGrabber } from './face/frame-grabber.js';

function fakeProcessor(id: string, kinds: MediaKind[]) {
  const seen = { starts: [] as string[], ends: [] as string[], pcm: 0, jpeg: 0, ctx: undefined as StreamContext | undefined };
  const p: StreamProcessor = {
    id,
    sources: '*',
    mediaKinds: kinds,
    channels: [],
    onStreamStart(ctx: StreamContext) { seen.starts.push(ctx.streamId); seen.ctx = ctx; },
    onStreamEnd(streamId: string) { seen.ends.push(streamId); },
    onPcm() { seen.pcm++; },
    onJpeg() { seen.jpeg++; },
  };
  return { p, seen };
}

test('decoded source: attach starts processors, buffers fan out, detach ends', () => {
  const bus = new Bus();
  const hub = new PerceptionProcessingHub(
    bus, (id) => `bot-of-${id}`, undefined,
    (id) => ({ id, name: 'sense', kind: 'rover-esp32-sense' }),
  );
  const audio = fakeProcessor('audio-proc', ['audio']);
  const video = fakeProcessor('video-proc', ['video']);
  hub.register(audio.p);
  hub.register(video.p);

  hub.attachDecodedSource('sense-abc', ['audio', 'video']);
  assert.deepEqual(audio.seen.starts, ['sense-abc']);
  assert.deepEqual(video.seen.starts, ['sense-abc']);
  assert.deepEqual(
    audio.seen.ctx?.component,
    { id: 'sense-abc', name: 'sense', kind: 'rover-esp32-sense' },
    'ctx carries the source component address (v2 source tag)',
  );

  hub.pushPcm('sense-abc', new Int16Array(1600));
  hub.pushPcm('sense-abc', new Int16Array(1600));
  hub.pushJpeg('sense-abc', Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  assert.equal(audio.seen.pcm, 2, 'audio processor got both PCM chunks');
  assert.equal(audio.seen.jpeg, 0, 'audio processor got no frames');
  assert.equal(video.seen.jpeg, 1, 'video processor got the frame');
  assert.equal(video.seen.pcm, 0);

  hub.detachDecodedSource('sense-abc');
  assert.deepEqual(audio.seen.ends, ['sense-abc']);
  assert.deepEqual(video.seen.ends, ['sense-abc']);
});

test('decoded source: unclaimed device is gated until botReady; starts late on claim', () => {
  const bus = new Bus();
  let claimed = false;
  const hub = new PerceptionProcessingHub(bus, () => 'rover-den', () => claimed);
  const audio = fakeProcessor('audio-proc', ['audio']);
  hub.register(audio.p);

  hub.attachDecodedSource('sense-abc', ['audio']);
  hub.pushPcm('sense-abc', new Int16Array(1600));
  assert.equal(audio.seen.starts.length, 0, 'unclaimed: no processor start');
  assert.equal(audio.seen.pcm, 0, 'unclaimed: no media delivered');

  claimed = true; // console claim lands
  hub.pushPcm('sense-abc', new Int16Array(1600));
  assert.deepEqual(audio.seen.starts, ['sense-abc'], 'late start after claim');
  assert.equal(audio.seen.pcm, 1, 'media flows post-claim');
});

test('FrameGrabber.pushJpeg lands in latest() without ffmpeg', () => {
  const g = new FrameGrabber();
  assert.equal(g.latest(), null);
  const jpeg = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
  g.pushJpeg(jpeg);
  assert.deepEqual(g.latest(), jpeg);
});
