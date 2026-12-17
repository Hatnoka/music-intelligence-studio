import type { Metadata } from 'next';
import Link from 'next/link';

export const metadata: Metadata = {
  title: 'Audio & Open-Source Attributions — Music Intelligence Studio',
  description:
    'Third-party audio sample provenance, Creative Commons attribution, and license notices for Music Intelligence Studio.',
};

export default function CreditsPage() {
  return (
    <section className="space-y-8">
      <div className="space-y-2">
        <p className="text-xs font-medium uppercase tracking-wider text-indigo-400">
          Legal &amp; Provenance
        </p>
        <h1 className="text-2xl font-semibold tracking-tight text-white">
          Audio Sample &amp; License Attributions
        </h1>
        <p className="text-sm text-zinc-400">
          Music Intelligence Studio honors all open-source software and Creative Commons audio
          licensing obligations. Below are the verified attribution notices for acoustic piano
          sample assets used in playback.
        </p>
      </div>

      <article className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-3">
          <h2 className="text-lg font-medium text-white">Salamander Grand Piano V3</h2>
          <span className="rounded-full border border-emerald-700/60 bg-emerald-950/60 px-2.5 py-0.5 text-xs font-medium text-emerald-300">
            CC-BY-3.0 Unported
          </span>
        </div>

        <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-zinc-500">Original Author</dt>
            <dd className="text-zinc-200 font-medium">Alexander Holm</dd>
          </div>
          <div>
            <dt className="text-zinc-500">Instrument Recorded</dt>
            <dd className="text-zinc-200">Yamaha C5 Grand Piano (48 kHz / 24-bit stereo)</dd>
          </div>
          <div>
            <dt className="text-zinc-500">Original Archive Source</dt>
            <dd>
              <a
                href="https://archive.org/details/SalamanderGrandPianoV3"
                target="_blank"
                rel="noopener noreferrer"
                className="text-indigo-400 hover:text-indigo-300 underline underline-offset-2 break-all"
              >
                https://archive.org/details/SalamanderGrandPianoV3
              </a>
            </dd>
          </div>
          <div>
            <dt className="text-zinc-500">FLAC / SFZ Upstream Distribution</dt>
            <dd>
              <a
                href="https://github.com/sfzinstruments/SalamanderGrandPiano"
                target="_blank"
                rel="noopener noreferrer"
                className="text-indigo-400 hover:text-indigo-300 underline underline-offset-2 break-all"
              >
                sfzinstruments/SalamanderGrandPiano (FLAC remapping by kinwie)
              </a>
            </dd>
          </div>
          <div className="sm:col-span-2">
            <dt className="text-zinc-500">License Deed &amp; Legal Code</dt>
            <dd>
              <a
                href="https://creativecommons.org/licenses/by/3.0/"
                target="_blank"
                rel="noopener noreferrer"
                className="text-indigo-400 hover:text-indigo-300 underline underline-offset-2"
              >
                Creative Commons Attribution 3.0 Unported (CC-BY-3.0)
              </a>
            </dd>
          </div>
        </dl>

        <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 p-4 text-xs leading-relaxed text-zinc-300 space-y-2">
          <p className="font-medium text-zinc-100">Modifications Notice (CC-BY-3.0 Section 3(b))</p>
          <p>
            Music Intelligence Studio created an adapted web-delivery pack from the lossless 48 kHz
            24-bit FLAC source by selecting 3 curated velocity layers (v4, v10, v15) across all 30
            minor-third root notes (A0 through C8) and transcoding them to 48 kHz stereo Opus/OGG
            (96 kbps VBR) and M4A/AAC (128 kbps) without destructive per-file dynamic loudness
            normalization, accompanied by SHA-256 integrity manifests.
          </p>
          <p className="text-zinc-400">
            No Endorsement (CC-BY-3.0 Section 4(b)): Attribution is provided strictly as required by
            the CC-BY-3.0 license and does not imply any affiliation with, sponsorship, or endorsement
            of Music Intelligence Studio by Alexander Holm or the sfzinstruments contributors.
          </p>
        </div>
      </article>

      <div className="text-sm">
        <Link href="/" className="text-indigo-400 hover:text-indigo-300 underline underline-offset-2">
          &larr; Return to Music Intelligence Studio
        </Link>
      </div>
    </section>
  );
}
