import Link from 'next/link';
import { IS_PUBLIC_DEMO } from '../lib/demo-mode';

/**
 * Mandatory User-Facing CC-BY-3.0 Attribution Notice for Salamander Grand Piano V3.
 *
 * Satisfies Creative Commons Attribution 3.0 Unported Section 4(b) & Section 3(b):
 * - Credits original author (Alexander Holm) & title (Salamander Grand Piano V3).
 * - Links directly to the CC-BY-3.0 license URI.
 * - Indicates transcoding/subset modifications by Music Intelligence Studio.
 * - Links to full legal credits page (/credits) without implying author endorsement.
 */
export function AudioAttributionNotice() {
  return (
    <footer className="mt-16 border-t border-zinc-800/80 bg-zinc-950/90 text-xs text-zinc-400">
      <div className="mx-auto flex max-w-5xl flex-col gap-2 px-6 py-5 sm:flex-row sm:items-center sm:justify-between">
        <p className="leading-relaxed">
          Acoustic piano playback uses{' '}
          <span className="text-zinc-200">Salamander Grand Piano V3</span> by{' '}
          <span className="text-zinc-200">Alexander Holm</span>, licensed under{' '}
          <a
            href="https://creativecommons.org/licenses/by/3.0/"
            target="_blank"
            rel="noopener noreferrer"
            className="underline decoration-zinc-600 underline-offset-2 hover:text-white"
          >
            CC-BY-3.0
          </a>{' '}
          (3-layer web Opus/AAC transcode by Music Intelligence Studio; no endorsement implied).
          {IS_PUBLIC_DEMO && (
            <span className="text-zinc-500">
              {' '}
              In this browser-only Public Demo, playback uses the built-in Web Audio synthesizer
              with no external sample CDN fetches.
            </span>
          )}
        </p>
        <Link
          href="/credits"
          className="shrink-0 text-indigo-400 hover:text-indigo-300 underline underline-offset-2"
        >
          Audio &amp; License Credits
        </Link>
      </div>
    </footer>
  );
}
