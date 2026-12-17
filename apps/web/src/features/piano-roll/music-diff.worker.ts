/**
 * Dedicated Web Worker executing `@mis/music-diff` off the main thread so large
 * 10k–40k-note score comparisons never block the Piano Roll UI thread.
 */

import {
  diffMusicScores,
  type MusicDiffOptions,
  type MusicDiffResult,
} from '@mis/music-diff';
import type { MusicIrScoreDocument } from '@mis/music-ir';

export interface MusicDiffWorkerRequest {
  readonly id: number;
  readonly base: MusicIrScoreDocument;
  readonly compare: MusicIrScoreDocument;
  readonly options?: MusicDiffOptions;
}

export type MusicDiffWorkerResponse =
  | {
      readonly id: number;
      readonly ok: true;
      readonly result: MusicDiffResult;
    }
  | {
      readonly id: number;
      readonly ok: false;
      readonly message: string;
    };

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<MusicDiffWorkerRequest>) => void) | null;
  postMessage: (message: MusicDiffWorkerResponse) => void;
};

workerScope.onmessage = (event: MessageEvent<MusicDiffWorkerRequest>) => {
  const { id, base, compare, options } = event.data;
  try {
    const result = diffMusicScores(base, compare, options);
    workerScope.postMessage({ id, ok: true, result });
  } catch (err) {
    workerScope.postMessage({
      id,
      ok: false,
      message: err instanceof Error ? err.message : 'Failed to compute score diff.',
    });
  }
};
