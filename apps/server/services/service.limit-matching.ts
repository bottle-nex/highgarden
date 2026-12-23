import type { Side } from "@solmarket/database";

/** One price step of the raw Polymarket book. Price is 0..1. */
export interface BookLevel {
    price: number;
    size: number;
}

/** Raw (no platform spread) Polymarket book for one token. */
export interface RawBook {
    bids: BookLevel[];
    asks: BookLevel[];
}

export type BookSide = keyof RawBook;

export interface TakenLevel {
    price_bp: number;
    size: number;
}

export interface FillPlan {
    size: number;
    /** What the user pays or gets per share, spread included. */
    price_cents: number;
    taken: TakenLevel[];
}

/** 0..1 price to hundredths of a cent. Integers, so no float surprises on
 *  markets with a 0.1¢ tick. */
export function to_bp(price: number): number {
    return Math.round(price * 10_000);
}

/** The side of the public book an order takes shares from. */
export function book_side_for(side: Side): BookSide {
    return side === "BUY" ? "asks" : "bids";
}

/** Can this raw book price fill the order without breaking the limit? */
export function is_inside_limit(args: {
    side: Side;
    limit_cents: number;
    spread_cents: number;
    price: number;
}): boolean {
    const bp = to_bp(args.price);
    return args.side === "BUY"
        ? bp <= (args.limit_cents - args.spread_cents) * 100
        : bp >= (args.limit_cents + args.spread_cents) * 100;
}

/**
 * Works out how much of an order can fill right now, and at what price.
 *
 * Only levels that keep the user inside their limit after the spread are
 * used, so BUY never pays more than the limit and SELL never gets less. The
 * average is rounded against the user (up for BUY, down for SELL) to whole
 * cents because the Solana program only takes whole cents. Rounding cannot
 * cross the limit, since the limit itself is a whole cent.
 */
export function plan_fill(args: {
    side: Side;
    limit_cents: number;
    spread_cents: number;
    remaining: number;
    levels: BookLevel[];
}): FillPlan | null {
    const is_buy = args.side === "BUY";
    const usable = args.levels
        .filter((l) => l.size > 0 && l.price > 0 && l.price < 1)
        .filter((l) => is_inside_limit({ ...args, price: l.price }))
        .map((l) => ({ price_bp: to_bp(l.price), size: l.size }))
        .sort((a, b) => (is_buy ? a.price_bp - b.price_bp : b.price_bp - a.price_bp));

    // Shares on Solana are whole numbers. The epsilon keeps 0.1 + 0.2 style
    // sums from losing a share.
    const total = usable.reduce((sum, l) => sum + l.size, 0);
    const size = Math.min(args.remaining, Math.floor(total + 1e-6));
    if (size <= 0) return null;

    const taken: TakenLevel[] = [];
    let left = size;
    let cost_bp = 0;
    for (const level of usable) {
        if (left <= 0) break;
        const take = Math.min(left, level.size);
        taken.push({ price_bp: level.price_bp, size: take });
        cost_bp += take * level.price_bp;
        left -= take;
    }
    const avg_cents = cost_bp / size / 100;
    const price_cents = is_buy
        ? Math.ceil(avg_cents - 1e-6) + args.spread_cents
        : Math.floor(avg_cents + 1e-6) - args.spread_cents;
    return { size, price_cents, taken };
}

interface LedgerLevel {
    seen: number;
    available: number;
}

/** One saved price level: [price in hundredths of a cent, seen, available]. */
export type SavedLevel = [number, number, number];
export type SavedLevels = SavedLevel[];

/** Saved form of one token's ledger, both sides. */
export interface SavedBook {
    bids: SavedLevels;
    asks: SavedLevels;
}

/**
 * Remembers which shares of the public book we already gave to someone.
 *
 * Our fills do not always remove shares from the Polymarket book, so without
 * this a 100-share order would take the same 10 shares ten times, and two
 * users could both get the last share. Only shares that newly appear at a
 * price become available again.
 */
export class LiquidityLedger {
    private readonly books = new Map<string, Map<number, LedgerLevel>>();

    /** Records the newest book side and returns what is still free in it. */
    public observe(token_id: string, book_side: BookSide, levels: BookLevel[]): BookLevel[] {
        const key = LiquidityLedger.key(token_id, book_side);
        const previous = this.books.get(key);
        const next = new Map<number, LedgerLevel>();
        for (const level of levels) {
            const bp = to_bp(level.price);
            const old = previous?.get(bp);
            const available = old
                ? Math.min(level.size, old.available + Math.max(0, level.size - old.seen))
                : level.size;
            next.set(bp, { seen: level.size, available });
        }
        this.books.set(key, next);
        return this.available(token_id, book_side);
    }

    public available(token_id: string, book_side: BookSide): BookLevel[] {
        const book = this.books.get(LiquidityLedger.key(token_id, book_side));
        if (!book) return [];
        return [...book].map(([bp, l]) => ({ price: bp / 10_000, size: l.available }));
    }

    public take(token_id: string, book_side: BookSide, taken: TakenLevel[]): void {
        this.adjust(token_id, book_side, taken, -1);
    }

    /** Puts shares back after a fill that did not happen. */
    public give_back(token_id: string, book_side: BookSide, taken: TakenLevel[]): void {
        this.adjust(token_id, book_side, taken, 1);
    }

    public forget(token_id: string): void {
        this.books.delete(LiquidityLedger.key(token_id, "bids"));
        this.books.delete(LiquidityLedger.key(token_id, "asks"));
    }

    /** Copies one token's memory into a plain object, so it can be saved. */
    public export_token(token_id: string): SavedBook {
        return {
            bids: this.export_side(token_id, "bids"),
            asks: this.export_side(token_id, "asks"),
        };
    }

    /** Loads a memory saved by export_token. Replaces what this token had. */
    public import_token(token_id: string, saved: SavedBook): void {
        this.import_side(token_id, "bids", saved.bids);
        this.import_side(token_id, "asks", saved.asks);
    }

    private export_side(token_id: string, book_side: BookSide): SavedLevels {
        const book = this.books.get(LiquidityLedger.key(token_id, book_side));
        if (!book) return [];
        return [...book].map(([bp, l]): SavedLevel => [bp, l.seen, l.available]);
    }

    private import_side(token_id: string, book_side: BookSide, levels: SavedLevels): void {
        if (levels.length === 0) return;
        const book = new Map<number, LedgerLevel>(
            levels.map(([bp, seen, available]) => [bp, { seen, available }]),
        );
        this.books.set(LiquidityLedger.key(token_id, book_side), book);
    }

    private adjust(token_id: string, book_side: BookSide, taken: TakenLevel[], sign: 1 | -1): void {
        const book = this.books.get(LiquidityLedger.key(token_id, book_side));
        for (const t of taken) {
            const level = book?.get(t.price_bp);
            if (!level) continue;
            const next = level.available + sign * t.size;
            level.available = Math.min(level.seen, Math.max(0, next));
        }
    }

    private static key(token_id: string, book_side: BookSide): string {
        return `${token_id}:${book_side}`;
    }
}
