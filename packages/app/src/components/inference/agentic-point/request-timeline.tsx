'use client';

import { useCallback, useMemo, useRef, useState } from 'react';

import { type RequestRecord, type RequestTimeline } from '@/hooks/api/use-request-timeline';
import { SegmentedToggle, type SegmentedToggleOption } from '@/components/ui/segmented-toggle';

/**
 * Gantt-style request timeline for one agentic benchmark point.
 *
 * Rows are conversations (or workers — toggle in the header). Bars are
 * individual HTTP requests, drawn from request_start to request_end with a
 * thin lead-in segment from credit_issued (load gen queue). Scroll-wheel
 * zooms, drag pans, hover shows per-request stats.
 *
 * The reference for this layout is the agent-timeline in semianalysis-claude-code-proxy.
 */

type RowMode = 'conversation' | 'worker';

const ROW_MODE_OPTIONS: SegmentedToggleOption<RowMode>[] = [
  { value: 'conversation', label: 'By conversation', testId: 'timeline-mode-conversation' },
  { value: 'worker', label: 'By worker', testId: 'timeline-mode-worker' },
];

type PhaseFilter = 'all' | 'profiling';

const PHASE_OPTIONS: SegmentedToggleOption<PhaseFilter>[] = [
  { value: 'profiling', label: 'Profiling', testId: 'timeline-phase-profiling' },
  { value: 'all', label: 'All (incl. warmup)', testId: 'timeline-phase-all' },
];

/** A stable color palette indexed by row-key hash. */
const ROW_COLORS = [
  '#3b82f6',
  '#ef4444',
  '#10b981',
  '#f59e0b',
  '#a855f7',
  '#06b6d4',
  '#f97316',
  '#84cc16',
  '#ec4899',
  '#14b8a6',
  '#8b5cf6',
  '#eab308',
];

/** Phase color overlay drawn as a thin strip at the bottom of each bar. */
const PHASE_COLORS: Record<string, string> = {
  profiling: '#22c55e',
  warmup: '#94a3b8',
  unknown: '#64748b',
};

/**
 * Row kinds:
 *   parent           — top-level conversation (depth 0)
 *   worker           — worker swimlane (depth 0, worker mode)
 *   subagent         — a subagent invocation (depth 1). Either a single
 *                      stream (renders its own bars), or a multi-stream
 *                      container whose bars are the union of its streams
 *                      when collapsed.
 *   stream           — one :sN stream of a multi-stream subagent (depth 2).
 *                      Hidden by default; toggled in via the parent's chevron.
 */
type RowKind = 'parent' | 'worker' | 'subagent' | 'stream';

interface Row {
  key: string;
  label: string;
  color: string;
  requests: RequestRecord[];
  depth: number;
  kind: RowKind;
  /** Number of streams under this subagent (>=1). Only set for subagent rows. */
  streamCount?: number;
  /** For stream rows: the parent subagent's row key (drives expand/collapse). */
  parentRowKey?: string;
}

/**
 * Conversation ids for subagent calls look like
 *   <parent_cid>::sa:<agent_id>[:s<stream_idx>]
 * The optional `:s<N>` suffix is set when the harness fans a single
 * subagent into multiple parallel "streams" (interval-graph
 * decomposition in weka_trace._pack_into_streams). We split it off so
 * we can group all streams of one subagent under a single header row.
 */
function splitCid(cid: string): {
  parent: string;
  subagentBase: string | null;
  stream: number | null;
} {
  const sep = cid.indexOf('::sa:');
  if (sep === -1) return { parent: cid, subagentBase: null, stream: null };
  const parent = cid.slice(0, sep);
  const raw = cid.slice(sep + 5);
  const m = /^(?<base>.*):s(?<stream>\d+)$/.exec(raw);
  if (m) return { parent, subagentBase: m[1]!, stream: Number(m[2]) };
  return { parent, subagentBase: raw, stream: null };
}

/**
 * Group requests into rows. In conversation mode, output order is:
 *   parent_conv
 *     subagent_001                  (collapsed by default, container)
 *       :s0                         (hidden unless expanded)
 *       :s1
 *     subagent_002
 *     ...
 *
 * `expandedSubagents` controls which subagent containers reveal their
 * stream children. Bars on a collapsed subagent are the UNION of all its
 * streams' requests — overlapping bars visually communicate the
 * stream-level parallelism without expanding.
 */
function buildRows(
  requests: RequestRecord[],
  mode: RowMode,
  expandedSubagents: ReadonlySet<string>,
): Row[] {
  if (mode !== 'conversation') {
    // Worker mode: flat rows, sorted by first activity.
    const groups = new Map<string, RequestRecord[]>();
    for (const r of requests) {
      let list = groups.get(r.wid);
      if (!list) {
        list = [];
        groups.set(r.wid, list);
      }
      list.push(r);
    }
    const rows: Row[] = [];
    let i = 0;
    for (const [key, list] of groups) {
      list.sort((a, b) => a.start - b.start);
      rows.push({
        key,
        label: shortenWid(key),
        color: ROW_COLORS[i % ROW_COLORS.length]!,
        requests: list,
        depth: 0,
        kind: 'worker',
      });
      i++;
    }
    rows.sort((a, b) => a.requests[0]!.start - b.requests[0]!.start);
    return rows;
  }

  // Conversation mode — tree: parent → subagent → stream.
  interface Tree {
    parentCid: string;
    parentReqs: RequestRecord[];
    // subagentBase → (streamIndex|null → requests)
    subagents: Map<string, Map<number | null, RequestRecord[]>>;
    firstStart: number;
  }
  const trees = new Map<string, Tree>();
  for (const r of requests) {
    const { parent, subagentBase, stream } = splitCid(r.cid);
    let tree = trees.get(parent);
    if (!tree) {
      tree = {
        parentCid: parent,
        parentReqs: [],
        subagents: new Map(),
        firstStart: Number.POSITIVE_INFINITY,
      };
      trees.set(parent, tree);
    }
    if (subagentBase === null) {
      tree.parentReqs.push(r);
    } else {
      let saMap = tree.subagents.get(subagentBase);
      if (!saMap) {
        saMap = new Map();
        tree.subagents.set(subagentBase, saMap);
      }
      const list = saMap.get(stream);
      if (list) list.push(r);
      else saMap.set(stream, [r]);
    }
    if (r.start < tree.firstStart) tree.firstStart = r.start;
  }

  const sortedTrees = [...trees.values()].toSorted((a, b) => a.firstStart - b.firstStart);
  const rows: Row[] = [];
  let colorIdx = 0;
  for (const tree of sortedTrees) {
    const color = ROW_COLORS[colorIdx % ROW_COLORS.length]!;
    colorIdx++;
    // Parent row (use a placeholder key if the parent itself wasn't replayed).
    tree.parentReqs.sort((a, b) => a.start - b.start);
    rows.push({
      key: tree.parentReqs.length > 0 ? tree.parentCid : `__parent_${tree.parentCid}`,
      label: tree.parentCid,
      color,
      requests: tree.parentReqs,
      depth: 0,
      kind: 'parent',
    });

    // One subagent row per base (which may contain N streams).
    const subagentEntries = [...tree.subagents.entries()].toSorted((a, b) => {
      const aStart = Math.min(
        ...[...a[1].values()].map((reqs) => reqs[0]?.start ?? Number.POSITIVE_INFINITY),
      );
      const bStart = Math.min(
        ...[...b[1].values()].map((reqs) => reqs[0]?.start ?? Number.POSITIVE_INFINITY),
      );
      return aStart - bStart;
    });
    for (const [saBase, streams] of subagentEntries) {
      const subagentKey = `${tree.parentCid}::sa:${saBase}`;
      // Union of all stream requests for collapsed-view bars.
      const allReqs: RequestRecord[] = [];
      for (const reqs of streams.values()) allReqs.push(...reqs);
      allReqs.sort((a, b) => a.start - b.start);
      const streamCount = streams.size;
      rows.push({
        key: subagentKey,
        label: `↳ ${formatSubagentLabel(saBase)}`,
        color,
        requests: allReqs,
        depth: 1,
        kind: 'subagent',
        streamCount,
      });

      // Stream children only when expanded AND there's more than one
      // stream (a single-stream subagent has nothing extra to show).
      if (streamCount > 1 && expandedSubagents.has(subagentKey)) {
        const streamEntries = [...streams.entries()].toSorted((a, b) => {
          // Sort by stream index (null first as the "default" stream)
          const ai = a[0] ?? -1;
          const bi = b[0] ?? -1;
          return ai - bi;
        });
        for (const [streamIdx, reqs] of streamEntries) {
          reqs.sort((a, b) => a.start - b.start);
          rows.push({
            key: `${subagentKey}:s${streamIdx ?? '∅'}`,
            label: `stream ${streamIdx ?? '∅'}`,
            color,
            requests: reqs,
            depth: 2,
            kind: 'stream',
            parentRowKey: subagentKey,
          });
        }
      }
    }
  }
  return rows;
}

/** `subagent_001_bf1c5c16` → `subagent 001 · bf1c` (compact, readable). */
function formatSubagentLabel(raw: string): string {
  const m = /^subagent_(?<index>\d+)_(?<hash>[0-9a-f]+)$/iu.exec(raw);
  if (!m) return raw;
  return `subagent ${m[1]} · ${m[2]!.slice(0, 4)}`;
}

function shortenWid(wid: string): string {
  // worker_4ae87bea → w_4ae8
  return wid.replace(/^worker_/, 'w_').slice(0, 12);
}

/** Format ns offset → "+12.3s" / "+1.2m". */
function formatTickLabel(ns: number): string {
  const ms = ns / 1e6;
  if (ms < 1000) return `+${ms.toFixed(0)}ms`;
  if (ms < 60_000) return `+${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  return `+${(ms / 60_000).toFixed(1)}m`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms.toFixed(0)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`;
  return `${(ms / 60_000).toFixed(2)}m`;
}

/** Number of values in a sorted ascending array that are <= target. */
function countLeq(sorted: number[], target: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
/** Number of values in a sorted ascending array that are < target. */
function countLt(sorted: number[], target: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

interface TooltipData {
  x: number;
  y: number;
  row: Row;
  req: RequestRecord;
}

function Tooltip({ data }: { data: TooltipData }) {
  const { row, req } = data;
  const totalMs = (req.end - req.start) / 1e6;
  const queueMs = (req.start - req.credit) / 1e6;
  return (
    <div
      className="fixed z-50 pointer-events-none rounded-md border border-border bg-card p-2.5 shadow-lg text-[11px]"
      style={{ left: data.x + 12, top: data.y - 10, maxWidth: 280 }}
    >
      <div className="flex items-center gap-2 font-medium text-foreground">
        <span className="inline-block w-2 h-2 rounded-sm" style={{ backgroundColor: row.color }} />
        <span className="truncate">{row.label}</span>
        <span className="text-muted-foreground">· turn {req.ti}</span>
        {req.cancelled && <span className="text-destructive">· cancelled</span>}
      </div>
      <div className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-0.5 text-muted-foreground">
        <span>Total</span>
        <span className="text-foreground text-right tabular-nums">{formatDuration(totalMs)}</span>
        <span>Queue wait</span>
        <span className="text-foreground text-right tabular-nums">
          {queueMs > 0.5 ? formatDuration(queueMs) : '—'}
        </span>
        {req.ttftMs !== null && (
          <>
            <span>TTFT</span>
            <span className="text-foreground text-right tabular-nums">
              {formatDuration(req.ttftMs)}
            </span>
          </>
        )}
        {req.isl !== null && (
          <>
            <span>ISL</span>
            <span className="text-foreground text-right tabular-nums">
              {req.isl.toLocaleString()}
            </span>
          </>
        )}
        {req.osl !== null && (
          <>
            <span>OSL</span>
            <span className="text-foreground text-right tabular-nums">
              {req.osl.toLocaleString()}
            </span>
          </>
        )}
        <span>Phase</span>
        <span className="text-foreground text-right">{req.phase}</span>
        {req.ad > 0 && (
          <>
            <span>Agent depth</span>
            <span className="text-foreground text-right tabular-nums">{req.ad}</span>
          </>
        )}
        <span>Worker</span>
        <span className="text-foreground text-right truncate">{shortenWid(req.wid)}</span>
      </div>
      <div className="mt-1.5 pt-1 border-t border-border/40 text-[10px] text-muted-foreground">
        Started at {formatTickLabel(req.start)}
      </div>
    </div>
  );
}

export function RequestTimelineView({ data }: { data: RequestTimeline }) {
  const [rowMode, setRowMode] = useState<RowMode>('conversation');
  const [phaseFilter, setPhaseFilter] = useState<PhaseFilter>('profiling');
  const [tooltip, setTooltip] = useState<TooltipData | null>(null);
  // Which multi-stream subagents currently have their per-stream rows
  // expanded. Key is the subagent row's `key` (parent_cid::sa:agent_id).
  const [expandedSubagents, setExpandedSubagents] = useState<ReadonlySet<string>>(() => new Set());
  const toggleSubagent = useCallback((key: string) => {
    setExpandedSubagents((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const dragRef = useRef<{ startX: number; vs: number; ve: number } | null>(null);

  // Apply phase filter, then group into rows.
  const filtered = useMemo(
    () =>
      phaseFilter === 'all' ? data.requests : data.requests.filter((r) => r.phase === 'profiling'),
    [data.requests, phaseFilter],
  );
  const rows = useMemo(
    () => buildRows(filtered, rowMode, expandedSubagents),
    [filtered, rowMode, expandedSubagents],
  );

  // Pre-sort the timestamp columns so the cursor-time stats popover can
  // count "running / waiting at time t" in O(log n). With a few hundred
  // requests this is overkill — but it stays smooth on huge runs too.
  const sortedTimes = useMemo(() => {
    const credits = filtered.map((r) => r.credit).toSorted((a, b) => a - b);
    const starts = filtered.map((r) => r.start).toSorted((a, b) => a - b);
    const ends = filtered.map((r) => r.end).toSorted((a, b) => a - b);
    return { credits, starts, ends };
  }, [filtered]);

  // Cursor state (vertical line + stats popover). null when the mouse
  // isn't over the chart. xPx is svg-local; tNs is the ns offset from
  // dataStart that the cursor is pointing at.
  const [cursor, setCursor] = useState<{
    xPx: number;
    tNs: number;
    clientX: number;
    clientY: number;
  } | null>(null);

  // Timeline extent (clamped to actual data — if we filtered out warmup
  // the visible window should shrink to just the profiling phase).
  const dataStart = filtered.length === 0 ? 0 : Math.min(...filtered.map((r) => r.credit));
  const dataEnd = filtered.length === 0 ? 1 : Math.max(...filtered.map((r) => r.end));
  const totalNs = Math.max(dataEnd - dataStart, 1);

  // Visible window state (ns offsets, relative to dataStart).
  const [viewStart, setViewStart] = useState(0);
  const [viewEnd, setViewEnd] = useState<number | null>(null);
  const vStart = viewStart;
  const vEnd = viewEnd ?? totalNs;
  const visibleDur = Math.max(vEnd - vStart, 1);
  const isZoomed = viewEnd !== null;

  // Layout
  // Wide enough for a full 36-char conversation id at 10px font, plus the
  // indent + color stripe + count badge. Subagent rows inherit the same
  // width but truncate the longer "↳ subagent N · hash" tail with ellipsis.
  const LABEL_WIDTH = 360;
  const ROW_HEIGHT = 22;
  const ROW_GAP = 3;
  const HEADER_HEIGHT = 24;
  const PADDING_RIGHT = 12;
  const chartWidth = 920;
  const svgHeight = HEADER_HEIGHT + rows.length * (ROW_HEIGHT + ROW_GAP) + 6;
  const scale = (chartWidth - PADDING_RIGHT) / visibleDur;
  // Local coords: convert ns offset from dataStart to x px.
  const xOf = (ns: number) => (ns - dataStart - vStart) * scale;

  // Time-axis ticks (~8 across visible window, snapped to nice second multiples).
  const niceMs = [
    100, 250, 500, 1000, 2000, 5000, 10_000, 30_000, 60_000, 120_000, 300_000, 600_000, 1_800_000,
  ];
  const targetMs = visibleDur / 1e6 / 8;
  const tickMs = niceMs.find((n) => n >= targetMs) ?? targetMs;
  const tickNs = tickMs * 1e6;
  const ticks: number[] = [];
  const tickStart = Math.floor(vStart / tickNs) * tickNs;
  for (let t = tickStart; t <= vEnd + tickNs; t += tickNs) {
    if (t >= vStart && t <= vEnd) ticks.push(t);
  }

  const handleWheel = useCallback(
    (e: React.WheelEvent<SVGSVGElement>) => {
      e.preventDefault();
      const rect = e.currentTarget.getBoundingClientRect();
      const mouseX = e.clientX - rect.left;
      const mouseRatio = Math.max(0, Math.min(1, mouseX / (chartWidth - PADDING_RIGHT)));
      const curStart = vStart;
      const curEnd = vEnd;
      const curDur = curEnd - curStart;
      const factor = e.deltaY > 0 ? 1.2 : 1 / 1.2;
      const newDur = Math.min(Math.max(curDur * factor, totalNs * 0.001), totalNs);
      const pivot = curStart + mouseRatio * curDur;
      let newStart = pivot - mouseRatio * newDur;
      let newEnd = pivot + (1 - mouseRatio) * newDur;
      if (newStart < 0) {
        newEnd -= newStart;
        newStart = 0;
      }
      if (newEnd > totalNs) {
        newStart -= newEnd - totalNs;
        newEnd = totalNs;
        if (newStart < 0) newStart = 0;
      }
      if (newEnd - newStart >= totalNs * 0.99) {
        setViewStart(0);
        setViewEnd(null);
      } else {
        setViewStart(newStart);
        setViewEnd(newEnd);
      }
    },
    [vStart, vEnd, totalNs, chartWidth],
  );

  const handleMouseDown = useCallback(
    (e: React.MouseEvent<SVGSVGElement>) => {
      if (e.button !== 0) return;
      dragRef.current = { startX: e.clientX, vs: vStart, ve: vEnd };
    },
    [vStart, vEnd],
  );

  const handleMouseMove = useCallback(
    (e: React.MouseEvent<SVGSVGElement>) => {
      // Dragging takes precedence over cursor tracking — panning the view.
      if (dragRef.current) {
        const dx = e.clientX - dragRef.current.startX;
        const nsPerPx = visibleDur / (chartWidth - PADDING_RIGHT);
        const delta = -dx * nsPerPx;
        let ns = dragRef.current.vs + delta;
        let ne = dragRef.current.ve + delta;
        const dur = ne - ns;
        if (ns < 0) {
          ns = 0;
          ne = dur;
        }
        if (ne > totalNs) {
          ne = totalNs;
          ns = totalNs - dur;
          if (ns < 0) ns = 0;
        }
        setViewStart(ns);
        setViewEnd(ne);
        setTooltip(null);
        setCursor(null);
        return;
      }
      // Track the cursor position in svg-local px and the matching ns offset
      // so the crosshair + stats popover can render. Clamped to the chart
      // plot area (don't show a cursor on the axis labels gutter).
      const rect = e.currentTarget.getBoundingClientRect();
      const xPx = Math.max(0, Math.min(chartWidth - PADDING_RIGHT, e.clientX - rect.left));
      const nsPerPx = visibleDur / (chartWidth - PADDING_RIGHT);
      const tNs = vStart + xPx * nsPerPx;
      setCursor({ xPx, tNs, clientX: e.clientX, clientY: e.clientY });
    },
    [visibleDur, chartWidth, totalNs, vStart],
  );

  const handleMouseUp = useCallback(() => {
    dragRef.current = null;
  }, []);

  const handleMouseLeave = useCallback(() => {
    dragRef.current = null;
    setCursor(null);
  }, []);

  const resetZoom = useCallback(() => {
    setViewStart(0);
    setViewEnd(null);
  }, []);

  if (rows.length === 0) {
    return (
      <div className="rounded-lg border border-border/40 bg-card/40 p-4 text-sm text-muted-foreground">
        No requests in the current filter.
      </div>
    );
  }

  const totalRequests = filtered.length;

  return (
    <div className="space-y-3">
      {/* Controls */}
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedToggle
          value={rowMode}
          options={ROW_MODE_OPTIONS}
          onValueChange={setRowMode}
          ariaLabel="Row mode"
          testId="timeline-row-mode"
          buttonClassName="px-2.5 py-1 text-xs"
        />
        <SegmentedToggle
          value={phaseFilter}
          options={PHASE_OPTIONS}
          onValueChange={setPhaseFilter}
          ariaLabel="Phase filter"
          testId="timeline-phase-filter"
          buttonClassName="px-2.5 py-1 text-xs"
        />
        <span className="ml-auto text-xs text-muted-foreground">
          {totalRequests} request{totalRequests === 1 ? '' : 's'} · {rows.length}{' '}
          {rowMode === 'conversation' ? 'conversations' : 'workers'} · span{' '}
          {formatDuration((dataEnd - dataStart) / 1e6)}
          {isZoomed && (
            <>
              {' · '}
              <button type="button" onClick={resetZoom} className="text-foreground hover:underline">
                reset zoom
              </button>
            </>
          )}
        </span>
      </div>

      {/* Chart container */}
      <div className="rounded-md border border-border/60 bg-card overflow-hidden">
        <div className="flex">
          {/* Label column — sticky, doesn't scroll horizontally with the chart. */}
          <div
            className="flex-shrink-0 border-r border-border/60 bg-card/80"
            style={{ width: LABEL_WIDTH }}
          >
            <div
              className="border-b border-border/60 flex items-end px-2 pb-1"
              style={{ height: HEADER_HEIGHT }}
            >
              <span className="text-[9px] font-mono font-bold uppercase tracking-[0.15em] text-muted-foreground">
                {rowMode === 'conversation' ? 'Conversation' : 'Worker'}
              </span>
            </div>
            {rows.map((row) => {
              const isSubagentRow = row.kind === 'subagent';
              const isStreamRow = row.kind === 'stream';
              const isExpandable = isSubagentRow && (row.streamCount ?? 1) > 1;
              const isExpanded = isExpandable && expandedSubagents.has(row.key);
              return (
                <div
                  key={row.key}
                  className="flex items-center gap-1 overflow-hidden pr-2"
                  style={{
                    height: ROW_HEIGHT + ROW_GAP,
                    paddingLeft: 4 + row.depth * 10,
                  }}
                >
                  {isExpandable ? (
                    <button
                      type="button"
                      onClick={() => toggleSubagent(row.key)}
                      className="size-3.5 flex items-center justify-center text-muted-foreground hover:text-foreground shrink-0"
                      aria-label={isExpanded ? 'Collapse streams' : 'Expand streams'}
                      title={isExpanded ? 'Collapse streams' : 'Expand streams'}
                    >
                      <span className="text-[10px] leading-none">{isExpanded ? '▾' : '▸'}</span>
                    </button>
                  ) : (
                    <span className="size-3.5 shrink-0" />
                  )}
                  <span
                    className="inline-block w-1 h-3 rounded-sm flex-shrink-0"
                    style={{
                      backgroundColor: row.color,
                      opacity: isStreamRow ? 0.4 : isSubagentRow ? 0.55 : 1,
                    }}
                  />
                  <span
                    className="text-[10px] font-mono truncate"
                    style={{
                      color: row.color,
                      opacity: isStreamRow ? 0.7 : isSubagentRow ? 0.85 : 1,
                    }}
                  >
                    {row.label}
                    {isExpandable && (
                      <span className="text-muted-foreground ml-1">×{row.streamCount}</span>
                    )}
                  </span>
                  <span className="text-[9px] font-mono text-muted-foreground ml-auto shrink-0">
                    {row.requests.length > 0 ? row.requests.length : '—'}
                  </span>
                </div>
              );
            })}
          </div>

          {/* Scrollable SVG */}
          <div className="flex-1 overflow-x-auto">
            <svg
              width={chartWidth}
              height={svgHeight}
              className="block"
              style={{ cursor: isZoomed ? 'grab' : 'crosshair' }}
              onWheel={handleWheel}
              onMouseDown={handleMouseDown}
              onMouseMove={handleMouseMove}
              onMouseUp={handleMouseUp}
              onMouseLeave={handleMouseLeave}
            >
              {/* Header / time-axis baseline */}
              <line
                x1={0}
                y1={HEADER_HEIGHT}
                x2={chartWidth}
                y2={HEADER_HEIGHT}
                stroke="currentColor"
                opacity={0.15}
              />

              {/* Time axis ticks */}
              {ticks.map((t) => {
                // Convert visible-window ns offset → x px (the tick array
                // is already in dataStart-relative coords).
                const x = (t - vStart) * scale;
                return (
                  <g key={t}>
                    <line
                      x1={x}
                      y1={HEADER_HEIGHT}
                      x2={x}
                      y2={svgHeight}
                      stroke="currentColor"
                      opacity={0.08}
                      strokeDasharray="2 4"
                    />
                    <text
                      x={x + 2}
                      y={HEADER_HEIGHT - 6}
                      fill="currentColor"
                      opacity={0.55}
                      fontSize={9}
                      fontFamily="ui-monospace, SFMono-Regular, monospace"
                    >
                      {formatTickLabel(t)}
                    </text>
                  </g>
                );
              })}

              {/* Row separators */}
              {rows.map((row, idx) => (
                <line
                  key={`sep-${row.key}`}
                  x1={0}
                  y1={HEADER_HEIGHT + idx * (ROW_HEIGHT + ROW_GAP)}
                  x2={chartWidth}
                  y2={HEADER_HEIGHT + idx * (ROW_HEIGHT + ROW_GAP)}
                  stroke="currentColor"
                  opacity={0.04}
                />
              ))}

              {/* Request bars */}
              {rows.map((row, rowIdx) => {
                const yTop = HEADER_HEIGHT + rowIdx * (ROW_HEIGHT + ROW_GAP) + 2;
                const barH = ROW_HEIGHT - 4;
                // For multi-stream subagent containers, suppress the union
                // bars when expanded — the child stream rows draw them
                // individually instead, so we'd double-draw otherwise.
                if (
                  row.kind === 'subagent' &&
                  (row.streamCount ?? 1) > 1 &&
                  expandedSubagents.has(row.key)
                ) {
                  return null;
                }
                return row.requests.map((req) => {
                  const xCredit = xOf(req.credit);
                  const xStart = xOf(req.start);
                  const xEnd = xOf(req.end);
                  // Cull bars entirely outside the visible window so big
                  // benchmarks don't render thousands of zero-width rects.
                  if (xEnd < -2 || xCredit > chartWidth + 2) return null;
                  const runW = Math.max(xEnd - xStart, 1);
                  const queueW = Math.max(xStart - xCredit, 0);
                  const phaseColor = PHASE_COLORS[req.phase] ?? PHASE_COLORS.unknown!;
                  return (
                    <g
                      key={`${req.cid}-${req.ti}-${req.start}`}
                      onMouseMove={(e) => setTooltip({ x: e.clientX, y: e.clientY, row, req })}
                      onMouseLeave={() => setTooltip(null)}
                    >
                      {/* Queue lead-in (faint) — only drawn when noticeable. */}
                      {queueW >= 1 && (
                        <rect
                          x={xCredit}
                          y={yTop + barH / 2 - 1}
                          width={queueW}
                          height={2}
                          fill={row.color}
                          opacity={0.35}
                        />
                      )}
                      {/* Main bar — opacity stepped down with depth so
                          parent > subagent > stream reads visually. */}
                      <rect
                        x={xStart}
                        y={yTop}
                        width={runW}
                        height={barH}
                        rx={2}
                        fill={row.color}
                        opacity={
                          req.cancelled
                            ? 0.35
                            : row.kind === 'stream'
                              ? 0.5
                              : row.kind === 'subagent'
                                ? 0.6
                                : 0.85
                        }
                      />
                      {/* Phase strip at bottom */}
                      <rect
                        x={xStart}
                        y={yTop + barH - 2}
                        width={runW}
                        height={2}
                        rx={1}
                        fill={phaseColor}
                        opacity={0.85}
                      />
                      {/* Cancelled X overlay */}
                      {req.cancelled && runW > 6 && (
                        <line
                          x1={xStart + 1}
                          y1={yTop + 1}
                          x2={xStart + runW - 1}
                          y2={yTop + barH - 1}
                          stroke="currentColor"
                          strokeWidth={0.7}
                          opacity={0.6}
                        />
                      )}
                    </g>
                  );
                });
              })}

              {/* Cursor crosshair — drawn on top of bars so it stays visible
                  through dense rows. Stats popover is rendered as fixed
                  HTML below the SVG block. */}
              {cursor && (
                <line
                  x1={cursor.xPx}
                  x2={cursor.xPx}
                  y1={0}
                  y2={svgHeight}
                  stroke="currentColor"
                  strokeWidth={1}
                  opacity={0.45}
                  pointerEvents="none"
                />
              )}
            </svg>
          </div>
        </div>
      </div>

      {/* Footer / legend */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block w-3 h-2 rounded-sm bg-current opacity-30" />
          queue wait
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block w-3 h-2 rounded-sm" style={{ background: '#22c55e' }} />
          profiling
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block w-3 h-2 rounded-sm" style={{ background: '#94a3b8' }} />
          warmup
        </span>
        <span className="ml-auto opacity-70">scroll to zoom · drag to pan</span>
      </div>

      {/* Cursor stats popover: count of in-flight / waiting at the cursor's
          ns offset. Hidden when the user is hovering an individual bar
          (per-request tooltip wins). */}
      {cursor && !tooltip && (
        <CursorPopover
          cursor={cursor}
          dataStart={dataStart}
          startTimes={sortedTimes.starts}
          endTimes={sortedTimes.ends}
          creditTimes={sortedTimes.credits}
        />
      )}

      {/* Tooltip */}
      {tooltip && <Tooltip data={tooltip} />}
    </div>
  );
}

function CursorPopover({
  cursor,
  dataStart,
  startTimes,
  endTimes,
  creditTimes,
}: {
  cursor: { xPx: number; tNs: number; clientX: number; clientY: number };
  dataStart: number;
  startTimes: number[];
  endTimes: number[];
  creditTimes: number[];
}) {
  // At time t (ns from dataStart, here represented as t = tNs):
  //   running  = #(start <= t) - #(end < t)
  //   waiting  = #(credit <= t) - #(start <= t)
  //   completed= #(end <= t)
  const t = cursor.tNs;
  const startsLeq = countLeq(startTimes, t);
  const endsLt = countLt(endTimes, t);
  const creditsLeq = countLeq(creditTimes, t);
  const endsLeq = countLeq(endTimes, t);
  const running = Math.max(0, startsLeq - endsLt);
  const waiting = Math.max(0, creditsLeq - startsLeq);
  const completed = endsLeq;
  const inflight = running + waiting;
  // Absolute wall-clock seconds since the timeline origin (dataStart).
  const tSec = t / 1e9;
  // Position the popover near the cursor without overflowing the viewport.
  // 200 px wide; flip to the left of the cursor if it would clip the right.
  const wantLeft = cursor.clientX + 14;
  const left =
    typeof window === 'undefined' || wantLeft + 220 < window.innerWidth
      ? wantLeft
      : cursor.clientX - 220;
  return (
    <div
      className="fixed z-40 pointer-events-none rounded-md border border-border bg-card/95 backdrop-blur p-2 shadow-lg text-[11px] font-mono"
      style={{ left, top: cursor.clientY - 60, minWidth: 180 }}
    >
      <div className="flex justify-between gap-3 text-foreground">
        <span className="text-muted-foreground">t =</span>
        <span className="tabular-nums">
          {tSec < 60 ? `${tSec.toFixed(3)} s` : `${(tSec / 60).toFixed(3)} m`}
        </span>
      </div>
      <div className="mt-1 pt-1 border-t border-border/40 grid grid-cols-2 gap-x-3 gap-y-0.5 text-muted-foreground">
        <span>In flight</span>
        <span className="text-foreground text-right tabular-nums">{inflight}</span>
        <span className="pl-3 text-[10px]">running</span>
        <span className="text-foreground text-right tabular-nums">{running}</span>
        <span className="pl-3 text-[10px]">waiting</span>
        <span className="text-foreground text-right tabular-nums">{waiting}</span>
        <span>Completed</span>
        <span className="text-foreground text-right tabular-nums">{completed}</span>
      </div>
      {/* dataStart is informational — the displayed t is relative to it. */}
      <div className="mt-1 pt-1 border-t border-border/40 text-[9px] text-muted-foreground">
        relative to t₀ ({(dataStart / 1e9).toFixed(0)}s wall-clock)
      </div>
    </div>
  );
}
