/**
 * Per-request timeline for the agentic detail page's Gantt view.
 *
 * Backed by `agentic_trace_replay.request_timeline` (pre-computed at
 * ingest time, see `etl/compute-request-timeline.ts`). The fast path is
 * a single SQL row read; the slow path re-computes from
 * `profile_export_jsonl_gz` and is only taken when the column is missing
 * or the stored `REQUEST_TIMELINE_VERSION` is stale.
 */

import {
  REQUEST_TIMELINE_VERSION,
  computeRequestTimeline,
  type RequestTimeline,
} from '../etl/compute-request-timeline';

import type { DbClient } from '../connection.js';

export type { RequestTimeline, RequestRecord } from '../etl/compute-request-timeline';

interface RawRow {
  blob: Buffer | null;
  request_timeline: RequestTimeline | null;
}

export async function getRequestTimeline(
  sql: DbClient,
  benchmarkResultId: number,
): Promise<RequestTimeline | null> {
  const rows = (await sql`
    select
      atr.profile_export_jsonl_gz as blob,
      atr.request_timeline
    from benchmark_results br
    join agentic_trace_replay atr on atr.id = br.trace_replay_id
    where br.id = ${benchmarkResultId}
  `) as unknown as RawRow[];
  const row = rows[0];
  if (!row) return null;

  // Fast path: pre-computed timeline at the current version.
  if (row.request_timeline && Number(row.request_timeline.version) === REQUEST_TIMELINE_VERSION) {
    return row.request_timeline;
  }

  // Slow path: recompute from the blob (rare — only stale/missing rows).
  return computeRequestTimeline(row.blob);
}
