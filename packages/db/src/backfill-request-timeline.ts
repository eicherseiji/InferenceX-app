/**
 * Backfill `agentic_trace_replay.request_timeline` for rows that are
 * missing it or were computed by an older `REQUEST_TIMELINE_VERSION`.
 *
 * The ingest path now computes the timeline inline, but existing rows
 * (and rows whose computation logic has since changed) still need this
 * pass. Run after applying migration 010 and any time the version bumps.
 *
 * Usage:
 *   pnpm --filter @semianalysisai/inferencex-db db:backfill-request-timeline
 *     [--limit N]   only process the first N candidate rows
 *     [--force]     recompute every row, even if version already matches
 *     [--yes]       skip the confirmation prompt
 */

import { confirm, hasNoSslFlag, hasYesFlag } from './cli-utils.js';
import {
  REQUEST_TIMELINE_VERSION,
  computeRequestTimeline,
} from './etl/compute-request-timeline.js';
import { createAdminSql } from './etl/db-utils.js';

interface CliFlags {
  limit: number | null;
  force: boolean;
}

function parseFlags(): CliFlags {
  let limit: number | null = null;
  let force = false;
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i]!;
    if (arg === '--force') force = true;
    else if (arg === '--limit') {
      const next = process.argv[++i];
      if (!next || Number.isNaN(Number(next))) {
        console.error('--limit requires a numeric argument');
        process.exit(1);
      }
      limit = Number(next);
    }
  }
  return { limit, force };
}

const flags = parseFlags();

const sql = createAdminSql({
  noSsl: hasNoSslFlag(),
  max: 1,
  onnotice: () => {},
});

async function main(): Promise<void> {
  console.log('=== backfill-request-timeline ===');
  console.log(`  REQUEST_TIMELINE_VERSION = ${REQUEST_TIMELINE_VERSION}`);
  console.log(`  force = ${flags.force}`);
  console.log(`  limit = ${flags.limit ?? 'none'}`);

  // Only rows with a profile_export blob can produce a timeline. Rows
  // without the blob keep `request_timeline` null and the API serves them
  // as "no timeline data".
  const candidates = flags.force
    ? await sql<{ id: number }[]>`
        select id
        from agentic_trace_replay
        where profile_export_jsonl_gz is not null
        order by id
        ${flags.limit ? sql`limit ${flags.limit}` : sql``}
      `
    : await sql<{ id: number }[]>`
        select id
        from agentic_trace_replay
        where profile_export_jsonl_gz is not null
          and (
            request_timeline is null
            or coalesce((request_timeline->>'version')::int, -1) <> ${REQUEST_TIMELINE_VERSION}
          )
        order by id
        ${flags.limit ? sql`limit ${flags.limit}` : sql``}
      `;

  if (candidates.length === 0) {
    console.log('\n  Nothing to do — all rows up to date.');
    return;
  }

  console.log(`\n  ${candidates.length} candidate row(s).`);
  if (!hasYesFlag()) {
    const ok = await confirm('\nProceed? (y/N) ');
    if (!ok) {
      console.log('Aborted.');
      return;
    }
  }

  let ok = 0;
  let failed = 0;
  const t0 = Date.now();
  for (const { id } of candidates) {
    const start = Date.now();
    try {
      const [row] = await sql<{ profile_export_jsonl_gz: Buffer | null }[]>`
        select profile_export_jsonl_gz
        from agentic_trace_replay
        where id = ${id}
      `;
      if (!row) {
        console.warn(`  id=${id}: row vanished, skipping`);
        continue;
      }
      const timeline = computeRequestTimeline(row.profile_export_jsonl_gz);
      await sql`
        update agentic_trace_replay
        set request_timeline = ${
          timeline === null
            ? null
            : sql.json(structuredClone(timeline) as unknown as Parameters<typeof sql.json>[0])
        }
        where id = ${id}
      `;
      ok++;
      const elapsed = Math.round((Date.now() - start) / 1000);
      const elapsedTotal = Math.round((Date.now() - t0) / 1000);
      console.log(
        `  ✓ id=${id} (${elapsed}s, ${ok}/${candidates.length} done, ${elapsedTotal}s total)`,
      );
    } catch (error) {
      failed++;
      console.error(`  ✗ id=${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const totalSec = Math.round((Date.now() - t0) / 1000);
  console.log(`\n=== backfill complete: ${ok} ok, ${failed} failed in ${totalSec}s ===`);
  if (failed > 0) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error('backfill-request-timeline failed:', error);
    process.exitCode = 1;
  })
  .finally(() => sql.end());
