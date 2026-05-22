-- Pre-computed per-request timeline for the agentic detail page.
--
-- Sibling to `aggregate_stats` (008) and `chart_series` (009). This one
-- holds a thin per-request array extracted from `profile_export_jsonl_gz`
-- so the detail page can render a Gantt-style swimlane of every request
-- (one bar per conversation turn) without re-parsing the JSONL on every
-- page load.
--
-- Shape includes an inner `version` field so the backfill script can
-- recompute rows whose stored timeline was produced by an older
-- algorithm. Null when the timeline hasn't been computed yet; the API
-- falls back to parsing the blob in that case.

alter table agentic_trace_replay
  add column request_timeline jsonb;
