package dev.orbit.dock.tts

import java.io.ByteArrayOutputStream
import java.io.InputStream
import com.google.common.truth.Truth.assertThat
import org.junit.Test

/**
 * The streamed WAV reader must be bit-identical to the batch path it replaces
 * (BotTts.resamplePcm16), regardless of how the pipe fragments the bytes —
 * including single-byte reads that split samples and the header across reads.
 */
class WavPcmStreamReaderTest {

    // ── reference: the batch resampler, verbatim from BotTts ──
    private fun batchResample(src: ByteArray, srcRate: Int): ByteArray {
        if (srcRate == 16_000) return src
        val sb = java.nio.ByteBuffer.wrap(src).order(java.nio.ByteOrder.LITTLE_ENDIAN).asShortBuffer()
        val inN = src.size / 2
        val outN = (inN.toLong() * 16_000 / srcRate).toInt()
        val out = java.nio.ByteBuffer.allocate(outN * 2).order(java.nio.ByteOrder.LITTLE_ENDIAN)
        val step = srcRate.toDouble() / 16_000
        var pos = 0.0
        for (i in 0 until outN) {
            val idx = pos.toInt(); val frac = pos - idx
            val a = sb.get(idx.coerceIn(0, inN - 1)).toInt()
            val b = sb.get((idx + 1).coerceIn(0, inN - 1)).toInt()
            out.putShort((a + (b - a) * frac).toInt().toShort()); pos += step
        }
        return out.array()
    }

    private fun wav(rate: Int, channels: Int, pcm: ByteArray, extraChunk: Boolean = false): ByteArray {
        val out = ByteArrayOutputStream()
        val b = java.nio.ByteBuffer.allocate(1024).order(java.nio.ByteOrder.LITTLE_ENDIAN)
        b.put("RIFF".toByteArray()).putInt(0) // pipe-style: size is a lie
        b.put("WAVE".toByteArray())
        if (extraChunk) { b.put("LIST".toByteArray()).putInt(4).put("INFO".toByteArray()) }
        b.put("fmt ".toByteArray()).putInt(16)
        b.putShort(1).putShort(channels.toShort()).putInt(rate)
        b.putInt(rate * channels * 2).putShort((channels * 2).toShort()).putShort(16)
        b.put("data".toByteArray()).putInt(0) // unknown length on a pipe
        out.write(b.array(), 0, b.position())
        out.write(pcm)
        return out.toByteArray()
    }

    /** Feeds bytes in adversarial fragment sizes (1,2,3,5,7,…) to shake out
     *  split-sample and split-header handling. */
    private class DribbleStream(private val data: ByteArray) : InputStream() {
        private var pos = 0
        private var n = 0
        private val sizes = intArrayOf(1, 2, 3, 5, 7, 11, 64, 257)
        override fun read(): Int = if (pos < data.size) data[pos++].toInt() and 0xff else -1
        override fun read(b: ByteArray, off: Int, len: Int): Int {
            if (pos >= data.size) return -1
            val want = minOf(len, sizes[n++ % sizes.size], data.size - pos)
            data.copyInto(b, off, pos, pos + want)
            pos += want
            return want
        }
    }

    private fun runReader(bytes: ByteArray, chunkBytes: Int = 320): Pair<ByteArray, Long> {
        val got = ByteArrayOutputStream()
        val total = WavPcmStreamReader(DribbleStream(bytes), chunkBytes) { got.write(it) }.readAll()
        return got.toByteArray() to total
    }

    private fun tone(samples: Int, rate: Int): ByteArray {
        val b = java.nio.ByteBuffer.allocate(samples * 2).order(java.nio.ByteOrder.LITTLE_ENDIAN)
        for (i in 0 until samples) {
            b.putShort((Math.sin(i * 2 * Math.PI * 440 / rate) * 12_000).toInt().toShort())
        }
        return b.array()
    }

    @Test fun `24k stream matches the batch resampler bit-for-bit`() {
        val pcm = tone(24_000, 24_000) // 1s
        val (got, total) = runReader(wav(24_000, 1, pcm))
        assertThat(got).isEqualTo(batchResample(pcm, 24_000))
        assertThat(total).isEqualTo(got.size.toLong())
    }

    @Test fun `16k passes through unchanged`() {
        val pcm = tone(4_800, 16_000)
        val (got, _) = runReader(wav(16_000, 1, pcm))
        assertThat(got).isEqualTo(pcm)
    }

    @Test fun `unknown chunks before data are skipped`() {
        val pcm = tone(2_400, 24_000)
        val (got, _) = runReader(wav(24_000, 1, pcm, extraChunk = true))
        assertThat(got).isEqualTo(batchResample(pcm, 24_000))
    }

    @Test fun `stereo downmixes to the channel average`() {
        // L=1000, R=3000 constant → mono 2000
        val frames = 800
        val b = java.nio.ByteBuffer.allocate(frames * 4).order(java.nio.ByteOrder.LITTLE_ENDIAN)
        repeat(frames) { b.putShort(1000).putShort(3000) }
        val (got, _) = runReader(wav(16_000, 2, b.array()))
        assertThat(got.size).isEqualTo(frames * 2)
        val sb = java.nio.ByteBuffer.wrap(got).order(java.nio.ByteOrder.LITTLE_ENDIAN).asShortBuffer()
        for (i in 0 until frames) assertThat(sb.get(i).toInt()).isEqualTo(2000)
    }

    @Test fun `empty data yields zero bytes and no chunks`() {
        var chunks = 0
        val total = WavPcmStreamReader(DribbleStream(wav(24_000, 1, ByteArray(0))), 320) { chunks++ }.readAll()
        assertThat(total).isEqualTo(0L)
        assertThat(chunks).isEqualTo(0)
    }

    @Test fun `truncated header yields zero bytes`() {
        val whole = wav(24_000, 1, tone(100, 24_000))
        val (got, total) = runReader(whole.copyOf(20)) // cut inside fmt header
        assertThat(total).isEqualTo(0L)
        assertThat(got.size).isEqualTo(0)
    }

    @Test fun `chunks stream incrementally, not one blob`() {
        val pcm = tone(24_000, 24_000)
        var chunks = 0
        WavPcmStreamReader(DribbleStream(wav(24_000, 1, pcm)), 1600) { chunks++ }.readAll()
        assertThat(chunks).isGreaterThan(5)
    }
}
