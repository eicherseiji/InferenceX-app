import type { DbClient } from '../connection.js';
import type { WorkerPower } from '../etl/benchmark-mapper.js';

/**
 * One entry in `BenchmarkRow.workers` — mirrors the runner's aggregate_power.py
 * per-worker payload. Structurally identical to the ingest-side {@link WorkerPower},
 * so it is aliased to that single definition rather than redeclared, keeping the
 * shape from drifting within this package. The read side keeps the
 * `BenchmarkWorkerRow` name it's referenced by (json-provider, BenchmarkRow.workers).
 */
export type BenchmarkWorkerRow = WorkerPower;

export interface BenchmarkRow {
  /**
   * Stable per-point id from benchmark_results. Used by the frontend to look
   * up associated detail blobs (e.g. trace_replay histograms).
   * Number is fine in TS but it's a Postgres bigint — Date arithmetic on huge
   * runs is hypothetically lossy, in practice well below Number.MAX_SAFE_INTEGER.
   */
  id: number;
  hardware: string;
  framework: string;
  model: string;
  precision: string;
  spec_method: string;
  disagg: boolean;
  is_multinode: boolean;
  prefill_tp: number;
  prefill_ep: number;
  prefill_dp_attention: boolean;
  prefill_num_workers: number;
  decode_tp: number;
  decode_ep: number;
  decode_dp_attention: boolean;
  decode_num_workers: number;
  num_prefill_gpu: number;
  num_decode_gpu: number;
  benchmark_type: string;
  // Null for agentic_traces; numeric for single_turn fixed-seq runs.
  isl: number | null;
  osl: number | null;
  conc: number;
  /** KV-cache offload mode: 'on' | 'off'. Defaults to 'off' for fixed-seq. */
  offload_mode: string;
  image: string | null;
  metrics: Record<string, number>;
  /**
   * Per-worker measured-power breakdown emitted on multinode / disagg runs.
   * Stored in the dedicated `workers` JSONB column on `benchmark_results`
   * (added in migration 006). Null for single-node runs and any run predating
   * aggregate_power.py's multinode patch — surfaced as undefined here.
   */
  workers?: BenchmarkWorkerRow[];
  date: string;
  run_url: string | null;
}

/**
 * Fetch the latest benchmark results for one or more model DB keys across ALL sequences,
 * up to a given date. Multiple keys support point-release grouping — e.g. passing
 * `['glm5', 'glm5.1']` unions both buckets under the one display. Returns the most recent
 * result per (config, concurrency, isl, osl) — so every GPU/framework + sequence combo
 * that has been benchmarked appears, with the newest data winning.
 *
 * The frontend filters by sequence client-side. This eliminates API round-trips when
 * switching sequences — the data is already cached by React Query.
 */
export async function getLatestBenchmarks(
  sql: DbClient,
  modelKey: string | string[],
  date?: string,
  exact?: boolean,
  /**
   * If set, filter to a specific GitHub Actions workflow run.
   * Bypasses the "latest per config" logic — when two runs landed on the same
   * date and the user picked one in the run selector, this scopes the chart
   * data to that run only. Value matches the URL param `g_runid` (a
   * stringified github_run_id, not the DB id).
   */
  runId?: string,
): Promise<BenchmarkRow[]> {
  const modelKeys = Array.isArray(modelKey) ? modelKey : [modelKey];
  if (runId) {
    const rows = await sql`
      SELECT
        br.id,
        c.hardware,
        c.framework,
        c.model,
        c.precision,
        c.spec_method,
        c.disagg,
        c.is_multinode,
        c.prefill_tp,
        c.prefill_ep,
        c.prefill_dp_attention,
        c.prefill_num_workers,
        c.decode_tp,
        c.decode_ep,
        c.decode_dp_attention,
        c.decode_num_workers,
        c.num_prefill_gpu,
        c.num_decode_gpu,
        br.benchmark_type,
        br.offload_mode,
        br.isl,
        br.osl,
        br.conc,
        br.image,
        br.metrics,
        br.date::text,
        CASE WHEN wr.html_url IS NOT NULL THEN wr.html_url || '/attempts/' || wr.run_attempt ELSE NULL END AS run_url
      FROM benchmark_results br
      JOIN configs c ON c.id = br.config_id
      JOIN latest_workflow_runs wr ON wr.id = br.workflow_run_id
      WHERE c.model = ANY(${modelKeys})
        AND br.error IS NULL
        AND wr.github_run_id = ${runId}::bigint
      ORDER BY br.config_id, br.conc, br.isl, br.osl
    `;
    return rows as unknown as BenchmarkRow[];
  }
  if (date) {
    // Date-filtered: use base table with DISTINCT ON (the view only has the absolute latest)
    // exact=true: only return data from this exact date (for GPU comparison)
    // exact=false (default): return latest data as of this date (for main chart)
    const dateFilter = exact ? sql`br.date = ${date}::date` : sql`br.date <= ${date}::date`;
    const rows = await sql`
      SELECT DISTINCT ON (br.config_id, br.conc, br.isl, br.osl)
        br.id,
        c.hardware,
        c.framework,
        c.model,
        c.precision,
        c.spec_method,
        c.disagg,
        c.is_multinode,
        c.prefill_tp,
        c.prefill_ep,
        c.prefill_dp_attention,
        c.prefill_num_workers,
        c.decode_tp,
        c.decode_ep,
        c.decode_dp_attention,
        c.decode_num_workers,
        c.num_prefill_gpu,
        c.num_decode_gpu,
        br.benchmark_type,
        br.offload_mode,
        br.isl,
        br.osl,
        br.conc,
        br.image,
        br.metrics,
        br.workers,
        br.date::text,
        CASE WHEN wr.html_url IS NOT NULL THEN wr.html_url || '/attempts/' || wr.run_attempt ELSE NULL END AS run_url
      FROM benchmark_results br
      JOIN configs c ON c.id = br.config_id
      JOIN latest_workflow_runs wr ON wr.id = br.workflow_run_id
      WHERE c.model = ANY(${modelKeys})
        AND br.error IS NULL
        AND ${dateFilter}
      ORDER BY br.config_id, br.conc, br.isl, br.osl, br.date DESC
    `;
    return rows as unknown as BenchmarkRow[];
  }

  // No date filter: use materialized view for instant lookups
  const rows = await sql`
    SELECT
      lb.id,
      c.hardware,
      c.framework,
      c.model,
      c.precision,
      c.spec_method,
      c.disagg,
      c.is_multinode,
      c.prefill_tp,
      c.prefill_ep,
      c.prefill_dp_attention,
      c.prefill_num_workers,
      c.decode_tp,
      c.decode_ep,
      c.decode_dp_attention,
      c.decode_num_workers,
      c.num_prefill_gpu,
      c.num_decode_gpu,
      lb.benchmark_type,
      lb.offload_mode,
      lb.isl,
      lb.osl,
      lb.conc,
      lb.image,
      lb.metrics,
      lb.workers,
      lb.date::text,
      CASE WHEN wr.html_url IS NOT NULL THEN wr.html_url || '/attempts/' || wr.run_attempt ELSE NULL END AS run_url
    FROM latest_benchmarks lb
    JOIN configs c ON c.id = lb.config_id
    JOIN latest_workflow_runs wr ON wr.id = lb.workflow_run_id
    WHERE c.model = ANY(${modelKeys})
    ORDER BY lb.config_id, lb.conc, lb.isl, lb.osl, lb.date DESC
  `;
  return rows as unknown as BenchmarkRow[];
}

/**
 * Fetch ALL benchmark results for a model + sequence across ALL dates.
 * No DISTINCT ON — returns every successful result, one per (config, conc, date).
 * Used by Historical Trends and Performance Over Time features.
 */
export async function getAllBenchmarksForHistory(
  sql: DbClient,
  modelKey: string | string[],
  isl: number,
  osl: number,
): Promise<BenchmarkRow[]> {
  const modelKeys = Array.isArray(modelKey) ? modelKey : [modelKey];
  const rows = await sql`
    SELECT
      c.hardware,
      c.framework,
      c.model,
      c.precision,
      c.spec_method,
      c.disagg,
      c.is_multinode,
      c.prefill_tp,
      c.prefill_ep,
      c.prefill_dp_attention,
      c.prefill_num_workers,
      c.decode_tp,
      c.decode_ep,
      c.decode_dp_attention,
      c.decode_num_workers,
      c.num_prefill_gpu,
      c.num_decode_gpu,
      br.benchmark_type,
      br.isl,
      br.osl,
      br.conc,
      br.metrics - '{std_ttft,std_tpot,std_e2el,std_intvty,std_itl,mean_ttft,mean_tpot,mean_e2el,mean_intvty,mean_itl}'::text[] as metrics,
      br.workers,
      br.date::text,
      CASE WHEN wr.html_url IS NOT NULL THEN wr.html_url || '/attempts/' || wr.run_attempt ELSE NULL END AS run_url
    FROM configs c
    JOIN benchmark_results br ON br.config_id = c.id
      AND br.isl = ${isl}
      AND br.osl = ${osl}
      AND br.error IS NULL
    JOIN latest_workflow_runs wr ON wr.id = br.workflow_run_id
    WHERE c.model = ANY(${modelKeys})
    ORDER BY br.date, c.id, br.conc
  `;
  return rows as unknown as BenchmarkRow[];
}
