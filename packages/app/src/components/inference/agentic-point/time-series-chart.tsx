'use client';

import { useMemo } from 'react';

import type { TimeSeriesPoint } from '@/hooks/api/use-trace-server-metrics';

import { ChartHover, type HoverItem } from './chart-hover';

interface Series {
  name: string;
  /** The line to draw (caller pre-smooths if desired). */
  data: TimeSeriesPoint[];
  /** Optional raw per-scrape values; rendered as low-opacity scatter behind the line. */
  rawData?: TimeSeriesPoint[];
  color: string;
  /** Override default stroke width (1.8). Use higher values for emphasis lines. */
  strokeWidth?: number;
  /** Stroke opacity (0..1). Use < 1 for background/underlay lines. */
  strokeOpacity?: number;
  /** Hide from the hover legend (e.g. per-engine underlay lines that
   *  would clutter the tooltip). The path still renders. */
  hideFromHover?: boolean;
}

interface TimeSeriesChartProps {
  series: Series[];
  durationS: number;
  yMax?: number;
  yFmt?: (v: number) => string;
  yAxisLabel?: string;
  width?: number;
  height?: number;
}

/**
 * Time-weighted rolling average over a `windowS`-second trailing window.
 * Treats the input as a step function (value held constant between
 * samples) and integrates over the trailing window, dividing by the
 * window length. Good for smoothing irregularly-sampled event series
 * (e.g. request start/end events) where the regular sample-count
 * `rollingAverage` would over-weight bursts of close-together events.
 */
export function timeRollingAverage(data: TimeSeriesPoint[], windowS: number): TimeSeriesPoint[] {
  if (data.length === 0 || windowS <= 0) return data;
  const out: TimeSeriesPoint[] = Array.from({ length: data.length });
  for (let i = 0; i < data.length; i++) {
    const tEnd = data[i]!.t;
    const tStart = Math.max(0, tEnd - windowS);
    // Find the first sample j whose t is >= tStart; the step value at
    // tStart is data[j-1].value if j > 0, else data[0].value.
    let j = 0;
    while (j < data.length && data[j]!.t < tStart) j++;
    let prevT = tStart;
    let prevV = j > 0 ? data[j - 1]!.value : data[0]!.value;
    let area = 0;
    for (; j <= i; j++) {
      const curT = data[j]!.t;
      area += prevV * (curT - prevT);
      prevT = curT;
      prevV = data[j]!.value;
    }
    const dur = tEnd - tStart;
    out[i] = { t: tEnd, value: dur > 0 ? area / dur : data[i]!.value };
  }
  return out;
}

/** Centered rolling average over `windowSize` samples. */
export function rollingAverage(data: TimeSeriesPoint[], windowSize: number): TimeSeriesPoint[] {
  if (data.length === 0 || windowSize <= 1) return data;
  const half = Math.floor(windowSize / 2);
  const out: TimeSeriesPoint[] = Array.from({ length: data.length });
  for (let i = 0; i < data.length; i++) {
    const start = Math.max(0, i - half);
    const end = Math.min(data.length, i + half + 1);
    let sum = 0;
    let n = 0;
    for (let j = start; j < end; j++) {
      sum += data[j]!.value;
      n++;
    }
    out[i] = { t: data[i]!.t, value: n > 0 ? sum / n : 0 };
  }
  return out;
}

/** Expanding-window cumulative mean from index 0..i. */
export function cumulativeAverage(data: TimeSeriesPoint[]): TimeSeriesPoint[] {
  if (data.length === 0) return data;
  const out: TimeSeriesPoint[] = Array.from({ length: data.length });
  let sum = 0;
  for (let i = 0; i < data.length; i++) {
    sum += data[i]!.value;
    out[i] = { t: data[i]!.t, value: sum / (i + 1) };
  }
  return out;
}

/**
 * Running cumulative sum of a per-interval rate series. Each output point
 * is the integral of the rate from start to that point, assuming the rate
 * applies over a 1-second window (aiperf's scrape interval). Use for
 * "total tokens served so far" from a tokens-per-second series.
 */
export function cumulativeSum(data: TimeSeriesPoint[]): TimeSeriesPoint[] {
  if (data.length === 0) return data;
  const out: TimeSeriesPoint[] = Array.from({ length: data.length });
  let sum = 0;
  for (let i = 0; i < data.length; i++) {
    sum += data[i]!.value;
    out[i] = { t: data[i]!.t, value: sum };
  }
  return out;
}

/**
 * Per-event step series: at each request start/end, sum the ISLs of
 * currently-active requests across distinct `cid`s. Within a single
 * `cid` aiperf dispatches turns sequentially (turn N+1 waits for N),
 * so each cid contributes at most one in-flight ISL at a time. Across
 * different cids we assume content is independent (parent ↔ subagent
 * and conv ↔ conv share negligible prefix in practice — cross-conv
 * dedup added ~0.25 pp to theoretical hit rate, so treating them as
 * independent is a tight approximation of the true in-flight unique
 * token count).
 *
 * Output is a step function: one point per event, value held constant
 * until the next event. Time axis is seconds relative to the earliest
 * event in `requests`.
 */
export function inflightUniqueTokens(
  requests: readonly { cid: string; start: number; end: number; isl: number | null }[],
): TimeSeriesPoint[] {
  if (requests.length === 0) return [];
  // The request_timeline timestamps are ns-relative to its own origin.
  // Convert events to seconds and emit a step series.
  interface Event {
    tNs: number;
    kind: 'start' | 'end';
    cid: string;
    isl: number;
  }
  const events: Event[] = [];
  for (const r of requests) {
    const isl = r.isl ?? 0;
    if (isl <= 0) continue;
    events.push({ tNs: r.start, kind: 'start', cid: r.cid, isl });
    events.push({ tNs: r.end, kind: 'end', cid: r.cid, isl });
  }
  if (events.length === 0) return [];
  // Sort by time; on ties, process 'end' before 'start' so a same-instant
  // turn handoff within one cid doesn't transiently double-count.
  events.sort((a, b) => a.tNs - b.tNs || (a.kind === 'end' ? -1 : 1));

  // Active ISL per cid (max in case the same cid somehow has overlapping
  // events; in practice it's always 0 or 1 request at a time per cid).
  const activeByCid = new Map<string, number>();
  let total = 0;
  const out: TimeSeriesPoint[] = [{ t: 0, value: 0 }];
  for (const e of events) {
    const tSec = e.tNs / 1e9;
    if (e.kind === 'start') {
      const prev = activeByCid.get(e.cid) ?? 0;
      const next = Math.max(prev, e.isl);
      activeByCid.set(e.cid, next);
      total += next - prev;
    } else {
      const cur = activeByCid.get(e.cid) ?? 0;
      if (cur > 0) {
        total -= cur;
        activeByCid.delete(e.cid);
      }
    }
    out.push({ t: tSec, value: Math.max(0, total) });
  }
  return out;
}

/**
 * Monotonic-non-decreasing cumulative difference of two rate series:
 * for each unique timestamp, compute Σa[0..t] − Σb[0..t], then enforce
 * a running max so the curve never dips below its prior value.
 *
 * Use this to plot things like "cumulative cache-missed tokens" where the
 * true value can only ever grow, but the underlying per-tick rates can
 * temporarily look negative due to counter timing skew between scrapes
 * (vllm's `prefix_cache_hits` and `prompt_tokens` counters can lag each
 * other by ~5-10 s in our data even though their lifetime totals agree).
 *
 * `a` and `b` may have different (or overlapping) timestamp sets — both
 * are unioned and walked in time order. Output has one point per unique
 * timestamp present in either input.
 */
export function cumulativeDifferenceMonotonic(
  a: TimeSeriesPoint[],
  b: TimeSeriesPoint[],
): TimeSeriesPoint[] {
  const aByT = new Map(a.map((p) => [p.t, p.value]));
  const bByT = new Map(b.map((p) => [p.t, p.value]));
  const allT = [...new Set([...aByT.keys(), ...bByT.keys()])].toSorted((x, y) => x - y);
  const out: TimeSeriesPoint[] = Array.from({ length: allT.length });
  let cumA = 0;
  let cumB = 0;
  let runningMax = 0;
  for (let i = 0; i < allT.length; i++) {
    const t = allT[i]!;
    cumA += aByT.get(t) ?? 0;
    cumB += bByT.get(t) ?? 0;
    const diff = cumA - cumB;
    if (diff > runningMax) runningMax = diff;
    out[i] = { t, value: runningMax };
  }
  return out;
}

/** Pointwise sum of two arrays sharing the same t index. */
export function sumSeries(a: TimeSeriesPoint[], b: TimeSeriesPoint[]): TimeSeriesPoint[] {
  const n = Math.min(a.length, b.length);
  const out: TimeSeriesPoint[] = Array.from({ length: n });
  for (let i = 0; i < n; i++) {
    out[i] = { t: a[i]!.t, value: a[i]!.value + b[i]!.value };
  }
  return out;
}

const fmtIntDefault = (n: number) =>
  n >= 10000 ? new Intl.NumberFormat('en-US').format(Math.round(n)) : String(Math.round(n));

const fmtSeconds = (s: number) => {
  if (s < 60) return `${Math.round(s)}s`;
  const m = Math.floor(s / 60);
  const rem = Math.round(s % 60);
  return `${m}m ${rem}s`;
};

/** Linear-interpolated value at time `t` from a time-sorted series. */
function interpAt(data: TimeSeriesPoint[], t: number): number | null {
  if (data.length === 0) return null;
  if (t <= data[0]!.t) return data[0]!.value;
  if (t >= data.at(-1)!.t) return data.at(-1)!.value;
  // Binary search
  let lo = 0;
  let hi = data.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (data[mid]!.t <= t) lo = mid;
    else hi = mid;
  }
  const a = data[lo]!;
  const b = data[hi]!;
  if (b.t === a.t) return a.value;
  const frac = (t - a.t) / (b.t - a.t);
  return a.value + (b.value - a.value) * frac;
}

export function TimeSeriesChart({
  series,
  durationS,
  yMax: yMaxOpt,
  yFmt = fmtIntDefault,
  yAxisLabel,
  width = 720,
  height = 260,
}: TimeSeriesChartProps) {
  const W = width;
  const H = height;
  const PAD = { top: 12, right: 16, bottom: 56, left: 60 };

  const layout = useMemo(() => {
    const innerW = W - PAD.left - PAD.right;
    const innerH = H - PAD.top - PAD.bottom;
    const xMax = Math.max(durationS, 1);
    const yMax = yMaxOpt ?? Math.max(1e-9, ...series.flatMap((s) => s.data.map((d) => d.value)));
    const xScale = (t: number) => PAD.left + (t / xMax) * innerW;
    const yScale = (v: number) => PAD.top + (1 - v / yMax) * innerH;
    return { innerW, innerH, xMax, yMax, xScale, yScale };
  }, [series, durationS, yMaxOpt, W, H, PAD.bottom, PAD.left, PAD.right, PAD.top]);

  const { innerW, innerH, xMax, yMax, xScale, yScale } = layout;

  const subsample = (arr: TimeSeriesPoint[]) => {
    if (arr.length === 0) return arr;
    const stride = Math.max(1, Math.floor(arr.length / innerW));
    return stride > 1 ? arr.filter((_, i) => i % stride === 0) : arr;
  };

  // Pre-format axis ticks.
  const xTickVals = Array.from({ length: 5 }, (_, i) => (xMax * i) / 4);
  const yTickVals = Array.from({ length: 5 }, (_, i) => (yMax * i) / 4);

  const resolve = (fraction: number) => {
    const t = fraction * xMax;
    const items: HoverItem[] = [];
    for (const s of series) {
      if (s.hideFromHover) continue;
      const v = interpAt(s.data, t);
      if (v === null || !Number.isFinite(v)) continue;
      items.push({ color: s.color, label: s.name, value: yFmt(v) });
    }
    if (items.length === 0) return null;
    return { items, title: fmtSeconds(t) };
  };

  if (series.every((s) => s.data.length === 0)) {
    return (
      <div className="h-[260px] grid place-items-center text-xs text-muted-foreground">No data</div>
    );
  }

  return (
    <ChartHover pad={PAD} width={W} height={H} resolve={resolve}>
      {/* y-axis gridlines + labels */}
      {yTickVals.map((v, i) => {
        const y = yScale(v);
        return (
          <g key={`y${i}`}>
            <line
              x1={PAD.left - 4}
              x2={PAD.left + innerW}
              y1={y}
              y2={y}
              stroke="currentColor"
              opacity={0.08}
            />
            <text
              x={PAD.left - 8}
              y={y + 3}
              fontSize={10}
              fill="currentColor"
              opacity={0.55}
              textAnchor="end"
            >
              {yFmt(v)}
            </text>
          </g>
        );
      })}

      {/* Raw scatter underlay */}
      {series
        .filter((s) => s.rawData && s.rawData.length > 0)
        .map((s, si) =>
          subsample(s.rawData!).map((d, i) => (
            <circle
              key={`r${si}-${i}`}
              cx={xScale(d.t)}
              cy={yScale(d.value)}
              r={1.5}
              fill={s.color}
              opacity={0.2}
            />
          )),
        )}

      {/* Lines */}
      {series.map((s, si) => {
        if (s.data.length === 0) return null;
        const sampled = subsample(s.data);
        const path = sampled
          .map(
            (d, i) =>
              `${i === 0 ? 'M' : 'L'}${xScale(d.t).toFixed(2)},${yScale(d.value).toFixed(2)}`,
          )
          .join(' ');
        return (
          <path
            key={`l${si}`}
            d={path}
            fill="none"
            stroke={s.color}
            strokeWidth={s.strokeWidth ?? 1.8}
            strokeOpacity={s.strokeOpacity ?? 1}
          />
        );
      })}

      {/* X-axis */}
      <line
        x1={PAD.left}
        x2={PAD.left + innerW}
        y1={PAD.top + innerH}
        y2={PAD.top + innerH}
        stroke="currentColor"
        opacity={0.2}
      />
      {xTickVals.map((v, i) => {
        const x = xScale(v);
        const anchor = i === 0 ? 'start' : i === xTickVals.length - 1 ? 'end' : 'middle';
        return (
          <text
            key={`x${i}`}
            x={x}
            y={PAD.top + innerH + 14}
            fontSize={11}
            fill="currentColor"
            opacity={0.7}
            textAnchor={anchor}
          >
            {fmtSeconds(v)}
          </text>
        );
      })}
      <text
        x={W / 2}
        y={H - 22}
        fontSize={11}
        fill="currentColor"
        opacity={0.55}
        textAnchor="middle"
      >
        time
      </text>

      {yAxisLabel && (
        <text
          x={10}
          y={H / 2}
          fontSize={11}
          fill="currentColor"
          opacity={0.55}
          textAnchor="middle"
          transform={`rotate(-90 10 ${H / 2})`}
        >
          {yAxisLabel}
        </text>
      )}

      {/* Legend — skip series flagged hideFromHover so per-engine
          underlays don't clutter the chip row. */}
      {(() => {
        const visible = series.filter((s) => !s.hideFromHover);
        const chipY = H - 8;
        const chipW = innerW / Math.max(1, visible.length);
        return visible.map((s, i) => {
          const x = PAD.left + i * chipW;
          return (
            <g key={`leg${i}`}>
              <line
                x1={x + 2}
                x2={x + 14}
                y1={chipY - 4}
                y2={chipY - 4}
                stroke={s.color}
                strokeWidth={s.strokeWidth ?? 2}
              />
              <text x={x + 18} y={chipY} fontSize={11} fill="currentColor" opacity={0.9}>
                {s.name}
              </text>
            </g>
          );
        });
      })()}
    </ChartHover>
  );
}

/** Stacked-area chart for token-source share over time. */
export function StackedAreaChart({
  sourceSeries,
  durationS,
  width = 720,
  height = 260,
}: {
  sourceSeries: Record<string, TimeSeriesPoint[]>;
  durationS: number;
  width?: number;
  height?: number;
}) {
  const W = width;
  const H = height;
  const PAD = { top: 12, right: 16, bottom: 56, left: 60 };

  const computed = useMemo(() => {
    const entries = Object.entries(sourceSeries).filter(([, v]) => v.length > 0);
    if (entries.length === 0) return null;

    // Different sources can land on different scrape timestamps
    // (SGLang's hits/misses fire on alternating ticks), so we MUST
    // align across all sources before computing shares — otherwise the
    // share calculation indexes into each source's own time axis and
    // mixes values from different moments.
    //
    // Approach: union all timestamps across sources, then for each
    // unique timestamp carry forward the cumulative sum for every
    // source (a source that didn't report at time t holds its previous
    // cumulative value rather than dropping to 0).
    const tValues = [...new Set(entries.flatMap(([, arr]) => arr.map((p) => p.t)))].toSorted(
      (a, b) => a - b,
    );

    // For each source, walk its (sorted) array and produce a parallel
    // cumulative-sum array indexed against `tValues` via carry-forward.
    const cum: Record<string, number[]> = {};
    for (const [name, arr] of entries) {
      const valByT = new Map(arr.map((p) => [p.t, p.value]));
      const out: number[] = Array.from({ length: tValues.length });
      let acc = 0;
      for (let i = 0; i < tValues.length; i++) {
        const v = valByT.get(tValues[i]!);
        if (v !== undefined) acc += v;
        out[i] = acc;
      }
      cum[name] = out;
    }

    const shares: Record<string, number[]> = {};
    for (const name of Object.keys(cum)) shares[name] = [];
    for (let i = 0; i < tValues.length; i++) {
      const total = entries.reduce((s, [name]) => s + (cum[name]?.[i] ?? 0), 0);
      for (const [name] of entries) {
        shares[name]!.push(total > 0 ? (cum[name]?.[i] ?? 0) / total : 0);
      }
    }
    return { tValues, shares };
  }, [sourceSeries]);

  const colors: Record<string, string> = {
    // vLLM source names
    local_compute: '#f97316',
    local_cache_hit: '#3b82f6',
    external_kv_transfer: '#22c55e',
    miss: '#f97316',
    // SGLang source names (set by compute-chart-series for sglang rows)
    'cache hit (HBM)': '#3b82f6',
    'cache hit (CPU offload)': '#22c55e',
    'cache hit': '#3b82f6',
    'compute (miss)': '#f97316',
  };
  const labelFor: Record<string, string> = {
    local_compute: 'Prefill',
    local_cache_hit: 'HBM Cache Hit',
    external_kv_transfer: 'Offload Cache Hit',
    miss: 'Miss',
  };
  // Fallback palette for any source name not in `colors` so we never
  // emit two layers in the same shade. Cycles by insertion order.
  const fallbackPalette = [
    '#3b82f6',
    '#f97316',
    '#22c55e',
    '#a855f7',
    '#ef4444',
    '#06b6d4',
    '#f59e0b',
    '#ec4899',
  ];
  let fallbackIdx = 0;
  const colorFor = (name: string): string => {
    if (colors[name]) return colors[name]!;
    const c = fallbackPalette[fallbackIdx % fallbackPalette.length]!;
    fallbackIdx++;
    colors[name] = c; // memoize so the SAME unknown name always gets the same color
    return c;
  };

  if (!computed) {
    return (
      <div className="h-[260px] grid place-items-center text-xs text-muted-foreground">No data</div>
    );
  }
  const { tValues, shares } = computed;

  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const xMax = Math.max(durationS, 1);
  const xScale = (t: number) => PAD.left + (t / xMax) * innerW;
  const yScale = (v: number) => PAD.top + (1 - v) * innerH;

  const stackOrder = Object.keys(shares);
  const lower: number[] = Array.from({ length: tValues.length }, () => 0);
  const layers = stackOrder.map((name) => {
    const upper = shares[name]!.map((v, i) => lower[i]! + v);
    const top = upper.map((v, i) => [xScale(tValues[i]!), yScale(v)] as [number, number]);
    const bottom = lower.map((v, i) => [xScale(tValues[i]!), yScale(v)] as [number, number]);
    const d = `${top
      .map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(2)},${y.toFixed(2)}`)
      .join(' ')} ${[...bottom]
      .toReversed()
      .map(([x, y]) => `L${x.toFixed(2)},${y.toFixed(2)}`)
      .join(' ')} Z`;
    const color = colorFor(name);
    for (let i = 0; i < tValues.length; i++) lower[i] = upper[i]!;
    return { name, color, d };
  });

  const resolve = (fraction: number) => {
    const t = fraction * xMax;
    // Find the closest tValue index.
    let idx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < tValues.length; i++) {
      const d = Math.abs(tValues[i]! - t);
      if (d < bestDist) {
        bestDist = d;
        idx = i;
      }
    }
    const items: HoverItem[] = stackOrder.map((name) => ({
      color: colorFor(name),
      label: labelFor[name] ?? name,
      value: `${((shares[name]?.[idx] ?? 0) * 100).toFixed(1)}%`,
    }));
    return { items, title: fmtSeconds(t) };
  };

  const xTickVals = Array.from({ length: 5 }, (_, i) => (xMax * i) / 4);
  const yTickVals = [0, 0.25, 0.5, 0.75, 1];

  return (
    <ChartHover pad={PAD} width={W} height={H} resolve={resolve}>
      {yTickVals.map((v, i) => {
        const y = yScale(v);
        return (
          <g key={`y${i}`}>
            <line
              x1={PAD.left - 4}
              x2={PAD.left + innerW}
              y1={y}
              y2={y}
              stroke="currentColor"
              opacity={0.08}
            />
            <text
              x={PAD.left - 8}
              y={y + 3}
              fontSize={10}
              fill="currentColor"
              opacity={0.55}
              textAnchor="end"
            >
              {(v * 100).toFixed(0)}%
            </text>
          </g>
        );
      })}
      {layers.map((l, i) => (
        <path key={i} d={l.d} fill={l.color} opacity={0.75} />
      ))}
      <line
        x1={PAD.left}
        x2={PAD.left + innerW}
        y1={PAD.top + innerH}
        y2={PAD.top + innerH}
        stroke="currentColor"
        opacity={0.2}
      />
      {xTickVals.map((v, i) => {
        const x = xScale(v);
        const anchor = i === 0 ? 'start' : i === xTickVals.length - 1 ? 'end' : 'middle';
        return (
          <text
            key={`x${i}`}
            x={x}
            y={PAD.top + innerH + 14}
            fontSize={11}
            fill="currentColor"
            opacity={0.7}
            textAnchor={anchor}
          >
            {fmtSeconds(v)}
          </text>
        );
      })}
      <text
        x={W / 2}
        y={H - 22}
        fontSize={11}
        fill="currentColor"
        opacity={0.55}
        textAnchor="middle"
      >
        time
      </text>
      <text
        x={10}
        y={H / 2}
        fontSize={11}
        fill="currentColor"
        opacity={0.55}
        textAnchor="middle"
        transform={`rotate(-90 10 ${H / 2})`}
      >
        % of prefill tokens
      </text>
      {(() => {
        const chipY = H - 8;
        const chipW = innerW / Math.max(1, layers.length);
        return layers.map((l, i) => {
          const x = PAD.left + i * chipW;
          return (
            <g key={`leg${i}`}>
              <rect x={x + 2} y={chipY - 9} width={12} height={8} fill={l.color} opacity={0.75} />
              <text x={x + 18} y={chipY} fontSize={11} fill="currentColor" opacity={0.9}>
                {labelFor[l.name] ?? l.name}
              </text>
            </g>
          );
        });
      })()}
    </ChartHover>
  );
}
