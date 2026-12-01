
import { getLogger, silentLogger } from '@/lib/logger'

/**
 * Encodes a Float32Array of mono PCM samples into a standard WAV ArrayBuffer.
 * VAD delivers samples at 16 000 Hz; STT service accepts audio/wav.
 */
export function float32ToWav(
  samples: Float32Array,
  sampleRate: number
): ArrayBuffer {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Error('Invalid audio sample rate')
  }

  const numChannels = 1
  const bitsPerSample = 16
  const blockAlign = numChannels * (bitsPerSample / 8)
  const byteRate = sampleRate * blockAlign
  const dataSize = samples.length * blockAlign
  const buffer = new ArrayBuffer(44 + dataSize)
  const view = new DataView(buffer)

  function writeStr(offset: number, s: string) {
    for (let i = 0; i < s.length; i++) {
      view.setUint8(offset + i, s.charCodeAt(i))
    }
  }

  writeStr(0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeStr(8, 'WAVE')
  writeStr(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, numChannels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, byteRate, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, bitsPerSample, true)
  writeStr(36, 'data')
  view.setUint32(40, dataSize, true)

  let offset = 44

  for (let i = 0; i < samples.length; i++) {
    const sample = Number.isFinite(samples[i]) ? samples[i] : 0
    const clamped = Math.max(-1, Math.min(1, sample))

    view.setInt16(
      offset,
      clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff,
      true
    )

    offset += 2
  }

  return buffer
}

export interface AudioQueue {
  enqueue: (arrayBuffer: ArrayBuffer) => Promise<void>
  cancel: () => void
}

const ENABLE_CONVERSATION_AUDIO_DEBUG_LOGS = false

const audioQueueLogger = ENABLE_CONVERSATION_AUDIO_DEBUG_LOGS
  ? getLogger('audio-queue')
  : silentLogger

/**
 * Creates a gapless audio playback queue backed by the Web Audio API.
 * Each ArrayBuffer is decoded and scheduled in order.
 *
 * The AudioContext must be created during a user gesture to satisfy browser
 * autoplay policies.
 */
export function createAudioQueue(
  ctx: AudioContext,
  onIdle?: () => void
): AudioQueue {
  let nextTime = 0
  let generation = 0

  const sources: AudioBufferSourceNode[] = []
  const fallbackAudios = new Map<HTMLAudioElement, () => void>()

  let resolveSourcesDrained: (() => void) | null = null
  const pendingChunks: ArrayBuffer[] = []

  let draining = false
  let chain: Promise<void> = Promise.resolve()

  let lastDecodeFailTs = 0
  let lastScheduleFailTs = 0
  let chunkSeq = 0

  function notifyIdle(): void {
    if (
      !draining &&
      pendingChunks.length === 0 &&
      sources.length === 0 &&
      fallbackAudios.size === 0
    ) {
      onIdle?.()
    }
  }

  async function _decode(
    arrayBuffer: ArrayBuffer,
    generationToken: number,
    chunkId: number
  ): Promise<void> {
    if (generationToken !== generation || ctx.state === 'closed') return

    if (ctx.state === 'suspended') {
      audioQueueLogger.warn('resuming suspended audio context', {
        chunkId,
        generationToken,
      })

      try {
        await ctx.resume()

        audioQueueLogger.warn('audio context resumed', {
          chunkId,
          state: ctx.state,
        })
      } catch {
        audioQueueLogger.error('audio context resume failed', {
          chunkId,
          state: ctx.state,
        })
      }
    }

    if (generationToken !== generation || ctx.state === 'closed') return

    let decoded: AudioBuffer

    try {
      decoded = await ctx.decodeAudioData(arrayBuffer.slice(0))

      audioQueueLogger.warn('decoded TTS chunk', {
        chunkId,
        bytes: arrayBuffer.byteLength,
        durationMs: Math.round(decoded.duration * 1000),
        sampleRate: decoded.sampleRate,
        channels: decoded.numberOfChannels,
      })
    } catch (error) {
      if (generationToken !== generation) return

      const now = Date.now()

      if (now - lastDecodeFailTs > 5000) {
        audioQueueLogger.warn('decode failed for TTS chunk', {
          chunkId,
          bytes: arrayBuffer.byteLength,
          error: error instanceof Error ? error.message : String(error),
        })

        lastDecodeFailTs = now
      }

      await _fallbackPlay(arrayBuffer.slice(0), generationToken, chunkId)
      return
    }

    if (generationToken !== generation) return

    let source: AudioBufferSourceNode

    try {
      source = ctx.createBufferSource()
      source.buffer = decoded
      source.connect(ctx.destination)
    } catch {
      return
    }

    const now = ctx.currentTime
    const startAt = Math.max(now + 0.005, nextTime)

    source.onended = () => {
      const idx = sources.indexOf(source)

      if (idx !== -1) {
        sources.splice(idx, 1)
      }

      try {
        source.disconnect()
      } catch {
        // Already disconnected.
      }

      if (generationToken === generation) {
        if (sources.length === 0) {
          resolveSourcesDrained?.()
          resolveSourcesDrained = null
        }

        audioQueueLogger.warn('TTS chunk playback ended', {
          chunkId,
          remainingSources: sources.length,
        })

        notifyIdle()
      }
    }

    sources.push(source)

    try {
      source.start(startAt)

      audioQueueLogger.warn('scheduled TTS chunk playback', {
        chunkId,
        startAt,
        now,
        nextTime,
        durationMs: Math.round(decoded.duration * 1000),
      })
    } catch (error) {
      const idx = sources.indexOf(source)

      if (idx !== -1) {
        sources.splice(idx, 1)
      }

      try {
        source.disconnect()
      } catch {
        // Ignore cleanup errors.
      }

      const timestamp = Date.now()

      if (timestamp - lastScheduleFailTs > 5000) {
        audioQueueLogger.warn('failed to schedule TTS chunk playback', {
          chunkId,
          error: error instanceof Error ? error.message : String(error),
        })

        lastScheduleFailTs = timestamp
      }

      if (sources.length === 0) {
        resolveSourcesDrained?.()
        resolveSourcesDrained = null
      }

      return
    }

    if (generationToken !== generation) {
      try {
        source.stop(0)
      } catch {
        // Already stopped.
      }

      return
    }

    nextTime = startAt + decoded.duration
  }

  async function _fallbackPlay(
    arrayBuffer: ArrayBuffer,
    generationToken: number,
    chunkId: number
  ): Promise<void> {
    if (generationToken !== generation) return

    if (sources.length > 0) {
      await new Promise<void>((resolve) => {
        resolveSourcesDrained = resolve
      })

      if (generationToken !== generation) return
    }

    const header = new DataView(arrayBuffer)

    const isWav =
      header.byteLength >= 12 &&
      header.getUint32(0) === 0x52494646 &&
      header.getUint32(8) === 0x57415645

    const isOgg =
      header.byteLength >= 4 &&
      header.getUint32(0) === 0x4f676753

    const mimeType = isWav
      ? 'audio/wav'
      : isOgg
        ? 'audio/ogg'
        : 'audio/mpeg'

    const blob = new Blob([arrayBuffer], {
      type: mimeType,
    })

    const url = URL.createObjectURL(blob)
    const audio = new Audio(url)

    audioQueueLogger.warn('using HTMLAudio fallback for TTS chunk', {
      chunkId,
      bytes: arrayBuffer.byteLength,
      mimeType,
    })

    await new Promise<void>((resolve) => {
      let finished = false

      const done = () => {
        if (finished) return

        finished = true

        audio.removeEventListener('ended', done)
        audio.removeEventListener('error', done)

        URL.revokeObjectURL(url)
        fallbackAudios.delete(audio)

        if (generationToken === generation) {
          notifyIdle()
        }

        resolve()
      }

      fallbackAudios.set(audio, done)

      audio.addEventListener('ended', done)
      audio.addEventListener('error', done)

      void audio
        .play()
        .then(() => {
          audioQueueLogger.warn('HTMLAudio fallback playback started', {
            chunkId,
          })
        })
        .catch((error) => {
          audioQueueLogger.error('HTMLAudio fallback playback failed', {
            chunkId,
            error: error instanceof Error ? error.message : String(error),
          })

          done()
        })
    })
  }

  async function _drain(generationToken: number): Promise<void> {
    try {
      while (
        generationToken === generation &&
        pendingChunks.length > 0
      ) {
        const nextChunk = pendingChunks.shift()

        if (!nextChunk) break

        const chunkId = ++chunkSeq

        audioQueueLogger.warn('draining queued TTS chunk', {
          chunkId,
          generationToken,
          pendingAfterShift: pendingChunks.length,
          bytes: nextChunk.byteLength,
          ctxState: ctx.state,
        })

        await _decode(nextChunk, generationToken, chunkId)
      }
    } finally {
      if (generationToken === generation) {
        draining = false
        notifyIdle()
      }
    }
  }

  function enqueue(arrayBuffer: ArrayBuffer): Promise<void> {
    if (ctx.state === 'closed') {
      audioQueueLogger.warn('cannot enqueue audio: context is closed')
      return Promise.resolve()
    }

    if (arrayBuffer.byteLength === 0) {
      audioQueueLogger.warn('ignoring empty TTS audio chunk')
      return Promise.resolve()
    }

    const generationToken = generation

    pendingChunks.push(arrayBuffer)

    audioQueueLogger.warn('queued TTS chunk for playback', {
      generationToken,
      bytes: arrayBuffer.byteLength,
      queued: pendingChunks.length,
      draining,
      ctxState: ctx.state,
    })

    if (!draining) {
      draining = true

      chain = chain
        .then(() => _drain(generationToken))
        .catch((error) => {
          audioQueueLogger.error('audio queue drain failed', {
            error: error instanceof Error ? error.message : String(error),
          })

          if (generationToken === generation) {
            draining = false
            notifyIdle()
          }
        })
    }

    return chain
  }

  function cancel(): void {
    generation += 1

    audioQueueLogger.warn('cancel called on audio queue', {
      generation,
      activeSources: sources.length,
      fallbackAudios: fallbackAudios.size,
      pendingChunks: pendingChunks.length,
    })

    if (pendingChunks.length > 0) {
      audioQueueLogger.warn(
        'canceling playback and dropping queued TTS chunks',
        {
          chunks: pendingChunks.length,
        }
      )
    }

    pendingChunks.length = 0

    for (const source of sources) {
      source.onended = null

      try {
        source.stop(0)
      } catch {
        // Already stopped.
      }

      try {
        source.disconnect()
      } catch {
        // Ignore cleanup errors.
      }
    }

    sources.length = 0

    for (const [audio, finish] of fallbackAudios) {
      try {
        audio.pause()
        audio.removeAttribute('src')
        audio.load()
      } catch {
        // Ignore cleanup errors.
      } finally {
        finish()
      }
    }

    resolveSourcesDrained?.()
    resolveSourcesDrained = null

    nextTime = 0
    draining = false
    chain = Promise.resolve()

    notifyIdle()
  }

  return {
    enqueue,
    cancel,
  }
}
