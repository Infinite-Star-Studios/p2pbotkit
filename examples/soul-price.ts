/**
 * SOUL's price from outside the board, for the runner's offers and bids that
 * track it (`track`, seller-bot.ts). The board publishes no reference price
 * for SOUL, so a `follow` cannot price it; an entry with a `track` names the
 * sources the bot reads instead, and the runner lists it at their price plus
 * a margin (a sell) or minus one (a buy), never past the entry's `limitPrice`.
 *
 * The sources, each asked for Phantasma's SOUL by its own id (never by the
 * symbol SOUL, which other coins share):
 *   - coinpaprika: the ticker of soul-phantasma, at its own time;
 *   - coinmarketcap: id 2827, at its own time, with a key or on its keyless
 *     public API;
 *   - coingecko: phantasma, at its own time, with a Demo key or none;
 *   - kucoin: the mid of the SOUL-USDT book, at the time the bot read it;
 *   - gate: the mid of the SOUL_USDT book, at the time the bot read it.
 * The exchanges quote USDT, which the bot treats as equal to USD (and to the
 * board's USDC); nothing here checks that.
 *
 * A PriceReader reads the sources one after another, each at its own pace
 * (SOURCE_PACE) and more slowly after each failure (except an answer that
 * reads well but gives no price now: a book too thin, a price too old), and
 * keeps the last good reading of each with its time. referenceOf combines
 * the fresh readings of an entry's sources into one price, or says why there
 * is none; entryPrice turns that price into the entry's own price in raw
 * USDC.
 *
 * Every request is a GET with `Accept: application/json` and
 * `User-Agent: saturn-p2p-bot-kit`, never follows a redirect, gives up after
 * PRICE_TIMEOUT_MS and reads at most PRICE_BODY_MAX_BYTES of an answer. A key
 * travels only in its header: never in a URL, a line or an error text. A
 * reader given no fetch reads nothing (every source fails "no_fetch"), so a
 * test never reaches the network by accident.
 *
 * Money is bigint: a reading in 1e-12 USD per whole SOUL (USD_DECIMALS), an
 * entry's price in raw USDC (6 decimals), rounded for the bot: a sell up, a
 * buy down.
 */
import { SafetyError, usdcToRaw, type Side } from '../src/index.js';
import { CLOCK_SKEW_MAX, USDC_DECIMALS } from '../src/pins.js';

// ── The sources ──────────────────────────────────────────────────────────────

/** The sources a `track.source` may name, in the order "average" reads them. */
export const TRACK_SOURCES = ['coinpaprika', 'coinmarketcap', 'coingecko', 'kucoin', 'gate'] as const;
/** One of the five sources. */
export type TrackSource = (typeof TRACK_SOURCES)[number];
/** `track.source` for all five sources at once. */
export const AVERAGE = 'average';
/** The keys of an entry's `track`. */
export const TRACK_KEYS = ['source', 'marginPct', 'limitPrice'] as const;
/** The exchanges among the sources: the mid of their SOUL-USDT book, at the time the bot read it. The others are aggregators, with times of their own. */
export const EXCHANGES: ReadonlySet<TrackSource> = new Set<TrackSource>(['kucoin', 'gate']);
/** The sources that take a key (PriceKeys): it is sent only as a header (KEY_HEADERS). */
export const KEYED_SOURCES: ReadonlySet<TrackSource> = new Set<TrackSource>(['coinmarketcap', 'coingecko']);
/** Other names of the sources, lowercase: a config that writes one is refused, with the name to write instead. */
export const SOURCE_ALIASES: Readonly<Record<string, TrackSource>> = Object.freeze<Record<string, TrackSource>>({
  paprika: 'coinpaprika', cmc: 'coinmarketcap', gecko: 'coingecko', gateio: 'gate', 'gate.io': 'gate'
});
/**
 * Each source's pace, in seconds: it is read again `everyS` after any attempt, and a reading counts while it is at
 * most `freshS` old (an aggregator's by its own time, an exchange's from when the bot read it). The exchanges have no
 * monthly quota and change with every order; the aggregators' free plans allow about one read every five minutes, and
 * CoinPaprika's free data can be ten minutes old by the time it changes.
 */
export const SOURCE_PACE: Readonly<Record<TrackSource, { readonly everyS: number; readonly freshS: number }>> = Object.freeze({
  coinpaprika: Object.freeze({ everyS: 300, freshS: 1200 }),
  coinmarketcap: Object.freeze({ everyS: 300, freshS: 600 }),
  coingecko: Object.freeze({ everyS: 300, freshS: 600 }),
  kucoin: Object.freeze({ everyS: 60, freshS: 120 }),
  gate: Object.freeze({ everyS: 60, freshS: 120 })
});
/**
 * With several sources, the highest fresh reading is at most this many basis points over the lowest (5%), however many
 * there are, or there is no price: no reading is ever left out, so a lagging majority never outvotes a moving exchange.
 */
export const AGREE_BPS = 500;
/** No price while the last hour's highest reference of an entry's sources is more than this many basis points over its lowest (10%), as the board pauses its own following offers. */
export const VOLATILE_BPS = 1000;
/** The window of that rule: one hour. */
export const VOLATILE_WINDOW_MS = 3_600_000;
/** One look reads for at most this long in all, so that slow sources never hold the runner's loop for long. */
export const LOOK_BUDGET_MS = 20_000;
/** One read gives up after this long: the source then fails as "network". */
export const PRICE_TIMEOUT_MS = 8_000;
/** An exchange book whose best bid and best ask are more than this many basis points of their mid apart gives no price (10%). */
export const BOOK_SPREAD_MAX_BPS = 1000;
/** An exchange read again on demand (a take waits for a fresh price) is read at most this often; such a read never lengthens the source's wait, unless it is answered 429 or refused. */
export const FORCE_GAP_MS = 10_000;
/** The largest `track.marginPct`. */
export const MARGIN_PCT_MAX = 50;
/** An answer larger than this is not read: the five sources answer in under 3 KB (CoinMarketCap's, the largest, about 2.5 KB). */
export const PRICE_BODY_MAX_BYTES = 64 * 1024;
/** After failures a source waits everyS x 2^failures seconds before its next read, at most this long (an hour), and at least as long as a 429's Retry-After asks (within the same hour). */
export const BACKOFF_MAX_S = 3600;
/**
 * An aggregator time ahead of the bot's clock by up to this much, the kit's own clock tolerance (CLOCK_SKEW_MAX, five
 * minutes), is taken as the read time, so that freshness never counts from a time ahead of the clock; further ahead,
 * the answer is unreadable. Within one reader its own time still orders it: a later answer older than it by the
 * source's own time never replaces it (own times are kept in memory only; a new reader orders by the kept time).
 */
export const FUTURE_SKEW_MS = CLOCK_SKEW_MAX * 1000;
/** A source that keeps failing the same way is named again at most this often. */
export const SAY_AGAIN_MS = 3_600_000;
/** Readings and reference prices are bigint units of 1e-12 USD per whole SOUL. */
export const USD_DECIMALS = 12;
/** The User-Agent of every price request: the kit's name, nothing about the operator (CoinGecko refuses a request without one). */
export const PRICE_USER_AGENT = 'saturn-p2p-bot-kit';

/** A read starts only with at least this much of the look's budget left (or half a read's timeout, when that is shorter). */
const READ_MIN_MS = 1_000;
/** The failures in a row counted at most: the wait stops growing long before. */
const FAILURES_MAX = 20;
/** A reference equal to the newest one kept for its sources is kept again only this long after it. */
const RECORD_GAP_MS = 30_000;
/** The points kept per source set: about one every five seconds for an hour. */
const SERIES_MAX = 720;
/** 1 USD in reading units. */
const USD_UNIT = 10n ** BigInt(USD_DECIMALS);
/** Reading units per raw USDC unit. */
const UNITS_PER_RAW_USDC = 10n ** BigInt(USD_DECIMALS - USDC_DECIMALS);

/** What each source is asked without a key. Fixed here, never taken from a config. */
const URLS: Readonly<Record<TrackSource, string>> = Object.freeze({
  coinpaprika: 'https://api.coinpaprika.com/v1/tickers/soul-phantasma',
  coinmarketcap: 'https://pro-api.coinmarketcap.com/public-api/v3/cryptocurrency/quotes/latest?id=2827',
  coingecko: 'https://api.coingecko.com/api/v3/simple/price?ids=phantasma&vs_currencies=usd&include_last_updated_at=true&precision=full',
  kucoin: 'https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=SOUL-USDT',
  gate: 'https://api.gateio.ws/api/v4/spot/tickers?currency_pair=SOUL_USDT'
});
/** coinmarketcap with a key: its keyed API (without one, its keyless public API, which CoinMarketCap calls not for production). */
const CMC_KEYED_URL = 'https://pro-api.coinmarketcap.com/v3/cryptocurrency/quotes/latest?id=2827';
/** The header that carries each keyed source's key. CoinGecko's Demo key goes to the same host as no key. */
export const KEY_HEADERS: Readonly<Partial<Record<TrackSource, string>>> = Object.freeze({ coinmarketcap: 'X-CMC_PRO_API_KEY', coingecko: 'x-cg-demo-api-key' });
/** What a key may hold: visible ASCII only, so that it can travel in a header. */
const KEY_RE = /^[\x21-\x7e]{1,512}$/;

/** The URL the bot asks `s` at, with a key (`keyed`) or without. */
export function priceUrl(s: TrackSource, keyed: boolean): string {
  return s === 'coinmarketcap' && keyed ? CMC_KEYED_URL : URLS[s];
}

// ── Types ────────────────────────────────────────────────────────────────────

/** The keys of the sources that take one (a CoinMarketCap key, a CoinGecko Demo key). */
export interface PriceKeys { coinmarketcap?: string; coingecko?: string }

/**
 * Why a read gave no price: no fetch was given; no answer (or none in time); 429; 401 or 403; another status that is
 * not 2xx; an answer that cannot be read (not JSON, another shape, too large, a time more than FUTURE_SKEW_MS ahead of
 * the bot's clock); the source does not list SOUL; an exchange book one-sided, crossed or too wide; an aggregator price
 * too old.
 */
export type FailKind = 'no_fetch' | 'network' | 'rate_limited' | 'refused' | 'http' | 'unreadable' | 'not_listed' | 'thin_book' | 'stale';
/** Every FailKind. */
export const FAIL_KINDS: readonly FailKind[] = Object.freeze(['no_fetch', 'network', 'rate_limited', 'refused', 'http', 'unreadable', 'not_listed', 'thin_book', 'stale']);

/** Each FailKind in words, for a line (stable text, no numbers). */
export const FAIL_WORDS: Readonly<Record<FailKind, string>> = Object.freeze({
  no_fetch: 'this bot was given no fetch to read prices with',
  network: 'it does not answer, or not in time',
  rate_limited: 'it allows no more reads for now, and the bot waits as long as it asks',
  refused: 'it refuses the bot\'s reads (the key, or reads from this address)',
  http: 'it answers with an error',
  unreadable: 'its answer cannot be read as its price',
  not_listed: 'it does not list SOUL',
  thin_book: 'its SOUL-USDT book is one-sided, crossed, or too far apart to price',
  stale: 'its newest SOUL price is too old'
});
/** Each FailKind in a few words, for the reason there is no price. */
const FAIL_SHORT: Readonly<Record<FailKind, string>> = Object.freeze({
  no_fetch: 'no fetch', network: 'no answer', rate_limited: 'rate limited', refused: 'refused', http: 'an error answer',
  unreadable: 'an unreadable answer', not_listed: 'SOUL not listed', thin_book: 'book too thin', stale: 'price too old'
});

/** What a reader keeps of one source, as plain JSON (kept across sessions through a FeedStore). */
export interface SourceState {
  /** The last good reading: 1e-12 USD per whole SOUL, as decimal integer text; null before the first. */
  usd: string | null;
  /** Its time (ms): an aggregator's own time, or the read time when its own is ahead of the clock; an exchange's read time. */
  at: number | null;
  /** When the bot read it (ms). */
  readAt: number | null;
  /** The last attempt, good or not (ms). */
  triedAt: number | null;
  /** The next read is due then (ms): the pace, and the wait after failures. */
  nextAt: number;
  /** Failures in a row that lengthen the wait: an answer that reads well (a book too thin, a price too old) sets it back to 0, and a forced read counts only a 429 or a refusal. */
  failures: number;
  /** The current failure (null when the last attempt gave a fresh price): since when, and when a line last named it. */
  failing: { kind: FailKind; since: number; saidAt: number } | null;
  /** Whether the last attempt, good or failed, sent a key (one that KEY_RE refuses is never sent). Never the key itself; a state kept without it reads as false. */
  keyed: boolean;
}

/** All a reader keeps: each source's state, and each source set's recent references (`series`, key: the sorted names joined by ","; points: [ms, 1e-12 USD as text]). */
export interface FeedState { v: 1; sources: Partial<Record<TrackSource, SourceState>>; series: Record<string, Array<[number, string]>> }

/** Where a reader keeps its FeedState across sessions. Synchronous; a reader catches what either call throws. */
export interface FeedStore { load(): FeedState | null; save(s: FeedState): void }

/** An entry's `track`, checked (parseTrack). Plain JSON: a host fingerprints and keeps the config that holds it. */
export interface TrackSettings {
  /** As written: a name, "average", or a list of names. */
  source: string | string[];
  /** The sources it reads, in the order written ("average": all five). */
  sources: TrackSource[];
  /** The margin in percent, as written: a sell lists this much over the reference, a buy this much under it. */
  marginPct: number;
  /** The same in basis points. */
  marginBps: number;
  /** USDC per SOUL, as written: the lowest price of a sell, the highest of a buy. */
  limitPrice: string;
}

/** An entry's reference price now: 1e-12 USD per whole SOUL, from the fresh readings of `used`. */
export interface Reference {
  usd: bigint;
  /** The sources whose fresh readings make it, in the entry's order. */
  used: TrackSource[];
  /** How far apart those readings are: (highest - lowest) / lowest, in basis points (0 for one). */
  spreadBps: number;
  /** The newest read time among the exchanges used, else among all used (ms). */
  freshAt: number;
}

/** Why an entry has no price now: `why` is a short clause that names the sources and what is wrong with them. */
export type NoPrice = { why: string; kind: 'stale' | 'too_few' | 'no_exchange' | 'disagree' | 'volatile' | 'zero' };

/** Whether referenceOf gave no price. */
export function isNoPrice(r: Reference | NoPrice): r is NoPrice {
  return 'why' in r;
}

// ── Reading one answer ───────────────────────────────────────────────────────

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Decimal text ("0.00286") as reading units, more than 12 decimals cut off; null unless it is plain decimal text. */
const DECIMAL = /^(\d{1,20})(?:\.(\d{1,40}))?$/;
function unitsOf(text: string): bigint | null {
  const m = DECIMAL.exec(text);
  if (!m) return null;
  return BigInt(m[1]!) * USD_UNIT + BigInt((m[2] ?? '').slice(0, USD_DECIMALS).padEnd(USD_DECIMALS, '0'));
}

/** A JSON number price as reading units (through toFixed(12)): finite and more than 0, else null. */
function usdOfNumber(x: unknown): bigint | null {
  if (typeof x !== 'number' || !Number.isFinite(x) || x <= 0 || x >= 1e15) return null;
  const u = unitsOf(x.toFixed(USD_DECIMALS));
  return u !== null && u > 0n ? u : null;
}

/** An ISO-8601 UTC time ("2026-12-05T13:42:05Z", with or without a fraction) in ms, or null. */
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
function isoMs(v: unknown): number | null {
  if (typeof v !== 'string' || !ISO_UTC.test(v)) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}

/** One side of a book as reading units: 'none' when it is empty, 'bad' when it is not decimal text. */
function bookSide(v: unknown): bigint | 'none' | 'bad' {
  if (v === null || v === undefined || v === '') return 'none';
  if (typeof v !== 'string') return 'bad';
  return unitsOf(v) ?? 'bad';
}

/** The mid of a book's best bid and best ask, or why there is none. */
function midOf(bidText: unknown, askText: unknown): bigint | FailKind {
  const bid = bookSide(bidText), ask = bookSide(askText);
  if (bid === 'bad' || ask === 'bad') return 'unreadable';
  if (bid === 'none' || ask === 'none' || bid <= 0n || ask <= 0n || bid >= ask) return 'thin_book';
  const mid = (bid + ask) / 2n;
  return (ask - bid) * 10_000n > mid * BigInt(BOOK_SPREAD_MAX_BPS) ? 'thin_book' : mid;
}

type Parsed = { usd: bigint; at: number } | FailKind;

/** Each source's answer read, with its shape and the coin's identity checked; `readAt` is an exchange's time. */
const PARSERS: Readonly<Record<TrackSource, (body: unknown, readAt: number) => Parsed>> = Object.freeze({
  // {"id": "soul-phantasma", "last_updated": "…Z", "quotes": {"USD": {"price": 0.00286…}}}; an unknown id is a 404.
  coinpaprika: (b: unknown): Parsed => {
    if (!isObj(b)) return 'unreadable';
    if (b.id !== 'soul-phantasma') return 'not_listed';
    const quotes = b.quotes;
    const q = isObj(quotes) ? quotes.USD : undefined;
    const usd = isObj(q) ? usdOfNumber(q.price) : null;
    const at = isoMs(b.last_updated);
    return usd === null || at === null ? 'unreadable' : { usd, at };
  },
  // v3: {"data": [{"id": 2827, "quote": [{"id": 2781, "symbol": "USD", "price": …, "last_updated": "…Z"}]}], "status": {"error_code": "0"}}.
  coinmarketcap: (b: unknown): Parsed => {
    if (!isObj(b) || !isObj(b.status) || b.status.error_code !== '0' || !Array.isArray(b.data)) return 'unreadable';
    const coin: unknown = b.data.find((d: unknown) => isObj(d) && d.id === 2827);
    if (!isObj(coin)) return 'not_listed';
    if (!Array.isArray(coin.quote)) return 'unreadable';
    const q: unknown = coin.quote.find((x: unknown) => isObj(x) && x.symbol === 'USD' && x.id === 2781);
    if (!isObj(q)) return 'unreadable';
    const usd = usdOfNumber(q.price);
    const at = isoMs(q.last_updated);
    return usd === null || at === null ? 'unreadable' : { usd, at };
  },
  // {"phantasma": {"usd": 0.00286…, "last_updated_at": <unix s>}}; {} for an id it does not know.
  coingecko: (b: unknown): Parsed => {
    if (!isObj(b)) return 'unreadable';
    if (!Object.hasOwn(b, 'phantasma')) return 'not_listed';
    const p = b.phantasma;
    if (!isObj(p)) return 'unreadable';
    const usd = usdOfNumber(p.usd);
    const s = p.last_updated_at;
    const at = typeof s === 'number' && Number.isSafeInteger(s) && s > 0 ? s * 1000 : null;
    return usd === null || at === null ? 'unreadable' : { usd, at };
  },
  // {"code": "200000", "data": {"bestBid": "0.0028", "bestAsk": "0.00292", …}}; data null for a symbol it does not list.
  kucoin: (b: unknown, readAt: number): Parsed => {
    if (!isObj(b) || b.code !== '200000' || !Object.hasOwn(b, 'data')) return 'unreadable';
    if (b.data === null) return 'not_listed';
    if (!isObj(b.data)) return 'unreadable';
    const mid = midOf(b.data.bestBid, b.data.bestAsk);
    return typeof mid === 'string' ? mid : { usd: mid, at: readAt };
  },
  // [{"currency_pair": "SOUL_USDT", "highest_bid": "0.002953", "lowest_ask": "0.00296", …}]; a pair it does not list is a 400.
  gate: (b: unknown, readAt: number): Parsed => {
    if (!Array.isArray(b)) return 'unreadable';
    const t: unknown = b.find((x: unknown) => isObj(x) && x.currency_pair === 'SOUL_USDT');
    if (!isObj(t)) return 'not_listed';
    const mid = midOf(t.highest_bid, t.lowest_ask);
    return typeof mid === 'string' ? mid : { usd: mid, at: readAt };
  }
});

/** An answer's body as text, or null when it is larger than `max` bytes (the rest is not read). */
async function bodyOf(res: Response, max: number): Promise<string | null> {
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > max) {
    void res.body?.cancel().catch(() => undefined);
    return null;
  }
  const stream = res.body;
  if (!stream) {
    const text = typeof res.text === 'function' ? await res.text() : '';
    return new TextEncoder().encode(text).byteLength > max ? null : text;
  }
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const part = value as Uint8Array;
    size += part.byteLength;
    if (size > max) {
      void reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(part);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.byteLength;
  }
  return new TextDecoder().decode(all);
}

/** A 429's Retry-After in whole seconds, or null (a date, or nothing). */
function retryAfterOf(v: string | null): number | null {
  return v !== null && /^\d{1,9}$/.test(v.trim()) ? Number(v.trim()) : null;
}

/** Whether `p` settles within `ms` and before `signal` aborts. */
function settledWithin(p: Promise<unknown>, ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let over = false;
    const end = (v: boolean) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      resolve(v);
    };
    const aborted = () => end(false);
    const timer = setTimeout(() => end(false), Math.max(0, ms));
    signal?.addEventListener('abort', aborted, { once: true });
    if (signal?.aborted) end(false);
    p.then(() => end(true), () => end(true));
  });
}

/**
 * What one read learned: a reading (`at`: its time, never after the read time; `ownAt`: its time as the source gave it,
 * which orders answers), a failure, or nothing (the look stopped it: its signal, or its budget); `keyed`: whether the
 * read sent a key.
 */
type Outcome = { ok: true; usd: bigint; at: number; ownAt: number; readAt: number; keyed: boolean } | { ok: false; kind: FailKind; retryAfterS: number | null; keyed: boolean } | { ok: null };

// ── The kept state ───────────────────────────────────────────────────────────

const RAW_TEXT = /^[1-9]\d{0,39}$/;
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isTimeOrNull = (v: unknown): v is number | null => v === null || isTime(v);

/** A kept SourceState, checked; null when it is not one (it is then dropped, and the source starts afresh). One kept without `keyed` (before it was kept) has it false. */
function sourceStateOf(v: unknown): SourceState | null {
  if (!isObj(v)) return null;
  const { usd, at, readAt, triedAt, nextAt, failures, failing, keyed } = v;
  if (!(usd === null || (typeof usd === 'string' && RAW_TEXT.test(usd)))) return null;
  if (!isTimeOrNull(at) || !isTimeOrNull(readAt) || !isTimeOrNull(triedAt) || !isTime(nextAt)) return null;
  if ((usd === null) !== (at === null) || (usd === null) !== (readAt === null)) return null;
  if (typeof failures !== 'number' || !Number.isInteger(failures) || failures < 0 || failures > FAILURES_MAX) return null;
  if (keyed !== undefined && typeof keyed !== 'boolean') return null;
  let f: SourceState['failing'] = null;
  if (failing !== null) {
    if (!isObj(failing) || !FAIL_KINDS.includes(failing.kind as FailKind) || !isTime(failing.since) || !isTime(failing.saidAt)) return null;
    f = { kind: failing.kind as FailKind, since: failing.since, saidAt: failing.saidAt };
  }
  return { usd, at, readAt, triedAt, nextAt, failures, failing: f, keyed: keyed === true };
}

const copyState = (s: SourceState): SourceState => ({ ...s, failing: s.failing ? { ...s.failing } : null });

/** Whether `key` names a source set: known names joined by ",". */
const seriesKeyOk = (key: unknown): key is string => typeof key === 'string'
  && key.split(',').every((n) => (TRACK_SOURCES as readonly string[]).includes(n));

const isPoint = (p: unknown): p is [number, string] => Array.isArray(p) && p.length === 2 && isTime(p[0]) && typeof p[1] === 'string' && RAW_TEXT.test(p[1]);

// ── The reader ───────────────────────────────────────────────────────────────

/**
 * Reads the sources and keeps what they said. One per process (runBot) or per
 * host (one Fleet instance, for all of its bots): each source is then read
 * once per pace for all of them. Its clock (`now`) is the runner's.
 */
export class PriceReader {
  /** The clock of every time kept here, and of each look's budget (ms). */
  readonly now: () => number;
  readonly #fetch: typeof fetch | null;
  readonly #keys = new Map<TrackSource, string>();
  readonly #store: FeedStore | null;
  readonly #timeoutMs: number;
  readonly #budgetMs: number;
  readonly #sources = new Map<TrackSource, SourceState>();
  /**
   * Each kept reading's own time, as its source gave it: an aggregator's can be up to FUTURE_SKEW_MS ahead of the bot's
   * clock, where the kept `at` is the read time. A later answer replaces the kept reading only when its own time is not
   * older than this. In memory only, never saved: without it (a new reader), the kept `at` orders answers.
   */
  readonly #ownAt = new Map<TrackSource, number>();
  readonly #series = new Map<string, Array<[number, string]>>();
  /** Where each line goes as it is made, when a host gave one (look() then returns none). */
  readonly #onLine: ((s: TrackSource, line: string) => void) | null;
  /** The end of the last read asked for: one read at a time for the whole reader, even with several looks at once (several bots of one host). */
  #turn: Promise<void> = Promise.resolve();

  /**
   * `fetch`: the only way out (none: nothing is ever read). `keys`: trimmed; an empty one is none. `store`: loaded
   * now, saved after every read. `timeoutMs` and `budgetMs` replace PRICE_TIMEOUT_MS and LOOK_BUDGET_MS (tests).
   * `onLine`: each line a look makes goes there as it is made, with the source it names, in the order made (and
   * look() returns none), so that a host can say it to every bot that reads that source; a throw from it is caught.
   */
  constructor(o: { fetch?: typeof fetch; keys?: PriceKeys; now: () => number; store?: FeedStore; timeoutMs?: number; budgetMs?: number; onLine?: (s: TrackSource, line: string) => void }) {
    this.now = typeof o.now === 'function' ? o.now : Date.now;
    this.#fetch = typeof o.fetch === 'function' ? o.fetch : null;
    this.#onLine = typeof o.onLine === 'function' ? o.onLine : null;
    for (const s of KEYED_SOURCES) {
      const k = o.keys?.[s as keyof PriceKeys];
      if (typeof k === 'string' && k.trim()) this.#keys.set(s, k.trim());
    }
    const positive = (v: unknown, dflt: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : dflt);
    this.#timeoutMs = positive(o.timeoutMs, PRICE_TIMEOUT_MS);
    this.#budgetMs = positive(o.budgetMs, LOOK_BUDGET_MS);
    this.#store = o.store ?? null;
    if (this.#store) {
      try {
        this.#adopt(this.#store.load());
      } catch {
        // A store that cannot be read: the reader starts afresh.
      }
    }
  }

  /**
   * Read the due ones of `sources` one after another; `force`: exchange sources read again now (at most every 10 s).
   * Never throws; stops between reads when signal aborts or stop() is true; whole look at most LOOK_BUDGET_MS.
   * Returns the lines to say (state changes only, stable text, no numbers; a still-failing source again hourly), or
   * none when the reader has onLine (each line went there as it was made).
   * A forced exchange is not read while it asks the bot to wait (rate_limited, refused) or cannot help (not_listed,
   * no_fetch); an aggregator is never forced. A forced read that fails never lengthens the wait (only a 429 or a
   * refusal counts, and even then never shortens it). Several looks at once share one turn: one read at a time in all.
   */
  async look(sources: readonly TrackSource[], o: { signal?: AbortSignal; force?: readonly TrackSource[]; stop?: () => boolean } = {}): Promise<string[]> {
    const lines: string[] = [];
    try {
      const start = this.now();
      const forced = new Set<TrackSource>((o.force ?? []).filter((s) => EXCHANGES.has(s)));
      const nextAt = (s: TrackSource) => this.#sources.get(s)?.nextAt ?? 0;
      // Forced reads first (a take waits on them), then the longest due: a look cut short by its budget reads the rest first next time.
      const list = TRACK_SOURCES.filter((s) => sources.includes(s) || forced.has(s))
        .sort((a, b) => Number(forced.has(b)) - Number(forced.has(a)) || nextAt(a) - nextAt(b) || TRACK_SOURCES.indexOf(a) - TRACK_SOURCES.indexOf(b));
      const minLeft = Math.min(READ_MIN_MS, this.#timeoutMs / 2);
      const left = () => this.#budgetMs - (this.now() - start);
      const goOn = () => !(o.signal?.aborted || o.stop?.()) && left() >= minLeft;
      for (const s of list) {
        if (!goOn()) break;
        if (!this.#due(s, forced.has(s))) continue;
        // Wait for the read before this one (another look's) to end; this one's turn ends once that one has.
        const before = this.#turn;
        let release!: () => void;
        this.#turn = new Promise<void>((r) => { release = r; });
        try {
          if (!(await settledWithin(before, left(), o.signal)) || !goOn()) break;
          if (!this.#due(s, forced.has(s))) continue; // the other look read it meanwhile
          // Only a forced read comes before the source's next read is due.
          const early = this.now() < (this.#sources.get(s)?.nextAt ?? 0);
          const said = await this.#readOne(s, Math.min(this.#timeoutMs, left()), o.signal, early);
          if (said === 'stopped') break;
          if (said) this.#said(s, said, lines);
        } finally {
          void before.then(release, release);
        }
      }
    } catch {
      // A look never throws: what it could not read is read at a later look.
    }
    return lines;
  }

  /** What the reader keeps of `s` (a copy), or null before its first read. */
  state(s: TrackSource): SourceState | null {
    const st = this.#sources.get(s);
    return st ? copyState(st) : null;
  }

  /** Whether a key is set for `s` (only coinmarketcap and coingecko take one). */
  keyed(s: TrackSource): boolean {
    return this.#keys.has(s);
  }

  /** Whether a key is set for `s` that a read can send: one that KEY_RE accepts (any other is never sent, and the source fails as refused). */
  keySendable(s: TrackSource): boolean {
    const key = this.#keys.get(s);
    return key !== undefined && KEY_RE.test(key);
  }

  /** Keep a combined price of a source set (key = sorted names joined by ",") for the hour's range. */
  record(key: string, at: number, usd: bigint): void {
    if (!seriesKeyOk(key) || typeof usd !== 'bigint' || usd <= 0n || !isTime(at)) return;
    const cut = Math.max(at, this.now()) - VOLATILE_WINDOW_MS;
    const points = (this.#series.get(key) ?? []).filter((p) => p[0] >= cut);
    const last = points[points.length - 1];
    const text = usd.toString();
    if (last && last[1] === text && at >= last[0] && at - last[0] < RECORD_GAP_MS) {
      this.#series.set(key, points);
      return;
    }
    points.push([at, text]);
    this.#series.set(key, points.slice(-SERIES_MAX));
    this.#save();
  }

  /** The lowest and highest price kept for `key` over the last hour (by this.now()), and how many points; null when none. */
  range(key: string): { low: bigint; high: bigint; points: number } | null {
    const cut = this.now() - VOLATILE_WINDOW_MS;
    const points = (this.#series.get(key) ?? []).filter((p) => p[0] >= cut);
    if (!points.length) return null;
    let low = BigInt(points[0]![1]);
    let high = low;
    for (const [, text] of points) {
      const v = BigInt(text);
      if (v < low) low = v;
      if (v > high) high = v;
    }
    return { low, high, points: points.length };
  }

  /** Whether `s` is read in this look: due by its pace, or forced (an exchange not read for FORCE_GAP_MS that is not asking the bot to wait). */
  #due(s: TrackSource, forced: boolean): boolean {
    const st = this.#sources.get(s);
    if (!st) return true;
    const now = this.now();
    if (now >= st.nextAt) return true;
    if (!forced || st.triedAt === null) return false;
    const k = st.failing?.kind;
    if (k === 'rate_limited' || k === 'refused' || k === 'no_fetch' || k === 'not_listed') return false;
    return now - st.triedAt >= FORCE_GAP_MS;
  }

  /** A line a read made about `s`: to the host's onLine (a throw from it caught), else into the look's `lines`. */
  #said(s: TrackSource, line: string, lines: string[]): void {
    if (!this.#onLine) {
      lines.push(line);
      return;
    }
    try {
      this.#onLine(s, line);
    } catch {
      // The host's own failure: the look goes on.
    }
  }

  /** Read `s` once and keep what it said (`early`: before its next read was due): what to say about it (or null), or 'stopped' (nothing learned, nothing kept). */
  async #readOne(s: TrackSource, timeoutMs: number, signal: AbortSignal | undefined, early: boolean): Promise<string | null | 'stopped'> {
    const triedAt = this.now();
    const r = await this.#read(s, timeoutMs, signal);
    if (r.ok === null) return 'stopped';
    const said = this.#apply(s, r, triedAt, early);
    this.#save();
    return said;
  }

  /** One request to `s`, never thrown: its reading, or why there is none, and whether it sent a key. */
  async #read(s: TrackSource, timeoutMs: number, signal: AbortSignal | undefined): Promise<Outcome> {
    let keyed = false;
    const fail = (kind: FailKind, retryAfterS: number | null = null): Outcome => ({ ok: false, kind, retryAfterS, keyed });
    const f = this.#fetch;
    if (!f) return fail('no_fetch');
    const key = this.#keys.get(s);
    // A key that a header cannot carry is never sent (fetch would refuse it, and its error could hold the key).
    if (key !== undefined && !KEY_RE.test(key)) return fail('refused');
    const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': PRICE_USER_AGENT };
    const header = KEY_HEADERS[s];
    if (key !== undefined && header) {
      headers[header] = key;
      keyed = true;
    }
    const url = priceUrl(s, key !== undefined);
    if (signal?.aborted) return { ok: null };
    const ctl = new AbortController();
    let timedOut = false;
    const stop = () => ctl.abort();
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    let res: Response;
    let text: string | null = null;
    try {
      res = await f(url, { method: 'GET', headers, redirect: 'error', signal: ctl.signal });
      if (res.status >= 200 && res.status < 300 && !res.redirected) text = await bodyOf(res, PRICE_BODY_MAX_BYTES);
      else void res.body?.cancel().catch(() => undefined);
    } catch {
      if (signal?.aborted) return { ok: null };
      // A read the look's budget cut short is not the source's failure: it is read first at the next look.
      if (timedOut && timeoutMs < this.#timeoutMs) return { ok: null };
      return fail('network');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    }
    if (res.status === 429) return fail('rate_limited', retryAfterOf(res.headers.get('retry-after')));
    if (res.status === 401 || res.status === 403) return fail('refused');
    if (res.status < 200 || res.status >= 300) return fail('http');
    // An answer that followed a redirect comes from a host the bot did not ask (a fetch that ignored redirect: 'error').
    if (res.redirected || text === null) return fail('unreadable');
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return fail('unreadable');
    }
    const readAt = this.now();
    const p = PARSERS[s](body, readAt);
    if (typeof p === 'string') return fail(p);
    // A time ahead of the bot's clock (by no more than the kit allows a clock to be off) is taken as the read time;
    // the answer is still ordered by its own time (ownAt).
    if (p.at - readAt > FUTURE_SKEW_MS) return fail('unreadable');
    return { ok: true, usd: p.usd, at: Math.min(p.at, readAt), ownAt: p.at, readAt, keyed };
  }

  /**
   * Keep what a read said about `s`; returns what a change of its state says (or null when nothing changed).
   * `early`: the read came before the source's next read was due (only a forced read can). A fresh price sets the
   * pace from this read. An answer that reads well but gives no price now (thin_book, stale) sets the failures to 0
   * and, unless early, the pace from this read. Any other failure doubles the wait; an early one leaves the failures
   * and the wait as they were, unless it is rate_limited or refused, which count and may only lengthen the wait.
   * Whatever the read, its time and whether it sent a key are kept, and a failure is the source's current one.
   */
  #apply(s: TrackSource, r: Exclude<Outcome, { ok: null }>, triedAt: number, early: boolean): string | null {
    const now = this.now();
    const pace = SOURCE_PACE[s];
    const st: SourceState = this.#sources.get(s) ?? { usd: null, at: null, readAt: null, triedAt: null, nextAt: 0, failures: 0, failing: null, keyed: false };
    this.#sources.set(s, st);
    st.triedAt = triedAt;
    st.keyed = r.keyed;
    let kind: FailKind | null = null;
    let retryAfterS: number | null = null;
    if (r.ok) {
      // Never back in time, by the sources' own times: an older answer (a cache's copy) leaves a newer reading as it
      // is, even one kept at its read time because its own time was ahead of the bot's clock.
      const keptOwn = this.#ownAt.get(s) ?? st.at;
      if (keptOwn === null || r.ownAt >= keptOwn) {
        st.usd = r.usd.toString();
        st.at = r.at;
        st.readAt = r.readAt;
        this.#ownAt.set(s, r.ownAt);
      }
      if (now - st.at! > pace.freshS * 1000) kind = 'stale';
    } else {
      kind = r.kind;
      retryAfterS = r.retryAfterS;
    }
    if (kind === null) {
      const said = st.failing ? `The SOUL price from ${s} is read again.` : null;
      st.failing = null;
      st.failures = 0;
      st.nextAt = triedAt + pace.everyS * 1000;
      return said;
    }
    if (kind === 'thin_book' || kind === 'stale') {
      // The source answered (a readable 2xx), and its pace fits its quota: it is read again at its pace, not after a growing wait.
      st.failures = 0;
      if (!early) st.nextAt = triedAt + pace.everyS * 1000;
    } else if (!early || kind === 'rate_limited' || kind === 'refused') {
      st.failures = Math.min(st.failures + 1, FAILURES_MAX);
      let waitS = Math.min(pace.everyS * 2 ** st.failures, BACKOFF_MAX_S);
      if (retryAfterS !== null) waitS = Math.max(waitS, Math.min(retryAfterS, BACKOFF_MAX_S));
      const until = triedAt + waitS * 1000;
      // A forced read never shortens a wait.
      st.nextAt = early ? Math.max(st.nextAt, until) : until;
    }
    if (!st.failing || st.failing.kind !== kind) {
      st.failing = { kind, since: st.failing?.since ?? now, saidAt: now };
      return `No SOUL price from ${s} now: ${FAIL_WORDS[kind]} (${kind}).`;
    }
    if (now - st.failing.saidAt >= SAY_AGAIN_MS) {
      st.failing.saidAt = now;
      return `Still no SOUL price from ${s}: ${FAIL_WORDS[kind]} (${kind}).`;
    }
    return null;
  }

  /** Take in a kept FeedState: what checks is kept, the rest dropped. */
  #adopt(v: unknown): void {
    if (!isObj(v) || v.v !== 1) return;
    const sources = v.sources;
    if (isObj(sources)) {
      for (const s of TRACK_SOURCES) {
        const st = Object.hasOwn(sources, s) ? sourceStateOf(sources[s]) : null;
        if (st) this.#sources.set(s, st);
      }
    }
    const series = v.series;
    if (isObj(series)) {
      for (const [key, points] of Object.entries(series)) {
        if (!seriesKeyOk(key) || !Array.isArray(points)) continue;
        const kept = points.filter(isPoint).map((p): [number, string] => [p[0], p[1]]);
        if (kept.length) this.#series.set(key, kept.slice(-SERIES_MAX));
      }
    }
  }

  /** Save the state through the store, if any; a store that cannot write changes nothing here (the state stays in memory). */
  #save(): void {
    if (!this.#store) return;
    try {
      this.#store.save(this.#snapshot());
    } catch {
      // Kept in memory for this reader; the next save tries again.
    }
  }

  /** A copy of the state as plain JSON, with the series of the last hour only. */
  #snapshot(): FeedState {
    const sources: Partial<Record<TrackSource, SourceState>> = {};
    for (const [s, st] of this.#sources) sources[s] = copyState(st);
    const series: Record<string, Array<[number, string]>> = {};
    const cut = this.now() - VOLATILE_WINDOW_MS;
    for (const [key, points] of [...this.#series]) {
      const kept = points.filter((p) => p[0] >= cut);
      if (kept.length) series[key] = kept.map((p): [number, string] => [p[0], p[1]]);
      else this.#series.delete(key);
    }
    return { v: 1, sources, series };
  }
}

// ── The reference price of an entry ──────────────────────────────────────────

/** A fresh reading of `s` now, or null: within its freshS, and not from a book now too thin or a source that no longer lists SOUL. */
function freshOf(s: TrackSource, st: SourceState | null, now: number): { usd: bigint; readAt: number } | null {
  if (!st || st.usd === null || st.at === null || st.readAt === null) return null;
  if (st.failing && (st.failing.kind === 'thin_book' || st.failing.kind === 'not_listed')) return null;
  if (now - st.at > SOURCE_PACE[s].freshS * 1000) return null;
  return { usd: BigInt(st.usd), readAt: st.readAt };
}

/** Why `st` has no fresh reading, in a few words. */
function missReason(st: SourceState | null): string {
  if (st?.failing) return FAIL_SHORT[st.failing.kind];
  return st && st.usd !== null ? 'price too old' : 'not read yet';
}

/** Names in words: "kucoin", "kucoin and gate", "kucoin, gate and coingecko". */
export function sourceWords(names: readonly string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

const cmp = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The entry's reference price now, from the fresh readings among t.sources
 * (freshness per source), or why there is none. One source: its reading.
 * Several: at least two fresh, and at least one of them an exchange when
 * t.sources holds one; the highest fresh reading at most AGREE_BPS over the
 * lowest, however many there are (none is ever left out: there is no price
 * instead); their mean. Then the hour's range of the source set's
 * references: more than VOLATILE_BPS apart, no price.
 */
export function referenceOf(t: TrackSettings, reader: PriceReader): Reference | NoPrice {
  const now = reader.now();
  const fresh: Array<{ s: TrackSource; usd: bigint; readAt: number }> = [];
  const missing: Array<{ s: TrackSource; why: string }> = [];
  for (const s of t.sources) {
    const st = reader.state(s);
    const f = freshOf(s, st, now);
    if (f) fresh.push({ s, ...f });
    else missing.push({ s, why: missReason(st) });
  }
  const named = (list: ReadonlyArray<{ s: TrackSource; why: string }>) => list.map((m) => `${m.s} (${m.why})`).join(', ');
  const several = t.sources.length > 1;
  if (!fresh.length && !several) return { kind: 'stale', why: `no fresh SOUL price from ${named(missing) || 'any source'}` };
  if (several && fresh.length < 2) return { kind: 'too_few', why: `fewer than two of its sources give a fresh SOUL price: ${named(missing)}` };
  if (several && t.sources.some((s) => EXCHANGES.has(s)) && !fresh.some((f) => EXCHANGES.has(f.s))) {
    return { kind: 'no_exchange', why: `no fresh SOUL price from its exchanges: ${named(missing.filter((m) => EXCHANGES.has(m.s)))}` };
  }
  const sorted = fresh.map((f) => f.usd).sort(cmp);
  const n = sorted.length;
  // The lowest and the highest fresh reading, each the first in the entry's order on a tie.
  let low = fresh[0]!;
  let high = fresh[0]!;
  for (const f of fresh) {
    if (f.usd < low.usd) low = f;
    if (f.usd > high.usd) high = f;
  }
  if (high.usd * 10_000n > low.usd * BigInt(10_000 + AGREE_BPS)) {
    return { kind: 'disagree', why: `its sources disagree: ${low.s} and ${high.s} are more than ${AGREE_BPS / 100}% apart` };
  }
  const usd = sorted.reduce((a, b) => a + b, 0n) / BigInt(n);
  if (usd <= 0n) return { kind: 'zero', why: 'the SOUL price reads as zero' };
  const key = [...t.sources].sort().join(',');
  reader.record(key, now, usd);
  const r = reader.range(key);
  if (r && r.high * 10_000n > r.low * BigInt(10_000 + VOLATILE_BPS)) {
    return { kind: 'volatile', why: `SOUL moved more than ${VOLATILE_BPS / 100}% within the last hour on ${several ? 'its sources' : t.sources[0]}` };
  }
  const exchanges = fresh.filter((f) => EXCHANGES.has(f.s));
  const freshAt = Math.max(...(exchanges.length ? exchanges : fresh).map((f) => f.readAt));
  const spreadBps = Number(((sorted[n - 1]! - sorted[0]!) * 10_000n) / sorted[0]!);
  return { usd, used: fresh.map((f) => f.s), spreadBps, freshAt };
}

/**
 * The entry's price in raw USDC for `ref`: a sell at ref x (1 + margin)
 * rounded up, a buy at ref x (1 - margin) rounded down, then held at
 * limitPrice (a sell never under it, a buy never over it; `clamped` says it
 * was). null when that is 0, or the settings are not ones parseTrack gives.
 */
export function entryPrice(side: Side, t: TrackSettings, ref: Reference): { raw: bigint; clamped: boolean } | null {
  let limit: bigint;
  try {
    limit = usdcToRaw(t.limitPrice, 'limitPrice');
  } catch {
    return null;
  }
  if (typeof ref.usd !== 'bigint' || ref.usd <= 0n) return null;
  if (!Number.isInteger(t.marginBps) || t.marginBps < 0 || t.marginBps > MARGIN_PCT_MAX * 100) return null;
  const den = 10_000n * UNITS_PER_RAW_USDC;
  const scaled = ref.usd * BigInt(side === 'sell' ? 10_000 + t.marginBps : 10_000 - t.marginBps);
  let raw = side === 'sell' ? (scaled + den - 1n) / den : scaled / den;
  let clamped = false;
  if (side === 'sell' ? raw < limit : raw > limit) {
    raw = limit;
    clamped = true;
  }
  return raw > 0n ? { raw, clamped } : null;
}

// ── The config ───────────────────────────────────────────────────────────────

const configError = (text: string) => new SafetyError('BAD_CONFIG', text);
const quoted = (v: unknown) => JSON.stringify(v);

/** A source name of a config, checked: a known alias, or a known name in other letters, is refused with the name to write. */
function sourceNameOf(x: unknown, at: string, alone: boolean): TrackSource {
  if (typeof x !== 'string') throw configError(`${at} is a source name, as text (${TRACK_SOURCES.join(', ')}).`);
  if ((TRACK_SOURCES as readonly string[]).includes(x)) return x as TrackSource;
  const low = x.trim().toLowerCase();
  const known = (TRACK_SOURCES as readonly string[]).includes(low) || low === AVERAGE ? low : Object.hasOwn(SOURCE_ALIASES, low) ? SOURCE_ALIASES[low] : undefined;
  if (known === AVERAGE && !alone) throw configError(`${at} ${quoted(x)} stands alone, for all five sources: a list names the sources themselves.`);
  if (known !== undefined) throw configError(`${at} ${quoted(x)} is written ${quoted(known)}.`);
  throw configError(`${at} ${quoted(x)} is not a price source here: write one of ${TRACK_SOURCES.join(', ')}${alone ? `, or "${AVERAGE}" for all five` : ''}.`);
}

/** `track.source`: one name, "average", or a list of two to five distinct names. */
function sourcesOf(v: unknown, at: string): { source: string | string[]; sources: TrackSource[] } {
  if (typeof v === 'string') return { source: v, sources: v === AVERAGE ? [...TRACK_SOURCES] : [sourceNameOf(v, at, true)] };
  if (!Array.isArray(v)) {
    throw configError(`${at} is one of ${TRACK_SOURCES.join(', ')}, "${AVERAGE}" (all five), or a list of two to five of them, such as ["kucoin", "gate", "coingecko"].`);
  }
  if (v.length < 2 || v.length > TRACK_SOURCES.length) {
    throw configError(`${at} lists two to five sources (one alone is written as text, such as "kucoin"; all five as "${AVERAGE}").`);
  }
  const sources: TrackSource[] = [];
  v.forEach((x: unknown, i: number) => {
    const s = sourceNameOf(x, `${at}[${i}]`, false);
    if (sources.includes(s)) throw configError(`${at} names ${quoted(s)} twice.`);
    sources.push(s);
  });
  return { source: [...sources], sources };
}

/** `track.marginPct`: a number from 0 to MARGIN_PCT_MAX with at most two decimals, written without a sign. */
function marginOf(v: unknown, at: string, side: Side | undefined): { marginPct: number; marginBps: number } {
  const example = `a sell lists 4% over the SOUL price, a buy 4% under it`;
  if (v === undefined || v === null) throw configError(`${at} is required: a percent from 0 to ${MARGIN_PCT_MAX} (4: ${example}).`);
  if (typeof v !== 'number' || !Number.isFinite(v)) throw configError(`${at} is a number such as 4, not text: a percent from 0 to ${MARGIN_PCT_MAX}, with at most two decimals.`);
  if (v < 0) {
    const n = String(-v);
    const words = side === 'buy' ? `a buy lists ${n}% under the price` : side === 'sell' ? `a sell lists ${n}% over the price` : `a sell lists ${n}% over the price, a buy ${n}% under it`;
    throw configError(`${at} has no sign: write ${n} (${words}).`);
  }
  const bps = Math.round(v * 100) || 0;
  if (Math.abs(v * 100 - bps) >= 1e-6) throw configError(`${at} has at most two decimals, such as 2.55 (${v} has more).`);
  if (bps > MARGIN_PCT_MAX * 100) throw configError(`${at} is a percent from 0 to ${MARGIN_PCT_MAX}.`);
  return { marginPct: bps / 100, marginBps: bps };
}

/**
 * An entry's `track`, checked: `where` names the entry ("offers[0]") and
 * `symbol` is its token (SOUL only). `side`, when given, makes the refusal of
 * a negative margin name that side only. Throws SafetyError BAD_CONFIG.
 * Check 7 at limitPrice, and the refusal of an instant one, are the
 * runner's (parseOffer).
 */
export function parseTrack(v: unknown, where: string, symbol: string, side?: Side): TrackSettings {
  const at = `${where}.track`;
  if (symbol !== 'SOUL') throw configError(`${at} reads outside prices of SOUL only; list ${symbol} with a "price" or a "follow".`);
  if (!isObj(v)) throw configError(`${at} is an object such as {"source": "kucoin", "marginPct": 4, "limitPrice": "0.0025"}.`);
  for (const k of Object.keys(v)) {
    if (!(TRACK_KEYS as readonly string[]).includes(k)) throw configError(`${at} has an unknown key "${k}" (allowed: ${TRACK_KEYS.join(', ')}).`);
  }
  const { source, sources } = sourcesOf(v.source, `${at}.source`);
  const { marginPct, marginBps } = marginOf(v.marginPct, `${at}.marginPct`, side);
  const limitPrice = v.limitPrice;
  if (typeof limitPrice !== 'string' || !limitPrice.trim()) {
    throw configError(`${at}.limitPrice is required, as text: USDC per SOUL, the lowest price of a sell or the highest of a buy.`);
  }
  try {
    usdcToRaw(limitPrice, 'limitPrice');
  } catch (e) {
    throw configError(`${at}: ${e instanceof SafetyError ? e.detail : 'limitPrice is a price written as text, such as "0.0025".'}`);
  }
  return { source, sources, marginPct, marginBps, limitPrice };
}

/** A margin in words: "+4%" for a sell, "-3%" for a buy ("+0%" for none). */
export function marginText(side: Side, marginBps: number): string {
  const pct = (marginBps / 100).toFixed(2).replace(/\.?0+$/, '');
  return `${side === 'buy' && marginBps > 0 ? '-' : '+'}${pct}%`;
}

/**
 * The words describeOffer gives a tracked entry (no live price: they are a
 * key of the runner's notes): "tracking SOUL on kucoin +4%, never below
 * 0.0025 USDC", "tracking the average of SOUL on kucoin, gate and coingecko
 * -3%, never above 0.0032 USDC".
 */
export function trackWords(side: Side, t: TrackSettings, usdc = 'USDC'): string {
  const on = t.sources.length === 1 ? `SOUL on ${t.sources[0]}` : `the average of SOUL on ${sourceWords(t.sources)}`;
  return `tracking ${on} ${marginText(side, t.marginBps)}, never ${side === 'sell' ? 'below' : 'above'} ${t.limitPrice} ${usdc}`;
}
