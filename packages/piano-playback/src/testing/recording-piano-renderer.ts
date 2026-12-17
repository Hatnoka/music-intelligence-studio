/**
 * Inspectable Recording Piano Renderer for Deterministic Verification Tests.
 *
 * Records every scheduled `noteOn`, `noteOff`, `controlChange`, and `allNotesOff` command
 * along with its exact `audioTime`, `velocitySource`, and CC64 sustain-resolved audible
 * voice releases (`audibleReleases`), enabling precision assertions without audio hardware.
 */

import {
  resolveVoiceOwner,
  toVoiceKey,
  type AllNotesOffOptions,
  type PianoAudioRenderer,
  type RendererDiagnostics,
  type ScheduledControlCommand,
  type ScheduledNoteOffCommand,
  type ScheduledNoteOnCommand,
} from '../audio/piano-audio-renderer.js';
import { SustainPedalController } from '../events/sustain-pedal.js';
import type { VoiceOwner } from '../types.js';

export interface RecordedAudibleRelease {
  readonly noteId: string;
  readonly owner: VoiceOwner;
  readonly midiPitch: number;
  readonly audioTime: number;
  readonly reason: 'note_off' | 'pedal_up' | 'all_notes_off' | 'reset_controllers';
}

export class RecordingPianoRenderer implements PianoAudioRenderer {
  readonly name = 'recording-test-renderer';

  readonly noteOns: ScheduledNoteOnCommand[] = [];
  readonly noteOffs: ScheduledNoteOffCommand[] = [];
  readonly controlChanges: ScheduledControlCommand[] = [];
  readonly allNotesOffCalls: number[] = [];
  readonly resetControllersCalls: number[] = [];
  readonly audibleReleases: RecordedAudibleRelease[] = [];

  private readonly pedal = new SustainPedalController();
  private readonly activeByVoiceKey = new Map<
    string,
    { noteId: string; owner: VoiceOwner; midiPitch: number }
  >();
  private initialized = false;
  private disposed = false;
  private nodesCreated = 0;
  private nodesDisposed = 0;

  async initialize(): Promise<void> {
    if (this.disposed || this.initialized) return;
    this.initialized = true;
    this.nodesCreated += 1;
  }

  noteOn(cmd: ScheduledNoteOnCommand): void {
    if (this.disposed) return;
    this.noteOns.push(cmd);
    const owner = resolveVoiceOwner(cmd.owner);
    const key = toVoiceKey(cmd.noteId, owner);
    if (this.activeByVoiceKey.has(key)) {
      if (owner === 'playback') this.pedal.remove(key);
      this.nodesDisposed += 1;
    }
    this.activeByVoiceKey.set(key, { noteId: cmd.noteId, owner, midiPitch: cmd.midiPitch });
    if (owner === 'playback') {
      this.pedal.noteOn(key);
    }
    this.nodesCreated += 1;
  }

  noteOff(cmd: ScheduledNoteOffCommand): void {
    if (this.disposed) return;
    this.noteOffs.push(cmd);
    const owner = resolveVoiceOwner(cmd.owner);
    const key = toVoiceKey(cmd.noteId, owner);

    if (owner === 'audition') {
      const entry = this.activeByVoiceKey.get(key);
      if (!entry) return;
      this.activeByVoiceKey.delete(key);
      this.nodesDisposed += 1;
      this.audibleReleases.push({
        noteId: entry.noteId,
        owner: 'audition',
        midiPitch: entry.midiPitch,
        audioTime: cmd.audioTime,
        reason: 'note_off',
      });
      return;
    }

    const released = this.pedal.noteOff(key);
    for (const rKey of released) {
      const entry = this.activeByVoiceKey.get(rKey);
      if (!entry) continue;
      this.activeByVoiceKey.delete(rKey);
      this.nodesDisposed += 1;
      this.audibleReleases.push({
        noteId: entry.noteId,
        owner: entry.owner,
        midiPitch: entry.midiPitch,
        audioTime: cmd.audioTime,
        reason: 'note_off',
      });
    }
  }

  controlChange(cmd: ScheduledControlCommand): void {
    if (this.disposed) return;
    this.controlChanges.push(cmd);
    if (cmd.controlType === 'sustain_pedal') {
      const released = this.pedal.setPedalValue(cmd.value);
      for (const rKey of released) {
        const entry = this.activeByVoiceKey.get(rKey);
        if (!entry) continue;
        this.activeByVoiceKey.delete(rKey);
        this.nodesDisposed += 1;
        this.audibleReleases.push({
          noteId: entry.noteId,
          owner: entry.owner,
          midiPitch: entry.midiPitch,
          audioTime: cmd.audioTime,
          reason: 'pedal_up',
        });
      }
    }
  }

  allNotesOff(audioTime = 0, options?: AllNotesOffOptions): void {
    if (this.disposed) return;
    this.allNotesOffCalls.push(audioTime);
    const targetOwner = options?.owner;
    if (!targetOwner || targetOwner === 'playback') {
      this.pedal.releaseAll();
    }
    for (const [key, entry] of [...this.activeByVoiceKey.entries()]) {
      if (targetOwner && entry.owner !== targetOwner) continue;
      this.activeByVoiceKey.delete(key);
      this.nodesDisposed += 1;
      this.audibleReleases.push({
        noteId: entry.noteId,
        owner: entry.owner,
        midiPitch: entry.midiPitch,
        audioTime,
        reason: 'all_notes_off',
      });
    }
  }

  resetControllers(audioTime = 0): void {
    if (this.disposed) return;
    this.resetControllersCalls.push(audioTime);
    const released = this.pedal.setPedalValue(0);
    for (const rKey of released) {
      const entry = this.activeByVoiceKey.get(rKey);
      if (!entry) continue;
      this.activeByVoiceKey.delete(rKey);
      this.nodesDisposed += 1;
      this.audibleReleases.push({
        noteId: entry.noteId,
        owner: entry.owner,
        midiPitch: entry.midiPitch,
        audioTime,
        reason: 'reset_controllers',
      });
    }
  }

  getActiveVoiceKeys(): string[] {
    return [...this.activeByVoiceKey.keys()].sort();
  }

  getDiagnostics(): RendererDiagnostics {
    let playbackVoiceCount = 0;
    for (const entry of this.activeByVoiceKey.values()) {
      if (entry.owner === 'playback') playbackVoiceCount += 1;
    }
    return {
      rendererName: this.name,
      rendererKind: 'test_recording',
      activeVoiceCount: this.activeByVoiceKey.size,
      playbackVoiceCount,
      auditionVoiceCount: this.activeByVoiceKey.size - playbackVoiceCount,
      sustainedVoiceCount: this.pedal.sustainedCount,
      pedalDown: this.pedal.isPedalDown,
      totalNotesTriggered: this.noteOns.length,
      totalVoicesStolen: 0,
      totalNodesCreated: this.nodesCreated,
      totalNodesDisposed: this.nodesDisposed,
      disposed: this.disposed,
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.allNotesOff(0);
    if (this.initialized) {
      this.nodesDisposed += 1;
      this.initialized = false;
    }
    this.disposed = true;
  }
}
