import type { PriceHistoryPoint, PriceHistoryRange } from "@solmarket/types";
import type { BookLevel, RawBook } from "../services/service.limit-matching";

const DEFAULT_CLOB_URL = "https://clob.polymarket.com";

/** The CLOB REST endpoint usually responds in <300ms; 2s is generous without
 *  letting a stuck connection block the caller. */
const BOOK_TIMEOUT_MS = 2_000;

function parse_levels(raw: unknown): BookLevel[] {
    if (!Array.isArray(raw)) return [];
    const out: BookLevel[] = [];
    for (const x of raw) {
        const o = x as { price?: string; size?: string };
        const price = Number(o.price);
        const size = Number(o.size);
        if (Number.isFinite(price) && size > 0) out.push({ price, size });
    }
    return out;
}

interface RangeMap {
    interval: string;
    fidelity: number;
}

const RANGE_TO_CLOB: Record<PriceHistoryRange, RangeMap> = {
    "1h": { interval: "1h", fidelity: 1 },
    "6h": { interval: "6h", fidelity: 5 },
    "1d": { interval: "1d", fidelity: 5 },
    "1w": { interval: "1w", fidelity: 60 },
    "1m": { interval: "1m", fidelity: 60 },
    all: { interval: "max", fidelity: 1440 },
};

interface RawHistoryResponse {
    history?: Array<{ t?: number; p?: number }>;
}

export class ClobClient {
    private readonly base_url: string;

    constructor(base_url: string = DEFAULT_CLOB_URL) {
        this.base_url = base_url;
    }

    /** Fresh book for one token, best prices first. Null when Polymarket did
     *  not answer in time or sent something we cannot read. */
    async fetch_book(token_id: string): Promise<RawBook | null> {
        const url = new URL("/book", this.base_url);
        url.searchParams.set("token_id", token_id);
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(BOOK_TIMEOUT_MS) });
            if (!res.ok) return null;
            const data = (await res.json()) as { bids?: unknown; asks?: unknown };
            return {
                bids: parse_levels(data.bids).sort((a, b) => b.price - a.price),
                asks: parse_levels(data.asks).sort((a, b) => a.price - b.price),
            };
        } catch (err) {
            console.warn("[clob] book fetch failed", token_id, (err as Error).message);
            return null;
        }
    }

    async fetch_price_history(
        token_id: string,
        range: PriceHistoryRange,
    ): Promise<PriceHistoryPoint[]> {
        const map = RANGE_TO_CLOB[range];
        const url = new URL("/prices-history", this.base_url);
        url.searchParams.set("market", token_id);
        url.searchParams.set("interval", map.interval);
        url.searchParams.set("fidelity", String(map.fidelity));

        const res = await fetch(url);
        if (!res.ok) {
            throw new Error(`clob price-history failed: ${res.status} ${res.statusText}`);
        }
        const raw = (await res.json()) as RawHistoryResponse;
        const points: PriceHistoryPoint[] = [];
        for (const row of raw.history ?? []) {
            if (typeof row.t !== "number" || typeof row.p !== "number") continue;
            if (!Number.isFinite(row.t) || !Number.isFinite(row.p)) continue;
            points.push({ t: row.t, p: row.p });
        }
        return points;
    }
}
