import { useQuery } from '@tanstack/react-query';

export type TraceAvailabilityMap = Record<number, true>;

async function fetchTraceAvailability(
  ids: number[],
  signal?: AbortSignal,
): Promise<TraceAvailabilityMap> {
  if (ids.length === 0) return {};
  const res = await fetch(`/api/v1/trace-availability?ids=${ids.join(',')}`, { signal });
  if (!res.ok) throw new Error(`trace-availability ${res.status}`);
  return (await res.json()) as TraceAvailabilityMap;
}

/**
 * Bulk presence lookup: which of the given `benchmark_results.id`s have a
 * stored trace_replay blob. Used by the scatter chart to decide whether to
 * surface the "View charts" button — cheap boolean per id instead of
 * shipping multi-MB profile blobs just for the check.
 */
export function useTraceAvailability(ids: number[], enabled = true) {
  const sortedKey = [...new Set(ids)].toSorted((a, b) => a - b);
  return useQuery({
    queryKey: ['trace-availability', sortedKey.join(',')] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) => fetchTraceAvailability(sortedKey, signal),
    enabled: enabled && sortedKey.length > 0,
    staleTime: 5 * 60 * 1000,
  });
}
