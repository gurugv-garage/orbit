package dev.orbit.dock.tts

import java.io.EOFException
import java.io.InputStream

/**
 * Incremental WAV → 16 kHz mono PCM-16 reader for STREAMED TTS synthesis: the
 * read half of the pipe handed to `TextToSpeech.synthesizeToFile(pfd)`. Parses
 * the RIFF header as bytes arrive, then emits resampled PCM chunks the moment
 * the engine produces them — playback starts while the sentence is still being
 * synthesized, instead of after the whole WAV + a file round-trip (the
 * speakToSoundMs gap, measured p50 553ms / p90 4s on the batch path).
 *
 * A pipe target means the engine cannot seek back to patch chunk sizes, so the
 * declared data length is meaningless — PCM runs until EOF. Unknown RIFF chunks
 * (LIST, fact…) are skipped. Stereo is downmixed; only 16-bit PCM is accepted
 * (anything else emits nothing, and the caller's empty-output path handles it).
 *
 * The linear resampler is sample-exact with the batch `resamplePcm16`: output
 * sample i interpolates src[floor(i·step)]..[+1] on GLOBAL stream indices, with
 * the final samples clamped at EOF exactly like the batch clamp — so the two
 * paths are bit-identical and the unit tests assert equality.
 *
 * Pure JVM (InputStream in, chunks out): unit-testable without Android.
 */
class WavPcmStreamReader(
    private val input: InputStream,
    private val chunkBytes: Int = 3200, // 100ms @16k — two chunks fill the render prebuffer
    private val onChunk: (ByteArray) -> Unit,
) {
    private var srcRate = 0
    private var channels = 1

    // Resampler state: global source index of srcBuf[0], and the next global
    // output index. step = srcRate/16000; out i needs src floor(i*step) and +1.
    private var srcBuf = ShortArray(0)
    private var pendingLeft: Int? = null // stereo: an L whose R is in the next read
    private var srcLen = 0
    private var srcBase = 0L
    private var outIdx = 0L

    private val out = java.io.ByteArrayOutputStream(chunkBytes * 2)

    /** Parse the header and stream PCM until EOF. Returns total 16k bytes emitted. */
    fun readAll(): Long {
        var total = 0L
        try {
            if (!parseHeader()) return 0L
        } catch (_: EOFException) {
            return 0L // engine produced no audio (stopped mid-header)
        }
        if (srcRate <= 0) return 0L
        val step = srcRate.toDouble() / 16_000.0
        val raw = ByteArray(8192)
        var carry: Byte = 0
        var haveCarry = false
        while (true) {
            val n = input.read(raw)
            if (n < 0) break
            if (n == 0) continue
            // bytes → shorts (LE), carrying a split sample byte across reads
            var i = 0
            val shorts = ShortArray((n + if (haveCarry) 1 else 0) / 2)
            var s = 0
            if (haveCarry && n >= 1) {
                shorts[s++] = ((raw[0].toInt() shl 8) or (carry.toInt() and 0xff)).toShort()
                i = 1; haveCarry = false
            }
            while (i + 1 < n) {
                shorts[s++] = (((raw[i + 1].toInt()) shl 8) or (raw[i].toInt() and 0xff)).toShort()
                i += 2
            }
            if (i < n) { carry = raw[i]; haveCarry = true }
            total += pushSamples(shorts, s, step, flush = false)
        }
        total += pushSamples(ShortArray(0), 0, step, flush = true)
        if (out.size() > 0) { onChunk(out.toByteArray()); out.reset() }
        return total
    }

    /** Append [n] source samples (interleaved if stereo → downmixed) and emit
     *  every output sample whose interpolation window is now available; at
     *  [flush] emit the tail with the batch resampler's end-clamp. */
    private fun pushSamples(add: ShortArray, n: Int, step: Double, flush: Boolean): Long {
        // downmix + append STRAIGHT into srcBuf (no intermediate arrays, no
        // boxing — this runs on the thread feeding the 120ms render prebuffer,
        // and per-sample ArrayList<Short> churn risked GC-induced underrun).
        // Stereo carries a split L across reads.
        if (srcLen + n + 1 > srcBuf.size) {
            srcBuf = srcBuf.copyOf(maxOf(srcBuf.size * 2, srcLen + n + 1, 4096))
        }
        if (channels == 2) {
            var i = 0
            pendingLeft?.let { l ->
                if (i < n) { srcBuf[srcLen++] = ((l + add[i]) / 2).toShort(); i++; pendingLeft = null }
            }
            while (i + 1 < n) { srcBuf[srcLen++] = ((add[i] + add[i + 1]) / 2).toShort(); i += 2 }
            if (i < n) pendingLeft = add[i].toInt()
        } else {
            add.copyInto(srcBuf, srcLen, 0, n); srcLen += n
        }

        var emitted = 0L
        val lastGlobal = srcBase + srcLen - 1
        while (true) {
            val pos = outIdx * step
            val idx = pos.toLong()
            // stream mode: need idx+1 in hand; flush mode: clamp like the batch path
            if (!flush && idx + 1 > lastGlobal) break
            if (flush && idx > lastGlobal) break
            val frac = pos - idx
            val a = srcBuf[(idx - srcBase).toInt().coerceIn(0, srcLen - 1)].toInt()
            val b = srcBuf[(idx + 1 - srcBase).toInt().coerceIn(0, srcLen - 1)].toInt()
            val v = (a + (b - a) * frac).toInt()
            out.write(v and 0xff); out.write((v shr 8) and 0xff)
            outIdx++; emitted += 2
            if (out.size() >= chunkBytes) { onChunk(out.toByteArray()); out.reset() }
        }
        // drop source samples the next output can no longer need
        val needFrom = (outIdx * step).toLong()
        val dropTo = (needFrom - srcBase).toInt().coerceIn(0, srcLen)
        if (dropTo > 0) {
            srcBuf.copyInto(srcBuf, 0, dropTo, srcLen)
            srcLen -= dropTo; srcBase += dropTo
        }
        return emitted
    }

    /** RIFF → fmt (rate/channels/bits) → data. True when a PCM-16 data chunk
     *  begins; false on any unsupported format. */
    private fun parseHeader(): Boolean {
        val riff = readN(12)
        if (String(riff, 0, 4) != "RIFF" || String(riff, 8, 4) != "WAVE") return false
        while (true) {
            val head = readN(8)
            val id = String(head, 0, 4)
            val size = le32(head, 4)
            if (size < 0) return false // corrupt/misaligned header
            when (id) {
                "fmt " -> {
                    // RIFF chunks are word-aligned: an odd size carries a pad byte
                    // that is NOT counted in `size` — skipping it wrong here
                    // misaligns every later readN(8) into garbage sizes.
                    val fmt = readN(size.coerceAtLeast(16) + (size and 1))
                    val audioFormat = le16(fmt, 0)
                    channels = le16(fmt, 2)
                    srcRate = le32(fmt, 4)
                    val bits = le16(fmt, 14)
                    if (audioFormat != 1 || bits != 16 || channels !in 1..2) return false
                }
                "data" -> return srcRate > 0 // size is a lie on a pipe — read to EOF
                else -> readN(size + (size and 1)) // LIST/fact/… skip incl. pad byte
            }
        }
    }

    private fun readN(n: Int): ByteArray {
        val buf = ByteArray(n)
        var off = 0
        while (off < n) {
            val r = input.read(buf, off, n - off)
            if (r < 0) throw EOFException()
            off += r
        }
        return buf
    }

    private fun le16(b: ByteArray, o: Int) = (b[o].toInt() and 0xff) or ((b[o + 1].toInt() and 0xff) shl 8)
    private fun le32(b: ByteArray, o: Int) =
        (b[o].toInt() and 0xff) or ((b[o + 1].toInt() and 0xff) shl 8) or
            ((b[o + 2].toInt() and 0xff) shl 16) or ((b[o + 3].toInt() and 0xff) shl 24)
}
