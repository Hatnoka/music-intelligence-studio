'use client';

import { useParams } from 'next/navigation';
import { DemoScoreEditor } from '../../../features/demo/DemoScoreEditor';

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export default function DemoScorePage() {
  const params = useParams<{ scoreId: string }>();
  const rawId = typeof params.scoreId === 'string' ? params.scoreId : '';
  const scoreId = safeDecode(rawId);

  return <DemoScoreEditor scoreId={scoreId} />;
}
