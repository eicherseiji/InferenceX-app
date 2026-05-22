import { type NextRequest, NextResponse } from 'next/server';

import { getDb } from '@semianalysisai/inferencex-db/connection';
import {
  getRequestTimeline,
  type RequestTimeline,
} from '@semianalysisai/inferencex-db/queries/request-timeline';

import { cachedJson, cachedQuery } from '@/lib/api-cache';

export const dynamic = 'force-dynamic';

const getCachedRequestTimeline = cachedQuery(
  (id: number): Promise<RequestTimeline | null> => getRequestTimeline(getDb(), id),
  'request-timeline',
  { blobOnly: true },
);

/**
 * GET /api/v1/request-timeline?id=N
 *
 * Returns the per-request Gantt timeline for one agentic benchmark point.
 * Each request entry has ns-from-start offsets for credit/start/ack/end,
 * plus TTFT, ISL, OSL, conversation id, turn index, worker id. 404 if the
 * point has no stored profile_export.jsonl blob.
 */
export async function GET(request: NextRequest) {
  const id = Number(request.nextUrl.searchParams.get('id'));
  if (!id || !Number.isFinite(id)) {
    return NextResponse.json({ error: 'id is required (benchmark_result_id)' }, { status: 400 });
  }
  try {
    const data = await getCachedRequestTimeline(id);
    if (!data) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    return cachedJson(data);
  } catch (error) {
    console.error('Error fetching request timeline:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
