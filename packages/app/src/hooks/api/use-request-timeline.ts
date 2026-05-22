import { useQuery } from '@tanstack/react-query';

export interface RequestRecord {
  /** Conversation id (groups turns of one agent session). */
  cid: string;
  /** Zero-based turn index within the conversation. */
  ti: number;
  /** Worker id (concurrency slot that handled this request). */
  wid: string;
  /** Sub-agent depth (0 = top-level). */
  ad: number;
  /** `warmup` or `profiling`. */
  phase: string;
  /** ns offset from timeline.startNs. Load gen decided to dispatch. */
  credit: number;
  /** ns offset from timeline.startNs. HTTP send started. */
  start: number;
  /** ns offset from timeline.startNs. First server acknowledgement (or null). */
  ack: number | null;
  /** ns offset from timeline.startNs. Last byte received. */
  end: number;
  ttftMs: number | null;
  isl: number | null;
  osl: number | null;
  cancelled: boolean;
}

export interface RequestTimeline {
  version: number;
  startNs: number;
  endNs: number;
  durationS: number;
  requests: RequestRecord[];
}

async function fetchRequestTimeline(
  id: number,
  signal?: AbortSignal,
): Promise<RequestTimeline | null> {
  const res = await fetch(`/api/v1/request-timeline?id=${id}`, { signal });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`request-timeline ${res.status}`);
  return (await res.json()) as RequestTimeline;
}

/**
 * Lazy-fetch the per-request Gantt timeline for one agentic point.
 * Enabled only when the caller opts in (e.g. the timeline view becomes
 * active), so the payload (~30 KB per point) isn't paid for every page load.
 */
export function useRequestTimeline(id: number | null, enabled = false) {
  return useQuery({
    queryKey: ['request-timeline', id] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      id ? fetchRequestTimeline(id, signal) : Promise.resolve(null),
    enabled: enabled && Boolean(id),
    staleTime: 5 * 60 * 1000,
  });
}
