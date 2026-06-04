import { type NextRequest, NextResponse } from 'next/server';

import { getDb } from '@semianalysisai/inferencex-db/connection';
import {
  getTraceAvailability,
  type TraceAvailabilityMap,
} from '@semianalysisai/inferencex-db/queries/trace-availability';

import { cachedJson, cachedQuery } from '@/lib/api-cache';

export const dynamic = 'force-dynamic';

const getCachedTraceAvailability = cachedQuery(
  (ids: number[]): Promise<TraceAvailabilityMap> => getTraceAvailability(getDb(), ids),
  'trace-availability',
);

const MAX_IDS_PER_REQUEST = 500;

/**
 * GET /api/v1/trace-availability?ids=1,2,3
 *
 * Returns `{[id]: true}` for ids that have a stored trace_replay blob.
 * Lightweight presence check used by the scatter tooltip to decide whether
 * to render the "View charts" button — see queries/trace-availability.ts.
 */
export async function GET(request: NextRequest) {
  const raw = request.nextUrl.searchParams.get('ids');
  if (!raw) {
    return NextResponse.json({ error: 'ids query param is required' }, { status: 400 });
  }

  const ids = [
    ...new Set(
      raw
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && n > 0),
    ),
  ];
  if (ids.length === 0) {
    return NextResponse.json({ error: 'no valid ids provided' }, { status: 400 });
  }
  if (ids.length > MAX_IDS_PER_REQUEST) {
    return NextResponse.json(
      { error: `too many ids (max ${MAX_IDS_PER_REQUEST})` },
      { status: 400 },
    );
  }

  try {
    const sorted = [...ids].toSorted((a, b) => a - b);
    const availability = await getCachedTraceAvailability(sorted);
    return cachedJson(availability);
  } catch (error) {
    console.error('Error fetching trace availability:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
