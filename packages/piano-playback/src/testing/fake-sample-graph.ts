/**
 * Deterministic Virtual Sample Audio Graph (`FakeSampleAudioGraph`) for Node.js CI Tests.
 *
 * Implements `SampleAudioGraphPort<FakeDecodedAudioBuffer>` so `PianoVoiceManager` and
 * `SamplePianoRenderer` execute identical scheduling, polyphony, voice stealing, CC64 sustain,
 * pitch shifting, and zero-leak cleanup paths in Node.js without physical audio hardware.
 */

import type { DecodedSampleLike } from '../samples/sample-cache.js';
import type { SampleAudioGraphPort, VoiceHandle } from '../samples/piano-voice-manager.js';

export interface FakeDecodedAudioBuffer extends DecodedSampleLike {
  readonly byteLength: number;
  readonly tag: string;
}

export interface RecordedSampleVoice {
  readonly id: number;
  readonly buffer: FakeDecodedAudioBuffer;
  readonly when: number;
  readonly playbackRate: number;
  readonly peakGain: number;
  readonly attackSeconds: number;
  readonly brightnessHz: number;
  readonly loopPoints: { startSeconds: number; endSeconds: number } | null;
  startedAt: number | null;
  releasedAt: number | null;
  releaseSeconds: number | null;
  disposed: boolean;
}

export class FakeSampleAudioGraph implements SampleAudioGraphPort<FakeDecodedAudioBuffer> {
  readonly voices: RecordedSampleVoice[] = [];
  readonly volumeChanges: Array<{ value: number; when: number }> = [];
  readonly expressionChanges: Array<{ value: number; when: number }> = [];

  private _currentTime = 0;
  private busInitialized = false;
  private nextVoiceId = 1;

  constructor(private readonly getTimeFn?: () => number) {}

  get currentTime(): number {
    return this.getTimeFn ? this.getTimeFn() : this._currentTime;
  }

  setCurrentTime(sec: number): void {
    this._currentTime = sec;
  }

  initializeBus(_masterGain: number): number {
    if (this.busInitialized) return 0;
    this.busInitialized = true;
    return 3;
  }

  setChannelVolume(normalizedVolume: number, when: number): void {
    this.volumeChanges.push({ value: normalizedVolume, when });
  }

  setExpression(normalizedExpression: number, when: number): void {
    this.expressionChanges.push({ value: normalizedExpression, when });
  }

  createSampleVoice(params: {
    buffer: FakeDecodedAudioBuffer;
    when: number;
    playbackRate: number;
    peakGain: number;
    attackSeconds: number;
    brightnessHz: number;
    loopPoints?: { startSeconds: number; endSeconds: number } | null;
    onEnded: () => void;
  }): VoiceHandle {
    const rec: RecordedSampleVoice = {
      id: this.nextVoiceId++,
      buffer: params.buffer,
      when: params.when,
      playbackRate: params.playbackRate,
      peakGain: params.peakGain,
      attackSeconds: params.attackSeconds,
      brightnessHz: params.brightnessHz,
      loopPoints: params.loopPoints ?? null,
      startedAt: null,
      releasedAt: null,
      releaseSeconds: null,
      disposed: false,
    };
    this.voices.push(rec);

    return {
      nodeCount: 3,
      start: (when: number) => {
        rec.startedAt = when;
      },
      scheduleRelease: (when: number, releaseSeconds: number) => {
        rec.releasedAt = when;
        rec.releaseSeconds = releaseSeconds;
      },
      stopImmediateAndDisconnect: () => {
        if (rec.disposed) return 0;
        rec.disposed = true;
        return 3;
      },
    };
  }

  disposeBus(): number {
    if (!this.busInitialized) return 0;
    this.busInitialized = false;
    return 3;
  }
}

/**
 * Decodes a standard 16-bit PCM RIFF/WAVE `ArrayBuffer` into `FakeDecodedAudioBuffer`
 * in Node.js CI (validates RIFF/WAVE headers so corrupted files fail decode accurately!).
 */
export async function decodePcmWavHeaderForTest(
  bytes: ArrayBuffer,
  tag = 'wav',
): Promise<FakeDecodedAudioBuffer> {
  if (bytes.byteLength < 44) {
    throw new Error('Invalid WAV file: shorter than 44-byte RIFF header.');
  }
  const view = new DataView(bytes);
  const riff =
    String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  const wave =
    String.fromCharCode(view.getUint8(8), view.getUint8(9), view.getUint8(10), view.getUint8(11));
  if (riff !== 'RIFF' || wave !== 'WAVE') {
    throw new Error(`Invalid WAV container signature: '${riff}/${wave}'.`);
  }
  const numChannels = view.getUint16(22, true);
  const sampleRate = view.getUint32(24, true);
  const bitsPerSample = view.getUint16(34, true);
  const dataBytes = view.getUint32(40, true);
  const bytesPerFrame = Math.max(1, numChannels * (bitsPerSample / 8));
  const length = Math.floor(dataBytes / bytesPerFrame);
  return {
    sampleRate,
    numberOfChannels: numChannels,
    length,
    duration: length / Math.max(1, sampleRate),
    byteLength: bytes.byteLength,
    tag,
  };
}
