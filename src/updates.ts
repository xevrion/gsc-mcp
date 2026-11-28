export interface GoogleUpdate {
  name: string;
  begin: string;
  end?: string;
}

const cache = new WeakMap<typeof fetch, { at: number; data: GoogleUpdate[] }>();

/** Confirmed ranking updates from Google's Search Status Dashboard. */
export async function googleUpdates(fetchImpl: typeof fetch = fetch): Promise<GoogleUpdate[]> {
  const hit = cache.get(fetchImpl);
  if (hit && Date.now() - hit.at < 6 * 3_600_000) return hit.data;
  const res = await fetchImpl("https://status.search.google.com/incidents.json", { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`status dashboard returned ${res.status}`);
  const raw = (await res.json()) as { external_desc: string; begin: string; end?: string; service_name?: string }[];
  const data = raw
    .filter((i) => !i.service_name || i.service_name === "Ranking")
    .map((i) => ({ name: i.external_desc, begin: i.begin.slice(0, 10), end: i.end?.slice(0, 10) }))
    .sort((a, b) => b.begin.localeCompare(a.begin));
  cache.set(fetchImpl, { at: Date.now(), data });
  return data;
}
