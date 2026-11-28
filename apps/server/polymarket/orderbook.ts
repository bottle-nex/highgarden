/** Time the Polymarket-direct fallback waits before bailing. The CLOB
 *  REST endpoint usually responds in <300ms; 2s is generous without
 *  letting a stuck connection block the entire orderbook handler. */
const POLYMARKET_FALLBACK_TIMEOUT_MS = 2_000;

/** Short shared cache for the direct-Polymarket fallback. Multiple
 *  concurrent clients hitting the same token within this window reuse
 *  one upstream fetch, so a hundred users polling a freshly-listed
 *  market every 1.5s don't translate into hundreds of CLOB hits. */
const FALLBACK_CACHE_TTL_MS = 750;

interface RawLevels {
    bids: Array<{ price: number; size: number }>;
    asks: Array<{ price: number; size: number }>;
}

interface FallbackCacheEntry {
    snap: RawLevels | null;
    fetched_at: number;
    in_flight: Promise<RawLevels | null> | null;
}

const fallback_cache = new Map<string, FallbackCacheEntry>();

function parse_polymarket_levels(raw: unknown): Array<{ price: number; size: number }> {
    if (!Array.isArray(raw)) return [];
    const out: Array<{ price: number; size: number }> = [];
    for (const x of raw) {
        const o = x as { price?: string; size?: string };
        const p = Number(o.price);
        const s = Number(o.size);
        if (Number.isFinite(p) && s > 0) out.push({ price: p, size: s });
    }
    return out;
}

async function do_fetch_polymarket(token_id: string): Promise<RawLevels | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), POLYMARKET_FALLBACK_TIMEOUT_MS);
    try {
        const res = await fetch(`https://clob.polymarket.com/book?token_id=${token_id}`, {
            signal: controller.signal,
        });
        if (!res.ok) return null;
        const data = (await res.json()) as { bids?: unknown; asks?: unknown };
        const bids = parse_polymarket_levels(data.bids).sort((a, b) => b.price - a.price);
        const asks = parse_polymarket_levels(data.asks).sort((a, b) => a.price - b.price);
        return { bids, asks };
    } catch (err) {
        console.warn("[orderbook:fallback] polymarket fetch failed", token_id, err);
        return null;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Direct-Polymarket fallback used when the mirror-fed cache is empty —
 * which happens for the few seconds after a freshly-auto-approved
 * FAST_MOVING slot is first viewed. Without this fallback the user
 * sees a static "no open orders" frame until the mirror's WS subscribe
 * round-trip completes. Coalesces concurrent calls and serves a recent
 * snapshot for FALLBACK_CACHE_TTL_MS to keep upstream load sane.
 */
export async function fetch_polymarket_fallback(token_id: string): Promise<RawLevels | null> {
    const now = Date.now();
    const existing = fallback_cache.get(token_id);
    if (existing) {
        if (existing.in_flight) return existing.in_flight;
        if (existing.snap && now - existing.fetched_at < FALLBACK_CACHE_TTL_MS) {
            return existing.snap;
        }
    }
    const promise = do_fetch_polymarket(token_id);
    const entry: FallbackCacheEntry = {
        snap: existing?.snap ?? null,
        fetched_at: existing?.fetched_at ?? 0,
        in_flight: promise,
    };
    fallback_cache.set(token_id, entry);
    try {
        const snap = await promise;
        entry.snap = snap;
        entry.fetched_at = Date.now();
        entry.in_flight = null;
        return snap;
    } catch {
        entry.in_flight = null;
        return null;
    }
}
