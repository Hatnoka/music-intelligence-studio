/**
 * Command-Based Undo / Redo History (`CommandHistory`).
 *
 * Strictly separate from both Transient Editor State and Persisted Music IR Revisions:
 * - Bounded memory depth (`maxEntries`, default 200) evicts oldest entries cleanly.
 * - Multi-note drags commit as ONE logical command (zero commands created per pointermove).
 * - Supports explicit grouping (`runGrouped` / `CompositeCommand`).
 * - Tracks `savedCursor` so `isDirty()` stays strictly accurate across undo/redo back to
 *   the last saved revision — and Undo/Redo NEVER mutates any persisted server revision!
 */

import type { MusicIrScoreDocument } from '@mis/music-ir';
import { CompositeCommand } from '../commands/commands.js';
import type { CommandExecutionResult, PianoRollCommand } from '../commands/types.js';

export interface HistorySnapshot {
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly undoDepth: number;
  readonly redoDepth: number;
  readonly undoLabel: string | null;
  readonly redoLabel: string | null;
  readonly isDirty: boolean;
  readonly maxEntries: number;
}

export class CommandHistory {
  private readonly maxEntries: number;
  private stack: PianoRollCommand[] = [];
  /** Index pointing to the last executed command (`-1` means at initial baseline). */
  private cursor = -1;
  /** Monotonic command ID at the most recently persisted revision (null = initial clean baseline, `'__evicted__'` = dirty). */
  private savedMarkerId: string | null = null;
  private evictedBeyondSaved = false;
  private initialBaselineEvicted = false;

  private activeGroupLabel: string | null = null;
  private activeGroupCommands: PianoRollCommand[] = [];

  constructor(options?: { maxEntries?: number }) {
    this.maxEntries = Math.max(1, Math.min(2000, Math.floor(options?.maxEntries ?? 200)));
  }

  execute(
    command: PianoRollCommand,
    doc: MusicIrScoreDocument,
  ): CommandExecutionResult {
    const result = command.execute(doc);
    if (result.document === doc) {
      // No-op command (e.g., drag cancelled with zero delta) does not pollute undo stack
      return result;
    }

    if (this.activeGroupLabel !== null) {
      this.activeGroupCommands.push(command);
      return result;
    }

    this.pushExecutedCommand(command);
    return result;
  }

  /**
   * Begins collecting subsequent executed commands into a single logical Undo/Redo step.
   */
  beginGroup(label: string): void {
    if (this.activeGroupLabel !== null) {
      this.commitGroup();
    }
    this.activeGroupLabel = label;
    this.activeGroupCommands = [];
  }

  /**
   * Commits all commands executed since `beginGroup` as one `CompositeCommand`.
   */
  commitGroup(): boolean {
    if (this.activeGroupLabel === null) return false;
    const label = this.activeGroupLabel;
    const cmds = this.activeGroupCommands;
    this.activeGroupLabel = null;
    this.activeGroupCommands = [];

    if (cmds.length === 0) return false;
    if (cmds.length === 1) {
      this.pushExecutedCommand(cmds[0]!);
    } else {
      this.pushExecutedCommand(new CompositeCommand(label, cmds));
    }
    return true;
  }

  get canUndo(): boolean {
    return this.cursor >= 0;
  }

  get canRedo(): boolean {
    return this.cursor < this.stack.length - 1;
  }

  undo(doc: MusicIrScoreDocument): CommandExecutionResult | null {
    if (!this.canUndo) return null;
    const cmd = this.stack[this.cursor]!;
    const res = cmd.undo(doc);
    this.cursor -= 1;
    return res;
  }

  redo(doc: MusicIrScoreDocument): CommandExecutionResult | null {
    if (!this.canRedo) return null;
    const cmd = this.stack[this.cursor + 1]!;
    const res = cmd.execute(doc);
    this.cursor += 1;
    return res;
  }

  /**
   * Returns the command ID at the current cursor (`null` when at the initial clean baseline).
   */
  getCurrentMarkerId(): string | null {
    return this.cursor >= 0 ? this.stack[this.cursor]!.id : null;
  }

  /**
   * Marks the current history position as matching the latest persisted server revision.
   */
  markSaved(): void {
    this.evictedBeyondSaved = false;
    this.savedMarkerId = this.getCurrentMarkerId();
  }

  /**
   * Marks a specific previously captured history marker as saved (used when an async save
   * completes after the user already committed additional local edits mid-flight).
   */
  markSavedAt(markerId: string | null): void {
    this.savedMarkerId = markerId;
    if (markerId === null) {
      this.evictedBeyondSaved = this.initialBaselineEvicted;
      return;
    }
    this.evictedBeyondSaved = !this.stack.some((c) => c.id === markerId);
  }

  isDirty(): boolean {
    if (this.evictedBeyondSaved) return true;
    const currentId = this.cursor >= 0 ? this.stack[this.cursor]!.id : null;
    return currentId !== this.savedMarkerId;
  }

  clear(): void {
    this.stack = [];
    this.cursor = -1;
    this.savedMarkerId = null;
    this.evictedBeyondSaved = false;
    this.initialBaselineEvicted = false;
    this.activeGroupLabel = null;
    this.activeGroupCommands = [];
  }

  getSnapshot(): HistorySnapshot {
    return {
      canUndo: this.canUndo,
      canRedo: this.canRedo,
      undoDepth: this.cursor + 1,
      redoDepth: this.stack.length - 1 - this.cursor,
      undoLabel: this.canUndo ? this.stack[this.cursor]!.label : null,
      redoLabel: this.canRedo ? this.stack[this.cursor + 1]!.label : null,
      isDirty: this.isDirty(),
      maxEntries: this.maxEntries,
    };
  }

  private pushExecutedCommand(command: PianoRollCommand): void {
    // Discard any invalidated redo branch
    if (this.cursor < this.stack.length - 1) {
      const discarded = this.stack.slice(this.cursor + 1);
      if (this.savedMarkerId !== null && discarded.some((c) => c.id === this.savedMarkerId)) {
        this.evictedBeyondSaved = true;
      }
      this.stack = this.stack.slice(0, this.cursor + 1);
    }

    this.stack.push(command);
    this.cursor += 1;

    // Enforce bounded memory depth
    if (this.stack.length > this.maxEntries) {
      const overflow = this.stack.length - this.maxEntries;
      const evicted = this.stack.slice(0, overflow);
      this.initialBaselineEvicted = true;
      if (
        this.savedMarkerId === null ||
        evicted.some((c) => c.id === this.savedMarkerId)
      ) {
        this.evictedBeyondSaved = true;
      }
      this.stack = this.stack.slice(overflow);
      this.cursor = this.stack.length - 1;
    }
  }
}
