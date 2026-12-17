/**
 * Dedicated Web Worker for off-main-thread Standard MIDI File parsing and validation.
 *
 * Keeps the Piano Roll UI thread responsive even when importing dense 10k–40k-note MIDI files.
 * Depends strictly on `@mis/midi-io` (zero React/DOM/network access).
 */

import {
  MidiIoError,
  importMidiToMusicIr,
  type MidiImportContext,
  type MidiImportOptions,
  type MidiImportResult,
} from '@mis/midi-io';

export interface MidiImportWorkerRequest {
  readonly id: number;
  readonly buffer: ArrayBuffer;
  readonly context: MidiImportContext;
  readonly options?: MidiImportOptions;
}

export type MidiImportWorkerResponse =
  | {
      readonly id: number;
      readonly ok: true;
      readonly result: MidiImportResult;
    }
  | {
      readonly id: number;
      readonly ok: false;
      readonly errorCode: string;
      readonly message: string;
    };

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<MidiImportWorkerRequest>) => void) | null;
  postMessage: (message: MidiImportWorkerResponse) => void;
};

workerScope.onmessage = (event: MessageEvent<MidiImportWorkerRequest>) => {
  const { id, buffer, context, options } = event.data;
  try {
    const bytes = new Uint8Array(buffer);
    const result = importMidiToMusicIr(bytes, context, options);
    workerScope.postMessage({ id, ok: true, result });
  } catch (err) {
    if (err instanceof MidiIoError) {
      workerScope.postMessage({
        id,
        ok: false,
        errorCode: err.code,
        message: err.message,
      });
      return;
    }
    workerScope.postMessage({
      id,
      ok: false,
      errorCode: 'MIDI_PARSE_ERROR',
      message: err instanceof Error ? err.message : 'Failed to parse MIDI file.',
    });
  }
};
