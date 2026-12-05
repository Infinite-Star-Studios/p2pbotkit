/**
 * The price module of the runner's tracked SOUL offers and bids
 * (examples/soul-price.ts), on a fake fetch that serves the five sources'
 * real answers of 2026-12-05 (SAMPLE below) and answers nothing else:
 *
 *   - each source read from its answer, at its own fixed URL, with the kit's
 *     User-Agent and redirect "error"; a key only ever in its header,
 *     whether each attempt sent one (`keyed`), and whether a key set can be
 *     sent at all (`keySendable`);
 *   - every kind of failure; an aggregator time ahead of the bot's clock, and
 *     answers ordered by the source's own time; the pace, the back-off and
 *     Retry-After; a source that answered without a price read again at its
 *     pace; forced reads, which never lengthen a wait; one read at a time; an
 *     abort, stop() and the look's budget;
 *   - the lines a look says: changes of state only, with no numbers; or, to a
 *     host's onLine, each as it is made;
 *   - the kept state (FeedStore) across readers;
 *   - referenceOf: freshness per source, one source, the average and a list,
 *     the rules of several sources, disagreement, a tight margin on two
 *     exchanges, volatility;
 *   - entryPrice's rounding and limit, parseTrack and trackWords.
 *
 * No request leaves this process: every reader here is given the fake fetch,
 * or none at all.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { SafetyError } from '../src/errors.js';
import { CLOCK_SKEW_MAX } from '../src/pins.js';
import {
  PriceReader, referenceOf, entryPrice, parseTrack, trackWords, isNoPrice, priceUrl, sourceWords, marginText,
  TRACK_SOURCES, EXCHANGES, SOURCE_PACE, SOURCE_ALIASES, KEY_HEADERS, FAIL_KINDS, FAIL_WORDS, AGREE_BPS, VOLATILE_BPS, VOLATILE_WINDOW_MS, LOOK_BUDGET_MS,
  PRICE_TIMEOUT_MS, BOOK_SPREAD_MAX_BPS, FORCE_GAP_MS, MARGIN_PCT_MAX, PRICE_BODY_MAX_BYTES, BACKOFF_MAX_S, SAY_AGAIN_MS, FUTURE_SKEW_MS,
  type TrackSource, type TrackSettings, type Reference, type NoPrice, type FeedState, type FeedStore, type FailKind
} from '../examples/soul-price.js';

/** The read time of the samples. */
const T0 = Date.parse('2026-12-05T13:45:13Z');

/** The five answers as the sources gave them on 2026-12-05 at T0 (CoinMarketCap's keyless v3). */
const SAMPLE: Readonly<Record<TrackSource, string>> = {
  coinpaprika: '{"id":"soul-phantasma","name":"Phantasma","symbol":"SOUL","rank":1581,"total_supply":124129198,"max_supply":0,"beta_value":0.791879,"first_data_at":"2018-05-28T00:00:00Z","last_updated":"2026-12-05T13:42:05Z","quotes":{"USD":{"price":0.002861214849603184,"volume_24h":8380.615161312191,"market_cap":355160,"percent_change_1h":-6.4,"percent_change_24h":-38.35,"percent_change_7d":-40.08,"ath_price":3.9720241677337174,"ath_date":"2021-12-01T07:55:00Z","percent_from_price_ath":-99.93}}}',
  coinmarketcap: '{"data":[{"id":2827,"name":"Phantasma","symbol":"SOUL","slug":"phantasma","is_active":1,"cmc_rank":2254,"num_market_pairs":24,"last_updated":"2026-12-05T13:45:03.206Z","quote":[{"id":2781,"symbol":"USD","price":0.002894562695211665,"volume_24h":8873.27,"percent_change_24h":-37.64,"last_updated":"2026-12-05T13:44:03.000Z"}]}],"status":{"timestamp":"2026-12-05T13:45:13.708Z","error_code":"0","error_message":"","elapsed":2,"credit_count":1}}',
  coingecko: '{"phantasma":{"usd":0.0028618377165883562,"usd_24h_vol":8374.2499289708,"last_updated_at":1796478306}}',
  kucoin: '{"code":"200000","data":{"time":1796477113314,"sequence":"764173731","price":"0.00286","size":"102.1017","bestBid":"0.0028","bestBidSize":"2990.4231","bestAsk":"0.00292","bestAskSize":"209.6884"}}',
  gate: '[{"currency_pair":"SOUL_USDT","last":"0.002932","lowest_ask":"0.00296","lowest_size":"1353","highest_bid":"0.002953","highest_size":"1353","change_percentage":"-37.59","base_volume":"179253","quote_volume":"600.529686","high_24h":"0.004698","low_24h":"0.002932"}]'
};
/** What the samples say, in 1e-12 USD per SOUL, and at what time (an exchange: the read time). */
const READ: Readonly<Record<TrackSource, { usd: bigint; at: number }>> = {
  coinpaprika: { usd: 2_861_214_850n, at: Date.parse('2026-12-05T13:42:05Z') },
  coinmarketcap: { usd: 2_894_562_695n, at: Date.parse('2026-12-05T13:44:03.000Z') },
  coingecko: { usd: 2_861_837_717n, at: 1_796_478_306_000 },
  kucoin: { usd: 2_860_000_000n, at: T0 },
  gate: { usd: 2_956_500_000n, at: T0 }
};
/** Each source's URL, written out here rather than taken from the module. */
const URL_OF: Readonly<Record<TrackSource, string>> = {
  coinpaprika: 'https://api.coinpaprika.com/v1/tickers/soul-phantasma',
  coinmarketcap: 'https://pro-api.coinmarketcap.com/public-api/v3/cryptocurrency/quotes/latest?id=2827',
  coingecko: 'https://api.coingecko.com/api/v3/simple/price?ids=phantasma&vs_currencies=usd&include_last_updated_at=true&precision=full',
  kucoin: 'https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=SOUL-USDT',
  gate: 'https://api.gateio.ws/api/v4/spot/tickers?currency_pair=SOUL_USDT'
};
const CMC_KEYED = 'https://pro-api.coinmarketcap.com/v3/cryptocurrency/quotes/latest?id=2827';

/** A KuCoin answer with this best bid and best ask; a Gate one. */
const kucoinBook = (bid: unknown, ask: unknown) => JSON.stringify({ code: '200000', data: { time: 1, price: '0.00286', bestBid: bid, bestBidSize: '1', bestAsk: ask, bestAskSize: '1' } });
const gateBook = (bid: unknown, ask: unknown) => JSON.stringify([{ currency_pair: 'SOUL_USDT', last: '0.002932', highest_bid: bid, lowest_ask: ask }]);
/** A CoinGecko answer: this price, at this own time (ms, a whole second). */
const coingeckoAt = (usd: number, atMs: number) => JSON.stringify({ phantasma: { usd, last_updated_at: atMs / 1000 } });

// ── The fake sources ─────────────────────────────────────────────────────────

type Answer = { status?: number; body?: string | ReadableStream<Uint8Array>; headers?: Record<string, string> };
/** An answer; 'hang' (until the request's signal aborts); 'throw' (no answer). */
type Plain = Answer | 'hang' | 'throw';
/** A plain reply, or one by the URL's call count (0 first). */
type Reply = Plain | ((n: number) => Plain);
interface Call { url: string; method: string; headers: Record<string, string>; redirect: string | undefined; signal: AbortSignal | null }

/** Resolves after `ms` real milliseconds (Infinity: never), or rejects as fetch does once `signal` aborts. */
function waitOrAbort(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = Number.isFinite(ms) ? setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms) : undefined;
    function abort() {
      clearTimeout(timer);
      reject(new DOMException('This operation was aborted', 'AbortError'));
    }
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

/** A fetch that knows the URLs a test gives it (origin, path and query, exactly), and records every request. */
class Sources {
  readonly calls: Call[] = [];
  /** URLs asked that no route serves: a test fails on any. */
  readonly unknown: string[] = [];
  readonly routes = new Map<string, Reply>();
  /** Runs at each request before its answer: a test moves its clock here. */
  onCall: (url: string) => void = () => undefined;
  /** Real milliseconds each answer takes. */
  delayMs = 0;
  inFlight = 0;
  maxInFlight = 0;

  constructor(routes: Partial<Record<string, Reply>> = {}) {
    for (const [url, r] of Object.entries(routes)) if (r !== undefined) this.routes.set(url, r);
  }

  readonly fetch = (async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => { headers[k] = v; });
    const n = this.calls.filter((c) => c.url === url).length;
    this.calls.push({ url, method: init.method ?? 'GET', headers, redirect: init.redirect, signal: init.signal ?? null });
    const route = this.routes.get(url);
    if (route === undefined) {
      this.unknown.push(url);
      throw new TypeError(`no route for ${url}`);
    }
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      this.onCall(url);
      const r = typeof route === 'function' ? route(n) : route;
      if (r === 'throw') throw new TypeError('fetch failed');
      if (r === 'hang') await waitOrAbort(Infinity, init.signal);
      else if (this.delayMs > 0) await waitOrAbort(this.delayMs, init.signal);
      const a = r as Answer;
      // A redirect status carries no body (as the Fetch standard's Response.redirect gives it).
      return new Response(a.body ?? (a.status !== undefined && a.status >= 300 && a.status < 400 ? null : ''), { status: a.status ?? 200, headers: a.headers ?? { 'content-type': 'application/json' } });
    } finally {
      this.inFlight--;
    }
  }) as typeof fetch;

  urls(): string[] {
    return this.calls.map((c) => c.url);
  }
}

/** Every source answering its sample. */
const samples = (extra: Partial<Record<string, Reply>> = {}) => new Sources({ ...Object.fromEntries(TRACK_SOURCES.map((s) => [URL_OF[s], { body: SAMPLE[s] }])), ...extra });

class Clock {
  t = T0;
  readonly now = () => this.t;
}

/** A FeedStore in memory that keeps a JSON copy, as a host's storage would. */
class MemStore implements FeedStore {
  saved: unknown = null;
  saves = 0;
  failLoad = false;
  failSave = false;
  load(): FeedState | null {
    if (this.failLoad) throw new Error('the storage cannot be read');
    return this.saved === null ? null : JSON.parse(JSON.stringify(this.saved)) as FeedState;
  }
  save(s: FeedState): void {
    if (this.failSave) throw new Error('the storage cannot be written');
    this.saves++;
    this.saved = JSON.parse(JSON.stringify(s));
  }
}

const settings = (sources: TrackSource[], marginBps = 400, limitPrice = '0.0025'): TrackSettings => ({
  source: sources.length === 5 ? 'average' : sources.length === 1 ? sources[0]! : [...sources], sources: [...sources], marginPct: marginBps / 100, marginBps, limitPrice
});
const priced = (r: Reference | NoPrice): Reference => {
  assert.ok(!isNoPrice(r), `no price: ${isNoPrice(r) ? `${r.kind}: ${r.why}` : ''}`);
  return r as Reference;
};
const unpriced = (r: Reference | NoPrice, kind: NoPrice['kind']): NoPrice => {
  assert.ok(isNoPrice(r), `a price: ${JSON.stringify(r, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))}`);
  assert.equal(r.kind, kind, r.why);
  return r;
};
/** A config refusal with exactly this sentence (or matching this pattern). */
function refused(fn: () => unknown, detail: string | RegExp): void {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof SafetyError, String(e));
    assert.equal(e.code, 'BAD_CONFIG');
    if (typeof detail === 'string') assert.equal(e.detail, detail);
    else assert.match(e.detail, detail);
    return true;
  });
}

// ── Reading the sources ──────────────────────────────────────────────────────

describe('soul-price: reading the five sources', () => {
  test('each source is read from its real answer of 2026-12-05: the price in 1e-12 USD and its own time; an exchange at the mid of its book, at the read time', async () => {
    const f = samples();
    const clock = new Clock();
    const r = new PriceReader({ fetch: f.fetch, now: clock.now });
    assert.deepEqual(await r.look(TRACK_SOURCES), []);
    assert.deepEqual(f.unknown, []);
    assert.equal(f.calls.length, 5);
    for (const s of TRACK_SOURCES) {
      assert.deepEqual(r.state(s), {
        usd: READ[s].usd.toString(), at: READ[s].at, readAt: T0, triedAt: T0, nextAt: T0 + SOURCE_PACE[s].everyS * 1000, failures: 0, failing: null, keyed: false
      }, s);
    }
    // KuCoin's best bid 0.0028 and ask 0.00292, Gate's 0.002953 and 0.00296: their mids, not their (older) last trades.
    assert.equal(READ.kucoin.usd, (2_800_000_000n + 2_920_000_000n) / 2n);
    assert.equal(READ.gate.usd, (2_953_000_000n + 2_960_000_000n) / 2n);
    // The state is a copy: changing it changes nothing in the reader.
    r.state('kucoin')!.usd = '1';
    assert.equal(r.state('kucoin')!.usd, '2860000000');
    assert.equal(r.state('gate')!.failing, null);
  });

  test('every request is a GET with Accept and the kit\'s User-Agent, redirect "error" and a signal, at its source\'s fixed URL; without keys no key header is sent', async () => {
    const f = samples();
    const r = new PriceReader({ fetch: f.fetch, now: new Clock().now });
    await r.look(TRACK_SOURCES);
    assert.deepEqual(f.urls(), TRACK_SOURCES.map((s) => URL_OF[s]));
    for (const s of TRACK_SOURCES) assert.equal(priceUrl(s, false), URL_OF[s]);
    assert.equal(priceUrl('coinmarketcap', true), CMC_KEYED);
    for (const c of f.calls) {
      assert.equal(c.method, 'GET');
      assert.deepEqual(c.headers, { accept: 'application/json', 'user-agent': 'saturn-p2p-bot-kit' });
      assert.equal(c.redirect, 'error');
      assert.ok(c.signal instanceof AbortSignal);
    }
    for (const s of TRACK_SOURCES) assert.equal(r.keyed(s), false);
  });

  test('a key travels only in its header: coinmarketcap\'s keyed API, coingecko\'s same URL; it is trimmed, never in a URL, a line or the kept state, and one a header cannot carry is never sent', async () => {
    const CMC_KEY = 'b54bcf4d-1bca-4e8e-9a24-22ff2c3d462c';
    const CG_KEY = 'CG-q1w2e3r4t5y6u7i8o9p0asdf';
    let refuse = false;
    const f: Sources = new Sources({
      [CMC_KEYED]: () => (refuse ? { status: 401, body: '{"status":{"error_code":"1001","error_message":"This API Key is invalid."}}' } : { body: SAMPLE.coinmarketcap }),
      [URL_OF.coingecko]: () => (refuse ? { status: 403, body: '{"status":{"error_code":10010}}' } : { body: SAMPLE.coingecko })
    });
    const clock = new Clock();
    const store = new MemStore();
    const r = new PriceReader({ fetch: f.fetch, keys: { coinmarketcap: `  ${CMC_KEY}\n`, coingecko: CG_KEY }, now: clock.now, store });
    assert.equal(r.keyed('coinmarketcap'), true);
    assert.equal(r.keyed('coingecko'), true);
    assert.equal(r.keyed('kucoin'), false);
    assert.deepEqual(await r.look(['coinmarketcap', 'coingecko']), []);
    assert.deepEqual(f.urls(), [CMC_KEYED, URL_OF.coingecko]);
    assert.deepEqual(f.calls[0]!.headers, { accept: 'application/json', 'user-agent': 'saturn-p2p-bot-kit', 'x-cmc_pro_api_key': CMC_KEY });
    assert.deepEqual(f.calls[1]!.headers, { accept: 'application/json', 'user-agent': 'saturn-p2p-bot-kit', 'x-cg-demo-api-key': CG_KEY });
    assert.deepEqual(KEY_HEADERS, { coinmarketcap: 'X-CMC_PRO_API_KEY', coingecko: 'x-cg-demo-api-key' });
    assert.equal(r.state('coinmarketcap')!.usd, READ.coinmarketcap.usd.toString());
    // Both keys refused: the lines name the sources and what went wrong, never the keys.
    refuse = true;
    clock.t += 300_000;
    const lines = await r.look(['coinmarketcap', 'coingecko']);
    assert.equal(lines.length, 2);
    assert.ok(lines.every((l) => /\(refused\)\.$/.test(l)), lines.join('\n'));
    const seen = [...f.urls(), ...lines, JSON.stringify(store.saved), JSON.stringify(r.state('coinmarketcap')), JSON.stringify(r.state('coingecko'))].join('\n');
    for (const k of [CMC_KEY, CG_KEY, 'b54bcf4d', 'q1w2e3r4']) assert.ok(!seen.includes(k), `the key shows: ${k}`);
    // A key a header cannot carry is not sent at all: the source fails as refused, with no request.
    const g = samples();
    const bad = new PriceReader({ fetch: g.fetch, keys: { coingecko: 'CG-abc\ndef' }, now: new Clock().now });
    const said = await bad.look(['coingecko']);
    assert.deepEqual(g.calls, []);
    assert.equal(bad.state('coingecko')!.failing!.kind, 'refused');
    assert.ok(!said.join('').includes('abc'));
    // A blank key is no key: the keyless URL, no key header.
    const h = samples();
    const blank = new PriceReader({ fetch: h.fetch, keys: { coinmarketcap: '   ', coingecko: '' }, now: new Clock().now });
    await blank.look(['coinmarketcap', 'coingecko']);
    assert.deepEqual(h.urls(), [URL_OF.coinmarketcap, URL_OF.coingecko]);
    assert.ok(h.calls.every((c) => Object.keys(c.headers).length === 2));
    assert.equal(blank.keyed('coinmarketcap'), false);
  });

  test('keyed: whether the last attempt, good or failed, sent a key; kept and copied with the state as a boolean, never the key; false for a key never sent; a state kept without it reads as false', async () => {
    const CMC_KEY = 'b54bcf4d-1bca-4e8e-9a24-22ff2c3d462c';
    const CG_KEY = 'CG-q1w2e3r4t5y6u7i8o9p0asdf';
    let cmc: Plain = { body: SAMPLE.coinmarketcap };
    const f = new Sources({ [CMC_KEYED]: () => cmc, [URL_OF.coinmarketcap]: { body: SAMPLE.coinmarketcap }, [URL_OF.coingecko]: 'throw', [URL_OF.kucoin]: { body: SAMPLE.kucoin } });
    const clock = new Clock();
    const store = new MemStore();
    const r = new PriceReader({ fetch: f.fetch, keys: { coinmarketcap: CMC_KEY, coingecko: CG_KEY }, now: clock.now, store });
    await r.look(['coinmarketcap', 'coingecko', 'kucoin']);
    // A good read with its key, a failed one with its key (no answer), a source that takes none.
    assert.deepEqual((['coinmarketcap', 'coingecko', 'kucoin'] as const).map((s) => [r.state(s)!.failing?.kind ?? null, r.state(s)!.keyed]), [[null, true], ['network', true], [null, false]]);
    // Refused with its key: still made with it.
    cmc = { status: 401 };
    clock.t += 300_000;
    await r.look(['coinmarketcap']);
    assert.deepEqual([r.state('coinmarketcap')!.failing!.kind, r.state('coinmarketcap')!.keyed], ['refused', true]);
    // state() copies it; the store keeps it as a boolean and never the key, and a new reader takes it up.
    r.state('coinmarketcap')!.keyed = false;
    assert.equal(r.state('coinmarketcap')!.keyed, true);
    const saved = store.saved as FeedState;
    assert.deepEqual([saved.v, saved.sources.coinmarketcap!.keyed, saved.sources.coingecko!.keyed, saved.sources.kucoin!.keyed], [1, true, true, false]);
    assert.ok(![CMC_KEY, CG_KEY].some((k) => JSON.stringify(saved).includes(k)));
    assert.equal(new PriceReader({ now: clock.now, store }).state('coinmarketcap')!.keyed, true);
    // The same source read by a reader with no key (the key removed): made without one.
    const keyless = new PriceReader({ fetch: f.fetch, now: clock.now, store });
    clock.t = keyless.state('coinmarketcap')!.nextAt;
    await keyless.look(['coinmarketcap']);
    assert.deepEqual([f.urls().at(-1), keyless.state('coinmarketcap')!.triedAt, keyless.state('coinmarketcap')!.keyed], [URL_OF.coinmarketcap, clock.t, false]);
    // A key a header cannot carry is never sent: refused, with no request, and not keyed; no fetch at all: not keyed.
    const g = samples();
    const bad = new PriceReader({ fetch: g.fetch, keys: { coingecko: 'CG-abc\ndef' }, now: new Clock().now });
    await bad.look(['coingecko']);
    assert.deepEqual([g.calls.length, bad.state('coingecko')!.failing!.kind, bad.state('coingecko')!.keyed], [0, 'refused', false]);
    const none = new PriceReader({ keys: { coingecko: CG_KEY }, now: new Clock().now });
    await none.look(['coingecko']);
    assert.deepEqual([none.state('coingecko')!.failing!.kind, none.state('coingecko')!.keyed], ['no_fetch', false]);
    // A state kept before `keyed` was kept loads with it false (FeedState is still v 1); one whose keyed is not a boolean is dropped.
    const before = JSON.parse(JSON.stringify(r.state('coinmarketcap'))) as Record<string, unknown>;
    delete before.keyed;
    const old = new MemStore();
    old.saved = { v: 1, series: {}, sources: { coinmarketcap: before, coingecko: { ...r.state('coingecko')!, keyed: 'yes' } } };
    const o2 = new PriceReader({ now: clock.now, store: old });
    assert.deepEqual(o2.state('coinmarketcap'), { ...r.state('coinmarketcap')!, keyed: false });
    assert.equal(o2.state('coingecko'), null);
  });

  test('keySendable: a key is set for the source and a header can carry it (visible ASCII without a space, 1 to 512 characters, once trimmed); a key it refuses is set (keyed) but never sent: each read of its source fails as refused, with no request', async () => {
    const clock = new Clock();
    const CMC_KEY = 'b54bcf4d-1bca-4e8e-9a24-22ff2c3d462c';
    const r = new PriceReader({ keys: { coinmarketcap: `  ${CMC_KEY}\n`, coingecko: 'x'.repeat(512) }, now: clock.now });
    assert.deepEqual(TRACK_SOURCES.map((s) => [s, r.keyed(s), r.keySendable(s)]), [
      ['coinpaprika', false, false], ['coinmarketcap', true, true], ['coingecko', true, true], ['kucoin', false, false], ['gate', false, false]
    ]);
    const blank = new PriceReader({ keys: { coinmarketcap: '   ', coingecko: '' }, now: clock.now });
    assert.deepEqual([blank.keySendable('coinmarketcap'), blank.keySendable('coingecko')], [false, false], 'a blank key is no key');
    // What keySendable accepts is what a read sends, in its header; what it refuses is never sent.
    const sent = async (key: string): Promise<{ sendable: boolean; header: string | null; kind: FailKind | null; keyed: boolean }> => {
      const f = samples();
      const one = new PriceReader({ fetch: f.fetch, keys: { coingecko: key }, now: clock.now });
      const sendable = one.keySendable('coingecko');
      assert.equal(one.keyed('coingecko'), true, JSON.stringify(key));
      await one.look(['coingecko']);
      const st = one.state('coingecko')!;
      return { sendable, header: f.calls[0]?.headers['x-cg-demo-api-key'] ?? null, kind: st.failing?.kind ?? null, keyed: st.keyed };
    };
    for (const key of ['CG-q1w2e3r4t5y6u7i8o9p0asdf', '!~', 'x'.repeat(512)]) {
      assert.deepEqual(await sent(key), { sendable: true, header: key, kind: null, keyed: true }, key);
    }
    for (const key of ['CG key 0123', 'CG-abc\ndef', 'CG-abc\tdef', 'CG-cl\u00e9', 'x'.repeat(513)]) {
      assert.deepEqual(await sent(key), { sendable: false, header: null, kind: 'refused', keyed: false }, JSON.stringify(key));
    }
  });

  test('every kind of failure: no fetch, no answer, a timeout, 429, 401 and 403, any other status, an unreadable answer, SOUL not listed, a thin book, a price too old', async () => {
    const kindOf = async (s: TrackSource, reply: Reply, o: { timeoutMs?: number; at?: number } = {}): Promise<FailKind | null> => {
      const f = new Sources({ [URL_OF[s]]: reply });
      const clock = new Clock();
      if (o.at !== undefined) clock.t = o.at;
      const r = new PriceReader({ fetch: f.fetch, now: clock.now, ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}) });
      await r.look([s]);
      assert.deepEqual(f.unknown, []);
      assert.equal(f.calls.length, 1);
      return r.state(s)!.failing?.kind ?? null;
    };
    // No fetch: nothing is read (not even through the global fetch), every source fails at once.
    const realFetch = globalThis.fetch;
    let globalCalls = 0;
    globalThis.fetch = (async () => { globalCalls++; throw new Error('the network'); }) as typeof fetch;
    let lines: string[];
    try {
      const none = new PriceReader({ now: new Clock().now });
      lines = await none.look(TRACK_SOURCES);
      for (const s of TRACK_SOURCES) assert.equal(none.state(s)!.failing!.kind, 'no_fetch');
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(globalCalls, 0);
    assert.equal(lines.length, 5);
    assert.equal(lines[0], 'No SOUL price from coinpaprika now: this bot was given no fetch to read prices with (no_fetch).');

    assert.equal(await kindOf('kucoin', 'throw'), 'network');
    const t0 = Date.now();
    assert.equal(await kindOf('gate', 'hang', { timeoutMs: 50 }), 'network');
    assert.ok(Date.now() - t0 < 5_000, 'the timeout ended the read');

    assert.equal(await kindOf('coinmarketcap', { status: 429, body: '{"status":{"error_code":"1022","error_message":"You\'ve reached the limit for anonymous access."}}' }), 'rate_limited');
    assert.equal(await kindOf('coingecko', { status: 429, headers: { 'retry-after': '60' }, body: '{"status":{"error_code":429}}' }), 'rate_limited');
    assert.equal(await kindOf('coinmarketcap', { status: 401, body: '{"status":{"timestamp":"2026-12-05T13:45:42.113Z","error_code":"1002","error_message":"API key missing.","elapsed":0,"credit_count":0}}' }), 'refused');
    assert.equal(await kindOf('coingecko', { status: 403, body: '{"status":{"error_code":403,"error_message":"Please add a descriptive User-Agent to your request."}}' }), 'refused');

    assert.equal(await kindOf('coinpaprika', { status: 404, body: '{"error":"id not found"}' }), 'http');
    assert.equal(await kindOf('gate', { status: 400, body: '{"label":"INVALID_CURRENCY_PAIR","message":"Invalid currency pair SOUL_BTC"}' }), 'http');
    assert.equal(await kindOf('kucoin', { status: 500, body: 'oops' }), 'http');
    assert.equal(await kindOf('kucoin', { status: 302, headers: { location: 'https://elsewhere.example/' } }), 'http');

    const unreadable: Array<[TrackSource, string]> = [
      ['coingecko', 'not json'],
      ['coingecko', '{"phantasma":{"usd":"0.00286","last_updated_at":1796478306}}'],
      ['coingecko', '{"phantasma":{"usd":0.00286,"last_updated_at":"1796478306"}}'],
      ['coingecko', '{"phantasma":{"usd":0,"last_updated_at":1796478306}}'],
      ['coinpaprika', SAMPLE.coinpaprika.replace('"price":0.002861214849603184', '"price":"0.00286"')],
      ['coinpaprika', SAMPLE.coinpaprika.replace('"2026-12-05T13:42:05Z"', '"5 December"')],
      ['coinmarketcap', SAMPLE.coinmarketcap.replace('"error_code":"0"', '"error_code":"1002"')],
      ['coinmarketcap', SAMPLE.coinmarketcap.replace('"error_code":"0"', '"error_code":0')],
      ['coinmarketcap', SAMPLE.coinmarketcap.replace('"symbol":"USD"', '"symbol":"EUR"')],
      ['coinmarketcap', '{"data":{"2827":{"quote":{"USD":{"price":0.0028}}}},"status":{"error_code":"0"}}'],
      ['kucoin', '{"code":"400100","msg":"Parameter error"}'],
      ['kucoin', kucoinBook('2.8e-3', '0.00292')],
      ['kucoin', kucoinBook(0.0028, 0.00292)],
      ['gate', '{"currency_pair":"SOUL_USDT"}'],
      ['gate', gateBook('-0.002953', '0.00296')]
    ];
    for (const [s, body] of unreadable) assert.equal(await kindOf(s, { body }), 'unreadable', `${s}: ${body}`);

    const notListed: Array<[TrackSource, string]> = [
      ['coingecko', '{}'],
      ['kucoin', '{"code":"200000","data":null}'],
      ['coinpaprika', SAMPLE.coinpaprika.replace('"soul-phantasma"', '"soul-soul-scanner"')],
      ['coinmarketcap', SAMPLE.coinmarketcap.replace('"id":2827', '"id":27512')],
      ['coinmarketcap', '{"data":[],"status":{"error_code":"0"}}'],
      ['gate', '[]'],
      ['gate', SAMPLE.gate.replace('"SOUL_USDT"', '"SOUL_BTC"')]
    ];
    for (const [s, body] of notListed) assert.equal(await kindOf(s, { body }), 'not_listed', `${s}: ${body}`);

    const thin: Array<[TrackSource, string]> = [
      ['kucoin', kucoinBook('0.00292', '0.00292')],
      ['kucoin', kucoinBook('0.00293', '0.00292')],
      ['kucoin', kucoinBook('0', '0.00292')],
      ['kucoin', kucoinBook(null, '0.00292')],
      ['gate', gateBook('', '0.00296')],
      // 0.0028 and 0.0031 are 10.2% of their mid apart.
      ['gate', gateBook('0.0028', '0.0031')]
    ];
    for (const [s, body] of thin) assert.equal(await kindOf(s, { body }), 'thin_book', `${s}: ${body}`);
    // Exactly 10% apart still prices: 0.0019 and 0.0021 around 0.002.
    const f = new Sources({ [URL_OF.gate]: { body: gateBook('0.0019', '0.0021') } });
    const r = new PriceReader({ fetch: f.fetch, now: new Clock().now });
    await r.look(['gate']);
    assert.equal(r.state('gate')!.usd, '2000000000');
    assert.equal(BOOK_SPREAD_MAX_BPS, 1000);

    // An aggregator's own time: older than its freshS is stale (the reading is kept, as too old); 1200 s still counts.
    const stale = SAMPLE.coinpaprika.replace('"2026-12-05T13:42:05Z"', '"2026-12-05T13:25:12Z"');
    assert.equal(await kindOf('coinpaprika', { body: stale }), 'stale');
    assert.equal(await kindOf('coinpaprika', { body: SAMPLE.coinpaprika.replace('"2026-12-05T13:42:05Z"', '"2026-12-05T13:25:13Z"') }), null);
    // coingecko's time is 13:45:06: up to the kit's own clock tolerance (300 s) ahead of the bot's clock still reads,
    // 13:40:06 here; 301 s ahead, a clock at 13:40:05, is unreadable.
    assert.equal(await kindOf('coingecko', { body: SAMPLE.coingecko }, { at: Date.parse('2026-12-05T13:44:05Z') }), null);
    assert.equal(await kindOf('coingecko', { body: SAMPLE.coingecko }, { at: Date.parse('2026-12-05T13:40:06Z') }), null);
    assert.equal(await kindOf('coingecko', { body: SAMPLE.coingecko }, { at: Date.parse('2026-12-05T13:40:05Z') }), 'unreadable');
    assert.deepEqual([...FAIL_KINDS].sort(), ['http', 'network', 'no_fetch', 'not_listed', 'rate_limited', 'refused', 'stale', 'thin_book', 'unreadable']);
  });

  test('an answer over 64 KB is not read, whether its length is declared or not; one that followed a redirect is refused', async () => {
    assert.equal(PRICE_BODY_MAX_BYTES, 65_536);
    const big = JSON.stringify({ phantasma: { usd: 0.00286, last_updated_at: 1_796_478_306 }, pad: 'x'.repeat(70_000) });
    let pulls = 0;
    const chunks = () => new ReadableStream<Uint8Array>({
      pull(c) {
        pulls++;
        if (pulls > 50) c.close();
        else c.enqueue(new Uint8Array(8192).fill(32));
      }
    });
    const f = new Sources({
      [URL_OF.coingecko]: { body: big },
      [URL_OF.coinpaprika]: { body: SAMPLE.coinpaprika, headers: { 'content-length': '100000' } },
      [URL_OF.kucoin]: () => ({ body: chunks() })
    });
    const r = new PriceReader({ fetch: f.fetch, now: new Clock().now });
    await r.look(['coingecko', 'coinpaprika', 'kucoin']);
    for (const s of ['coingecko', 'coinpaprika', 'kucoin'] as const) assert.equal(r.state(s)!.failing!.kind, 'unreadable', s);
    assert.ok(pulls < 20, `the reader stopped pulling after 64 KB (${pulls} pulls of 8 KB)`);
    // Just under the cap reads.
    const fits = JSON.stringify({ phantasma: { usd: 0.00286, last_updated_at: 1_796_478_306 }, pad: 'x'.repeat(60_000) });
    const g = new Sources({ [URL_OF.coingecko]: { body: fits } });
    const ok = new PriceReader({ fetch: g.fetch, now: new Clock().now });
    await ok.look(['coingecko']);
    assert.equal(ok.state('coingecko')!.usd, '2860000000');
    // A fetch that followed a redirect anyway: the answer came from a host the bot did not ask.
    const redirected = (async () => {
      const res = new Response(SAMPLE.kucoin);
      Object.defineProperty(res, 'redirected', { value: true });
      return res;
    }) as unknown as typeof fetch;
    const followed = new PriceReader({ fetch: redirected, now: new Clock().now });
    await followed.look(['kucoin']);
    assert.equal(followed.state('kucoin')!.failing!.kind, 'unreadable');
    assert.equal(followed.state('kucoin')!.usd, null);
  });

  test('an aggregator time ahead of the bot\'s clock, by no more than the kit\'s own clock tolerance: a price at the read time, fresh from then; further ahead, unreadable', async () => {
    assert.equal(CLOCK_SKEW_MAX, 300);
    assert.equal(FUTURE_SKEW_MS, CLOCK_SKEW_MAX * 1000);
    // The real CoinGecko answer (its time 13:45:06), read by a clock 120 s behind the samples' read time: 113 s ahead.
    const clock = new Clock();
    clock.t = T0 - 120_000;
    const f = new Sources({ [URL_OF.coingecko]: { body: SAMPLE.coingecko } });
    const r = new PriceReader({ fetch: f.fetch, now: clock.now });
    assert.deepEqual(await r.look(['coingecko']), []);
    const st = r.state('coingecko')!;
    assert.deepEqual([st.usd, st.at, st.readAt, st.failing], [READ.coingecko.usd.toString(), T0 - 120_000, T0 - 120_000, null]);
    assert.ok(READ.coingecko.at > st.at!, 'its own time was ahead of the clock');
    // Fresh for its 600 s from the read time, never from its own time ahead of the clock.
    clock.t = T0 - 120_000 + 600_000;
    assert.equal(priced(referenceOf(settings(['coingecko']), r)).usd, READ.coingecko.usd);
    clock.t += 1;
    assert.equal(unpriced(referenceOf(settings(['coingecko']), r), 'stale').why, 'no fresh SOUL price from coingecko (price too old)');
    // A time behind the clock keeps its own time, as before.
    const behind = new PriceReader({ fetch: f.fetch, now: new Clock().now });
    await behind.look(['coingecko']);
    assert.equal(behind.state('coingecko')!.at, READ.coingecko.at);
    // 301 s ahead: unreadable, as a source failure, and nothing kept of it.
    const far = new Clock();
    far.t = READ.coingecko.at - FUTURE_SKEW_MS - 1_000;
    const r2 = new PriceReader({ fetch: f.fetch, now: far.now });
    assert.deepEqual(await r2.look(['coingecko']), ['No SOUL price from coingecko now: its answer cannot be read as its price (unreadable).']);
    assert.equal(r2.state('coingecko')!.usd, null);
  });

  test('answers are ordered by the source\'s own time, also one kept at its read time: with the clock 150 s slow, an answer 90 s older than the kept one leaves it as it is, and the next newer one is taken', async () => {
    // The bot's clock is 150 s behind real time (T0 at the first read). CoinGecko's own times run 7 s behind real
    // time, so 143 s ahead of this clock: its newest answer, 0.003, is kept at the read time.
    const clock = new Clock();
    clock.t = T0 - 150_000;
    let answer: Plain = { body: coingeckoAt(0.003, T0 - 7_000) };
    const f = new Sources({ [URL_OF.coingecko]: () => answer });
    const r = new PriceReader({ fetch: f.fetch, now: clock.now });
    assert.deepEqual(await r.look(['coingecko']), []);
    const kept = r.state('coingecko')!;
    assert.deepEqual([kept.usd, kept.at, kept.readAt, kept.nextAt], ['3000000000', T0 - 150_000, T0 - 150_000, T0 + 150_000]);
    // At its next read a cache serves the value before it, 0.00294, 90 s older by its own time (yet after the kept
    // read time): the kept reading stays as it is, and the entry is still priced from it.
    answer = { body: coingeckoAt(0.00294, T0 - 97_000) };
    clock.t = kept.nextAt;
    assert.deepEqual(await r.look(['coingecko']), []);
    assert.deepEqual(r.state('coingecko'), { ...kept, triedAt: T0 + 150_000, nextAt: T0 + 450_000 });
    assert.equal(priced(referenceOf(settings(['coingecko']), r)).usd, 3_000_000_000n);
    // The next newer answer, 0.00305 (again 143 s ahead of the clock), is taken, at its read time.
    answer = { body: coingeckoAt(0.00305, T0 + 593_000) };
    clock.t = T0 + 450_000;
    assert.deepEqual(await r.look(['coingecko']), []);
    const next = r.state('coingecko')!;
    assert.deepEqual([next.usd, next.at, next.readAt, next.failing], ['3050000000', T0 + 450_000, T0 + 450_000, null]);
    assert.equal(priced(referenceOf(settings(['coingecko']), r)).usd, 3_050_000_000n);
    // The edge, on readers that kept the same first answer: an answer 1 s older by its own time is left out; one at
    // the same own time is taken (now behind the clock, so at its own time).
    for (const [own, usd, at] of [[T0 - 8_000, '3000000000', T0 - 150_000], [T0 - 7_000, '2940000000', T0 - 7_000]] as const) {
      const c = new Clock();
      c.t = T0 - 150_000;
      let a: Plain = { body: coingeckoAt(0.003, T0 - 7_000) };
      const g = new Sources({ [URL_OF.coingecko]: () => a });
      const x = new PriceReader({ fetch: g.fetch, now: c.now });
      await x.look(['coingecko']);
      a = { body: coingeckoAt(0.00294, own) };
      c.t = x.state('coingecko')!.nextAt;
      await x.look(['coingecko']);
      assert.deepEqual([x.state('coingecko')!.usd, x.state('coingecko')!.at], [usd, at], `own time ${own - T0} ms from T0`);
    }
  });

  test('with the clock right, an answer ahead of it (within the tolerance) holds off an honest answer older than it for one read, and is never priced past its freshS from its read time; the following read takes the honest one', async () => {
    // A slip of CoinGecko's: its answer, 0.003, says a time 295 s ahead of the bot's clock, which is right. Kept at the read time.
    const clock = new Clock();
    let answer: Plain = { body: coingeckoAt(0.003, T0 + 295_000) };
    const f = new Sources({ [URL_OF.coingecko]: () => answer });
    const r = new PriceReader({ fetch: f.fetch, now: clock.now });
    assert.deepEqual(await r.look(['coingecko']), []);
    let st = r.state('coingecko')!;
    assert.deepEqual([st.usd, st.at, st.readAt], ['3000000000', T0, T0]);
    // Its next read: an honest answer, 0.00294, 7 s behind the clock but before that own time: held, the reading as it was.
    answer = { body: coingeckoAt(0.00294, T0 + 293_000) };
    clock.t = T0 + 300_000;
    assert.deepEqual(await r.look(['coingecko']), []);
    st = r.state('coingecko')!;
    assert.deepEqual([st.usd, st.at, st.readAt, st.triedAt, st.failing, st.nextAt], ['3000000000', T0, T0, T0 + 300_000, null, T0 + 600_000]);
    // The held reading counts from its read time, never from its own time ahead: a price for its 600 s, not 1 ms more.
    clock.t = T0 + 600_000;
    assert.equal(priced(referenceOf(settings(['coingecko']), r)).usd, 3_000_000_000n);
    clock.t = T0 + 600_001;
    assert.equal(unpriced(referenceOf(settings(['coingecko']), r), 'stale').why, 'no fresh SOUL price from coingecko (price too old)');
    // The following read takes the honest answer, 0.00293, at its own time.
    answer = { body: coingeckoAt(0.00293, T0 + 593_000) };
    assert.deepEqual(await r.look(['coingecko']), []);
    st = r.state('coingecko')!;
    assert.deepEqual([st.usd, st.at, st.readAt, st.failing], ['2930000000', T0 + 593_000, T0 + 600_001, null]);
    assert.equal(priced(referenceOf(settings(['coingecko']), r)).usd, 2_930_000_000n);
    assert.equal(f.calls.length, 3);
  });
});

// ── Pace, back-off, forced reads, stops ──────────────────────────────────────

describe('soul-price: pace, back-off, forced reads, abort, stop and budget', () => {
  test('pace: a source is read again only everyS after any attempt; after failures the wait doubles up to an hour; a 429\'s Retry-After waits at least that long, within the hour', async () => {
    let reply: Plain = { body: SAMPLE.kucoin };
    const f = new Sources({ [URL_OF.kucoin]: () => reply, [URL_OF.coinmarketcap]: { status: 500 } });
    const clock = new Clock();
    const r = new PriceReader({ fetch: f.fetch, now: clock.now });
    await r.look(['kucoin']);
    assert.equal(f.calls.length, 1);
    clock.t = T0 + 59_999;
    await r.look(['kucoin']);
    assert.equal(f.calls.length, 1, 'not before everyS');
    clock.t = T0 + 60_000;
    reply = { status: 500 };
    await r.look(['kucoin']);
    assert.equal(f.calls.length, 2);
    // kucoin's everyS is 60: after 1, 2, 3 ... failures it waits 120, 240, 480, 960, 1920, then 3600 s (3840 is over the hour).
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      const st = r.state('kucoin')!;
      waits.push((st.nextAt - st.triedAt!) / 1000);
      clock.t = st.nextAt - 1;
      await r.look(['kucoin']);
      assert.equal(r.state('kucoin')!.triedAt, st.triedAt, 'not before its wait');
      clock.t = st.nextAt;
      await r.look(['kucoin']);
    }
    assert.deepEqual(waits, [120, 240, 480, 960, 1920, 3600, 3600]);
    assert.equal(BACKOFF_MAX_S, 3600);
    // A good read ends the wait: everyS again.
    reply = { body: SAMPLE.kucoin };
    clock.t = r.state('kucoin')!.nextAt;
    await r.look(['kucoin']);
    assert.deepEqual([r.state('kucoin')!.failures, r.state('kucoin')!.nextAt - clock.t], [0, 60_000]);
    // Retry-After: 600 s rather than 120; 7200 s asks more than an hour, which the bot waits at most; a date is not read.
    for (const [after, wait] of [['600', 600], ['7200', 3600], ['Wed, 21 Oct 2026 07:28:00 GMT', 120], [' 30 ', 120]] as const) {
      reply = { status: 429, headers: { 'retry-after': after } };
      clock.t = r.state('kucoin')!.nextAt;
      await r.look(['kucoin']);
      const st = r.state('kucoin')!;
      assert.equal((st.nextAt - st.triedAt!) / 1000, wait, `Retry-After ${after}`);
      reply = { body: SAMPLE.kucoin };
      clock.t = st.nextAt;
      await r.look(['kucoin']);
    }
    // An aggregator: 300 s, then 600, 1200, 2400, 3600 after failures.
    const agg: number[] = [];
    for (let i = 0; i < 4; i++) {
      await r.look(['coinmarketcap']);
      const st = r.state('coinmarketcap')!;
      agg.push((st.nextAt - st.triedAt!) / 1000);
      clock.t = st.nextAt;
    }
    assert.deepEqual(agg, [600, 1200, 2400, 3600]);
    assert.deepEqual(SOURCE_PACE, {
      coinpaprika: { everyS: 300, freshS: 1200 }, coinmarketcap: { everyS: 300, freshS: 600 }, coingecko: { everyS: 300, freshS: 600 },
      kucoin: { everyS: 60, freshS: 120 }, gate: { everyS: 60, freshS: 120 }
    });
  });

  test('force: an exchange is read again at once, at most every 10 s; an aggregator is never forced, nor an exchange that asked the bot to wait', async () => {
    let gate: Plain = { body: SAMPLE.gate };
    const f = samples({ [URL_OF.gate]: () => gate });
    const clock = new Clock();
    const r = new PriceReader({ fetch: f.fetch, now: clock.now });
    const set: TrackSource[] = ['kucoin', 'gate', 'coingecko'];
    await r.look(set);
    assert.equal(f.calls.length, 3);
    clock.t = T0 + 9_999;
    await r.look(set, { force: ['kucoin', 'coingecko'] });
    assert.equal(f.calls.length, 3, 'not within 10 s of the last read');
    clock.t = T0 + FORCE_GAP_MS;
    await r.look(set, { force: ['kucoin', 'coingecko'] });
    assert.deepEqual(f.urls().slice(3), [URL_OF.kucoin], 'kucoin again; coingecko is not an exchange');
    assert.equal(r.state('kucoin')!.readAt, T0 + 10_000);
    assert.equal(r.state('kucoin')!.nextAt, T0 + 70_000, 'a forced read sets the pace from itself');
    // Gate answers 429 at its next read: forcing it then reads nothing until its wait is over.
    gate = { status: 429, headers: { 'retry-after': '300' } };
    clock.t = T0 + 60_000;
    await r.look(set);
    assert.equal(r.state('gate')!.failing!.kind, 'rate_limited');
    const before = f.calls.length;
    clock.t = T0 + 120_000;
    await r.look(set, { force: ['gate'] });
    assert.equal(f.calls.filter((c, i) => i >= before && c.url === URL_OF.gate).length, 0, 'a rate limited exchange is not forced');
    // A source forced in the middle of a failing spell of another kind (a network blip) is read.
    let kucoin: Plain = 'throw';
    f.routes.set(URL_OF.kucoin, () => kucoin);
    clock.t = r.state('kucoin')!.nextAt;
    await r.look(['kucoin']);
    assert.equal(r.state('kucoin')!.failing!.kind, 'network');
    kucoin = { body: SAMPLE.kucoin };
    clock.t += FORCE_GAP_MS;
    await r.look(['kucoin'], { force: ['kucoin'] });
    assert.equal(r.state('kucoin')!.failing, null);
    assert.equal(FORCE_GAP_MS, 10_000);
  });

  test('a forced read that fails never lengthens the wait: failed forced reads keep the failures and the next read the due read set, and its one line; the source is read at that next read', async () => {
    let kucoin: Plain = { body: SAMPLE.kucoin };
    const f = new Sources({ [URL_OF.kucoin]: () => kucoin });
    const clock = new Clock();
    const r = new PriceReader({ fetch: f.fetch, now: clock.now });
    await r.look(['kucoin']);
    // Its due read at T0 + 60 s finds no answer: one failure, its next read 120 s on.
    kucoin = 'throw';
    clock.t = T0 + 60_000;
    assert.deepEqual(await r.look(['kucoin']), ['No SOUL price from kucoin now: it does not answer, or not in time (network).']);
    assert.deepEqual([r.state('kucoin')!.failures, r.state('kucoin')!.nextAt], [1, T0 + 180_000]);
    // Six forced reads 10 s apart (a take waits on the price) find no answer either: each is made, none moves the wait, none says more.
    for (let i = 1; i <= 6; i++) {
      clock.t = T0 + 60_000 + i * FORCE_GAP_MS;
      assert.deepEqual(await r.look(['kucoin'], { force: ['kucoin'] }), [], `forced read ${i}`);
      const st = r.state('kucoin')!;
      assert.deepEqual([st.triedAt, st.failures, st.nextAt, st.failing!.kind], [clock.t, 1, T0 + 180_000, 'network'], `forced read ${i}`);
    }
    assert.equal(f.calls.length, 8);
    // Its time is kept, so the next forced read still waits FORCE_GAP_MS.
    clock.t += FORCE_GAP_MS - 1;
    await r.look(['kucoin'], { force: ['kucoin'] });
    assert.equal(f.calls.length, 8);
    // A forced read that fails another way (an error answer, here) is said, as a change of kind, and moves nothing either.
    kucoin = { status: 500 };
    clock.t += 1;
    assert.deepEqual(await r.look(['kucoin'], { force: ['kucoin'] }), ['No SOUL price from kucoin now: it answers with an error (http).']);
    assert.deepEqual([r.state('kucoin')!.failures, r.state('kucoin')!.nextAt, r.state('kucoin')!.failing!.since], [1, T0 + 180_000, T0 + 60_000]);
    // KuCoin answers again: read at the next read its due failure set, not an hour on.
    kucoin = { body: SAMPLE.kucoin };
    clock.t = T0 + 179_999;
    assert.deepEqual(await r.look(['kucoin']), []);
    assert.equal(f.calls.length, 9);
    clock.t = T0 + 180_000;
    assert.deepEqual(await r.look(['kucoin']), ['The SOUL price from kucoin is read again.']);
    assert.deepEqual([r.state('kucoin')!.failures, r.state('kucoin')!.nextAt, r.state('kucoin')!.failing], [0, T0 + 240_000, null]);
    // A forced read that succeeds sets the pace from itself, as any good read does.
    clock.t = T0 + 190_000;
    await r.look(['kucoin'], { force: ['kucoin'] });
    assert.deepEqual([r.state('kucoin')!.readAt, r.state('kucoin')!.nextAt], [T0 + 190_000, T0 + 250_000]);
  });

  test('a forced read answered 429 or refused counts as a failure, and waits at least as long as it asks; it never shortens a wait', async () => {
    let kucoin: Plain = 'throw';
    const f = new Sources({ [URL_OF.kucoin]: () => kucoin });
    const clock = new Clock();
    const r = new PriceReader({ fetch: f.fetch, now: clock.now });
    await r.look(['kucoin']);
    assert.deepEqual([r.state('kucoin')!.failures, r.state('kucoin')!.nextAt], [1, T0 + 120_000]);
    // Forced 10 s on, answered 429 with Retry-After 600: a second failure, and its next read 600 s from that read.
    kucoin = { status: 429, headers: { 'retry-after': '600' } };
    clock.t = T0 + FORCE_GAP_MS;
    assert.deepEqual(await r.look(['kucoin'], { force: ['kucoin'] }), ['No SOUL price from kucoin now: it allows no more reads for now, and the bot waits as long as it asks (rate_limited).']);
    let st = r.state('kucoin')!;
    assert.deepEqual([st.failures, st.nextAt], [2, T0 + FORCE_GAP_MS + 600_000]);
    // Rate limited, it is not forced again: only its next read reads it.
    clock.t = T0 + 30_000;
    await r.look(['kucoin'], { force: ['kucoin'] });
    assert.equal(f.calls.length, 2);
    // A kept state (a host's) whose next read is half an hour away: a forced read refused counts, and leaves that wait,
    // the longer one (the back-off alone would have been 240 s).
    const store = new MemStore();
    store.saved = {
      v: 1, series: {},
      sources: { gate: { usd: '2956500000', at: T0 - 30_000, readAt: T0 - 30_000, triedAt: T0 - 30_000, nextAt: T0 + 1_800_000, failures: 1, failing: { kind: 'network', since: T0 - 30_000, saidAt: T0 - 30_000 }, keyed: false } }
    };
    const g = new Sources({ [URL_OF.gate]: { status: 403 } });
    const kept = new PriceReader({ fetch: g.fetch, now: clock.now, store });
    clock.t = T0;
    assert.deepEqual(await kept.look(['gate'], { force: ['gate'] }), ['No SOUL price from gate now: it refuses the bot\'s reads (the key, or reads from this address) (refused).']);
    st = kept.state('gate')!;
    assert.deepEqual([g.calls.length, st.triedAt, st.failures, st.nextAt, st.failing!.kind], [1, T0, 2, T0 + 1_800_000, 'refused']);
  });

  test('a source that answered without a price now (a book too thin, an aggregator price too old) is read again at its pace, its failures back at 0; a forced one leaves its next read; a failure to answer after it starts its wait afresh', async () => {
    const thin = { body: kucoinBook('0.0025', '0.0030') }; // 18% of their mid apart: too thin to price
    let kucoin: Plain = 'throw';
    const f = new Sources({ [URL_OF.kucoin]: () => kucoin });
    const clock = new Clock();
    const r = new PriceReader({ fetch: f.fetch, now: clock.now });
    const lines: string[] = [];
    // No answer first: one failure, 120 s.
    lines.push(...await r.look(['kucoin']));
    assert.deepEqual([r.state('kucoin')!.failures, r.state('kucoin')!.nextAt], [1, T0 + 120_000]);
    // A forced read finds the book too thin: the failures back at 0, its next read where it was.
    kucoin = thin;
    clock.t = T0 + FORCE_GAP_MS;
    lines.push(...await r.look(['kucoin'], { force: ['kucoin'] }));
    assert.deepEqual([r.state('kucoin')!.failing!.kind, r.state('kucoin')!.failures, r.state('kucoin')!.nextAt], ['thin_book', 0, T0 + 120_000]);
    // Three due reads of the thin book: each 60 s after the last, its everyS, never doubled.
    clock.t = T0 + 120_000;
    for (let i = 1; i <= 3; i++) {
      lines.push(...await r.look(['kucoin']));
      const st = r.state('kucoin')!;
      assert.deepEqual([st.triedAt, st.failing!.kind, st.failures, st.nextAt - st.triedAt!], [clock.t, 'thin_book', 0, 60_000], `thin book ${i}`);
      clock.t = st.nextAt - 1;
      await r.look(['kucoin']);
      assert.equal(r.state('kucoin')!.triedAt, st.triedAt, 'not before its pace');
      clock.t = st.nextAt;
    }
    assert.equal(unpriced(referenceOf(settings(['kucoin']), r), 'stale').why, 'no fresh SOUL price from kucoin (book too thin)');
    // The book is normal again: read at its next pace, and the entry has a price.
    kucoin = { body: SAMPLE.kucoin };
    lines.push(...await r.look(['kucoin']));
    assert.equal(priced(referenceOf(settings(['kucoin']), r)).usd, READ.kucoin.usd);
    assert.deepEqual(lines, [
      'No SOUL price from kucoin now: it does not answer, or not in time (network).',
      'No SOUL price from kucoin now: its SOUL-USDT book is one-sided, crossed, or too far apart to price (thin_book).',
      'The SOUL price from kucoin is read again.'
    ]);
    // A failure to answer right after a thin book waits 120 s, as a first failure does: thin books never add to the wait.
    kucoin = thin;
    clock.t = r.state('kucoin')!.nextAt;
    await r.look(['kucoin']);
    kucoin = 'throw';
    clock.t = r.state('kucoin')!.nextAt;
    await r.look(['kucoin']);
    let st = r.state('kucoin')!;
    assert.deepEqual([st.failing!.kind, st.failures, st.nextAt - st.triedAt!], ['network', 1, 120_000]);
    // An aggregator whose own time is too old (coinpaprika's 1201 s, past its 1200): read again every 300 s, its everyS.
    const stale = SAMPLE.coinpaprika.replace('"2026-12-05T13:42:05Z"', '"2026-12-05T13:25:12Z"');
    const g = new Sources({ [URL_OF.coinpaprika]: { body: stale } });
    const c2 = new Clock();
    const p = new PriceReader({ fetch: g.fetch, now: c2.now });
    for (let i = 1; i <= 3; i++) {
      await p.look(['coinpaprika']);
      st = p.state('coinpaprika')!;
      assert.deepEqual([st.triedAt, st.failing!.kind, st.failures, st.nextAt - st.triedAt!], [c2.t, 'stale', 0, 300_000], `stale ${i}`);
      c2.t = st.nextAt;
    }
    assert.equal(g.calls.length, 3);
  });

  test('reads go one after another; an abort or stop() ends the look between reads, an abort during a read keeps nothing of it, and the budget ends a look', async () => {
    // One at a time, even when each answer takes a while.
    const f = samples();
    f.delayMs = 5;
    const r = new PriceReader({ fetch: f.fetch, now: new Clock().now });
    await r.look(TRACK_SOURCES);
    assert.equal(f.calls.length, 5);
    assert.equal(f.maxInFlight, 1);
    // Aborted before: nothing read.
    const g = samples();
    const ended = new AbortController();
    ended.abort();
    const r2 = new PriceReader({ fetch: g.fetch, now: new Clock().now });
    assert.deepEqual(await r2.look(TRACK_SOURCES, { signal: ended.signal }), []);
    assert.equal(g.calls.length, 0);
    // Aborted during a read: the look ends there, the source is not marked as failing, and the next look reads it first.
    const h = samples({ [URL_OF.kucoin]: (n) => (n === 0 ? 'hang' : { body: SAMPLE.kucoin }) });
    const r3 = new PriceReader({ fetch: h.fetch, now: new Clock().now });
    const ctl = new AbortController();
    h.onCall = (url) => { if (url === URL_OF.kucoin) setTimeout(() => ctl.abort(), 5); };
    assert.deepEqual(await r3.look(['kucoin', 'gate'], { signal: ctl.signal }), []);
    assert.deepEqual(h.urls(), [URL_OF.kucoin]);
    assert.equal(r3.state('kucoin'), null);
    assert.equal(r3.state('gate'), null);
    h.onCall = () => undefined;
    await r3.look(['kucoin', 'gate']);
    assert.deepEqual(h.urls(), [URL_OF.kucoin, URL_OF.kucoin, URL_OF.gate]);
    // stop() is asked between reads.
    const k = samples();
    const r4 = new PriceReader({ fetch: k.fetch, now: new Clock().now });
    await r4.look(TRACK_SOURCES, { stop: () => k.calls.length >= 2 });
    assert.equal(k.calls.length, 2);
    // The budget: each read here takes 10 s of the bot's clock, so a look of 20 s reads two; the next look reads the rest first.
    const clock = new Clock();
    const m = samples();
    m.onCall = () => { clock.t += 10_000; };
    const r5 = new PriceReader({ fetch: m.fetch, now: clock.now });
    await r5.look(TRACK_SOURCES);
    assert.deepEqual(m.urls(), [URL_OF.coinpaprika, URL_OF.coinmarketcap]);
    assert.equal(LOOK_BUDGET_MS, 20_000);
    await r5.look(TRACK_SOURCES);
    assert.deepEqual(m.urls().slice(2), [URL_OF.coingecko, URL_OF.kucoin]);
    // A read the budget cuts short is not counted as the source's failure: it stays due.
    const clock2 = new Clock();
    const n = new Sources({ [URL_OF.kucoin]: { body: SAMPLE.kucoin }, [URL_OF.gate]: 'hang' });
    n.onCall = (url) => { if (url === URL_OF.kucoin) clock2.t += 700; };
    const r6 = new PriceReader({ fetch: n.fetch, now: clock2.now, budgetMs: 1_000, timeoutMs: 400 });
    await r6.look(['kucoin', 'gate']);
    assert.deepEqual(n.urls(), [URL_OF.kucoin, URL_OF.gate]);
    assert.equal(r6.state('gate'), null);
    // Its own full timeout is a failure ("network").
    const r7 = new PriceReader({ fetch: n.fetch, now: new Clock().now, budgetMs: 10_000, timeoutMs: 40 });
    await r7.look(['gate']);
    assert.equal(r7.state('gate')!.failing!.kind, 'network');
    assert.equal(PRICE_TIMEOUT_MS, 8_000);
    // A look never throws, even when stop() does.
    const p = samples();
    const r8 = new PriceReader({ fetch: p.fetch, now: new Clock().now });
    assert.deepEqual(await r8.look(TRACK_SOURCES, { stop: () => { throw new Error('boom'); } }), []);
  });

  test('two looks at once (two bots of one host) read each source once', async () => {
    const f = samples();
    f.delayMs = 10;
    const r = new PriceReader({ fetch: f.fetch, now: new Clock().now });
    const [a, b] = await Promise.all([r.look(['kucoin', 'gate', 'coingecko']), r.look(['kucoin', 'gate'])]);
    assert.deepEqual([a, b], [[], []]);
    assert.deepEqual([...f.urls()].sort(), [URL_OF.coingecko, URL_OF.gate, URL_OF.kucoin]);
    assert.equal(f.maxInFlight, 1);
  });
});

// ── Lines and the kept state ─────────────────────────────────────────────────

describe('soul-price: the lines of a look, and the kept state', () => {
  test('a look says a source starting to fail, a change of kind, a source still failing once an hour, and one read again; nothing else, and no numbers', async () => {
    let reply: Plain = { body: SAMPLE.kucoin };
    const f = new Sources({ [URL_OF.kucoin]: () => reply });
    const clock = new Clock();
    const r = new PriceReader({ fetch: f.fetch, now: clock.now });
    const step = async () => {
      clock.t = Math.max(clock.t, r.state('kucoin')?.nextAt ?? clock.t);
      return r.look(['kucoin']);
    };
    assert.deepEqual(await step(), []);
    reply = { status: 500 };
    assert.deepEqual(await step(), ['No SOUL price from kucoin now: it answers with an error (http).']);
    assert.deepEqual(await step(), [], 'the same failure again says nothing');
    reply = { status: 429 };
    assert.deepEqual(await step(), ['No SOUL price from kucoin now: it allows no more reads for now, and the bot waits as long as it asks (rate_limited).']);
    const { since, saidAt } = r.state('kucoin')!.failing!;
    assert.equal(since, T0 + 60_000, 'one failing spell since the first failure, whatever its kinds');
    const said: Array<{ at: number; line: string }> = [];
    let reads = 0;
    while (clock.t < since + 3 * 3_600_000) {
      for (const line of await step()) said.push({ at: clock.t, line });
      reads++;
    }
    assert.ok(said.length >= 2 && reads > said.length + 2, `${said.length} lines in ${reads} reads`);
    for (const [i, s] of said.entries()) {
      assert.equal(s.line, 'Still no SOUL price from kucoin: it allows no more reads for now, and the bot waits as long as it asks (rate_limited).');
      assert.ok(s.at - (i ? said[i - 1]!.at : saidAt) >= SAY_AGAIN_MS, 'at most once an hour');
    }
    reply = { body: SAMPLE.kucoin };
    const again = await step();
    assert.deepEqual(again, ['The SOUL price from kucoin is read again.']);
    assert.deepEqual(await step(), []);
    assert.equal(r.state('kucoin')!.failing, null);
    // No line holds a digit: its text stays the same while prices and times move.
    const none = new PriceReader({ now: clock.now });
    for (const line of [...await none.look(TRACK_SOURCES), ...said.map((s) => s.line), ...again]) assert.doesNotMatch(line, /\d/, line);
    for (const kind of FAIL_KINDS) assert.doesNotMatch(`${kind} ${FAIL_WORDS[kind]}`, /\d/, kind);
    for (const s of TRACK_SOURCES) assert.doesNotMatch(s, /\d/);
  });

  test('onLine: each line goes to the host as it is made, with its source, in the order made, and look() returns none; a throw from it is caught; without it look() returns the same lines', async () => {
    const failing = () => samples({ [URL_OF.coinpaprika]: 'throw', [URL_OF.kucoin]: { status: 500 }, [URL_OF.gate]: { status: 403 } });
    const expected: Array<[TrackSource, string]> = [
      ['coinpaprika', 'No SOUL price from coinpaprika now: it does not answer, or not in time (network).'],
      ['kucoin', 'No SOUL price from kucoin now: it answers with an error (http).'],
      ['gate', 'No SOUL price from gate now: it refuses the bot\'s reads (the key, or reads from this address) (refused).']
    ];
    const f = failing();
    const heard: Array<[TrackSource, string]> = [];
    const r = new PriceReader({ fetch: f.fetch, now: new Clock().now, onLine: (s, line) => { heard.push([s, line]); } });
    assert.deepEqual(await r.look(TRACK_SOURCES), []);
    assert.deepEqual(heard, expected);
    // Without onLine: the same lines, returned by the look.
    const plain = new PriceReader({ fetch: failing().fetch, now: new Clock().now });
    assert.deepEqual(await plain.look(TRACK_SOURCES), expected.map(([, line]) => line));
    // A host whose onLine throws: caught; the look reads the rest, and still returns none.
    const g = failing();
    let calls = 0;
    const t = new PriceReader({ fetch: g.fetch, now: new Clock().now, onLine: () => { calls++; throw new Error('the host failed'); } });
    assert.deepEqual(await t.look(TRACK_SOURCES), []);
    assert.deepEqual([calls, g.calls.length], [3, 5]);
    assert.equal(t.state('gate')!.failing!.kind, 'refused');
    // Two looks at once (two bots of one host): each source read once, each line once, in the order the reads were made.
    const h = failing();
    h.delayMs = 5;
    const both: Array<[TrackSource, string]> = [];
    const u = new PriceReader({ fetch: h.fetch, now: new Clock().now, onLine: (s, line) => { both.push([s, line]); } });
    assert.deepEqual(await Promise.all([u.look(['coinpaprika', 'kucoin']), u.look(['gate', 'coingecko', 'kucoin'])]), [[], []]);
    const order = h.urls().map((url) => TRACK_SOURCES.find((s) => URL_OF[s] === url)!);
    assert.equal(new Set(order).size, order.length, 'each source read once');
    assert.deepEqual(both, order.filter((s) => s !== 'coingecko').map((s) => expected.find(([x]) => x === s)!));
    // A source read again later: its line goes there too, and the look returns none.
    const later = new Clock();
    let gate: Plain = { status: 403 };
    const k = new Sources({ [URL_OF.gate]: () => gate });
    const said: string[] = [];
    const v = new PriceReader({ fetch: k.fetch, now: later.now, onLine: (_s, line) => { said.push(line); } });
    await v.look(['gate']);
    gate = { body: SAMPLE.gate };
    later.t = v.state('gate')!.nextAt;
    assert.deepEqual(await v.look(['gate']), []);
    assert.deepEqual(said, [expected[2]![1], 'The SOUL price from gate is read again.']);
  });

  test('FeedStore: a new reader (a new session) takes up the readings, the pace, the failures and the hour\'s series, and says nothing again; a store that fails to load or save changes nothing else; a bad kept state is dropped', async () => {
    const store = new MemStore();
    const f = samples({ [URL_OF.coingecko]: { status: 403 } });
    const clock = new Clock();
    const a = new PriceReader({ fetch: f.fetch, now: clock.now, store });
    const said = await a.look(TRACK_SOURCES);
    assert.deepEqual(said, ['No SOUL price from coingecko now: it refuses the bot\'s reads (the key, or reads from this address) (refused).']);
    assert.equal(store.saves, 5, 'saved after every read');
    const avg = priced(referenceOf(settings(['coinpaprika', 'coinmarketcap', 'kucoin', 'gate']), a));
    const key = 'coinmarketcap,coinpaprika,gate,kucoin';
    assert.deepEqual(a.range(key), { low: avg.usd, high: avg.usd, points: 1 });
    assert.equal(store.saves, 6, 'and after a new point');
    // A second reader on the same store: the same state, nothing read before its pace, the failure not said again.
    clock.t = T0 + 1_000;
    const b = new PriceReader({ fetch: f.fetch, now: clock.now, store });
    for (const s of TRACK_SOURCES) assert.deepEqual(b.state(s), a.state(s), s);
    assert.deepEqual(b.range(key), a.range(key));
    assert.deepEqual(await b.look(TRACK_SOURCES), []);
    assert.equal(f.calls.length, 5);
    clock.t = b.state('coingecko')!.nextAt;
    assert.deepEqual(await b.look(['coingecko']), [], 'coingecko still refused: said once across sessions');
    assert.equal(f.calls.length, 6);
    // The saved state is plain JSON, its series only the last hour's.
    const saved = store.saved as FeedState;
    assert.equal(saved.v, 1);
    assert.deepEqual(Object.keys(saved.series), [key]);
    assert.deepEqual(saved.series[key], [[T0, avg.usd.toString()]]);
    // A store that cannot be read: the reader starts afresh; one that cannot be written: everything else goes on.
    const broken = new MemStore();
    broken.saved = store.saved;
    broken.failLoad = true;
    broken.failSave = true;
    const c = new PriceReader({ fetch: samples().fetch, now: new Clock().now, store: broken });
    assert.equal(c.state('kucoin'), null);
    assert.deepEqual(await c.look(['kucoin']), []);
    assert.equal(c.state('kucoin')!.usd, '2860000000');
    priced(referenceOf(settings(['kucoin']), c));
    // A kept state of another version is dropped; within one, a source or a point that does not check is dropped, the rest kept.
    const other = new MemStore();
    other.saved = { ...(store.saved as FeedState), v: 2 };
    assert.equal(new PriceReader({ now: clock.now, store: other }).state('kucoin'), null);
    const mixed = new MemStore();
    mixed.saved = JSON.parse(`{"v":1,"sources":{"kucoin":${JSON.stringify(a.state('kucoin'))},"gate":{"usd":"x","at":1,"readAt":1,"triedAt":1,"nextAt":1,"failures":0,"failing":null},
      "coingecko":{"usd":null,"at":null,"readAt":null,"triedAt":1,"nextAt":1,"failures":1,"failing":{"kind":"tired","since":1,"saidAt":1}},"binance":{}},
      "series":{"kucoin":[[${T0},"2860000000"],["${T0}","1"],[${T0},"0"]],"__proto__":[[${T0},"1"]],"binance":[[${T0},"5"]],"gate,kucoin":"x"}}`);
    const d = new PriceReader({ now: clock.now, store: mixed });
    assert.deepEqual(d.state('kucoin'), a.state('kucoin'));
    assert.equal(d.state('gate'), null);
    assert.equal(d.state('coingecko'), null);
    assert.deepEqual(d.range('kucoin'), { low: 2_860_000_000n, high: 2_860_000_000n, points: 1 });
    assert.equal(d.range('binance'), null);
    assert.equal(d.range('__proto__'), null);
    assert.equal(d.range('gate,kucoin'), null);
  });

  test('record and range: a source set\'s references over the last hour; the same price again is kept once every 30 s at most; an unknown set is ignored', () => {
    const clock = new Clock();
    const r = new PriceReader({ now: clock.now });
    assert.equal(r.range('kucoin'), null);
    r.record('kucoin', T0, 100n);
    r.record('kucoin', T0 + 10_000, 100n);
    assert.equal(r.range('kucoin')!.points, 1);
    r.record('kucoin', T0 + 30_000, 100n);
    r.record('kucoin', T0 + 31_000, 120n);
    r.record('kucoin', T0 + 32_000, 90n);
    assert.deepEqual(r.range('kucoin'), { low: 90n, high: 120n, points: 4 });
    clock.t = T0 + VOLATILE_WINDOW_MS + 30_500;
    assert.deepEqual(r.range('kucoin'), { low: 90n, high: 120n, points: 2 });
    r.record('binance', T0, 5n);
    r.record('kucoin', T0, 0n);
    assert.equal(r.range('binance'), null);
    assert.equal(r.range('kucoin')!.points, 2);
  });
});

// ── The reference price ──────────────────────────────────────────────────────

describe('soul-price: the reference price of an entry', () => {
  /** A reader that has read all five samples at T0, on a clock the test moves. */
  async function readAll(extra: Partial<Record<string, Reply>> = {}) {
    const f = samples(extra);
    const clock = new Clock();
    const r = new PriceReader({ fetch: f.fetch, now: clock.now });
    await r.look(TRACK_SOURCES);
    return { f, clock, r };
  }

  test('freshness per source: an exchange for 120 s from its read; coinmarketcap and coingecko 600 s and coinpaprika 1200 s by their own times', async () => {
    const { clock, r } = await readAll();
    for (const s of TRACK_SOURCES) {
      const last = READ[s].at + SOURCE_PACE[s].freshS * 1000;
      clock.t = last;
      assert.equal(priced(referenceOf(settings([s]), r)).usd, READ[s].usd, `${s} at its last fresh moment`);
      clock.t = last + 1;
      const no = unpriced(referenceOf(settings([s]), r), 'stale');
      assert.equal(no.why, `no fresh SOUL price from ${s} (price too old)`);
    }
    const never = new PriceReader({ now: clock.now });
    assert.equal(unpriced(referenceOf(settings(['gate']), never), 'stale').why, 'no fresh SOUL price from gate (not read yet)');
  });

  test('a source failing after a good read keeps its reading while fresh, unless its book is now too thin or it no longer lists SOUL', async () => {
    let kucoin: Plain = { body: SAMPLE.kucoin };
    const { clock, r } = await readAll({ [URL_OF.kucoin]: () => kucoin });
    kucoin = 'throw';
    clock.t = T0 + 60_000;
    await r.look(['kucoin']);
    assert.equal(r.state('kucoin')!.failing!.kind, 'network');
    assert.equal(priced(referenceOf(settings(['kucoin']), r)).usd, READ.kucoin.usd);
    clock.t = T0 + 120_001;
    assert.equal(unpriced(referenceOf(settings(['kucoin']), r), 'stale').why, 'no fresh SOUL price from kucoin (no answer)');
    for (const [body, why] of [[kucoinBook('0.003', '0.0029'), 'book too thin'], ['{"code":"200000","data":null}', 'SOUL not listed']] as const) {
      const x = await readAll({ [URL_OF.kucoin]: (n: number) => (n === 0 ? { body: SAMPLE.kucoin } : { body }) });
      x.clock.t = T0 + 60_000;
      await x.r.look(['kucoin']);
      assert.equal(unpriced(referenceOf(settings(['kucoin']), x.r), 'stale').why, `no fresh SOUL price from kucoin (${why})`);
    }
  });

  test('one source: its reading; the average and a list: the mean of their fresh readings, with how far apart they are, and freshAt the newest exchange read', async () => {
    const { clock, r } = await readAll();
    assert.deepEqual(referenceOf(settings(['kucoin']), r), { usd: 2_860_000_000n, used: ['kucoin'], spreadBps: 0, freshAt: T0 });
    assert.deepEqual(referenceOf(settings(['coinpaprika']), r), { usd: 2_861_214_850n, used: ['coinpaprika'], spreadBps: 0, freshAt: T0 });
    // All five: (2861214850 + 2894562695 + 2861837717 + 2860000000 + 2956500000) / 5, rounded down; 3.37% apart.
    assert.deepEqual(referenceOf(settings([...TRACK_SOURCES]), r), { usd: 2_886_823_052n, used: [...TRACK_SOURCES], spreadBps: 337, freshAt: T0 });
    assert.deepEqual(referenceOf(settings(['kucoin', 'gate', 'coingecko'], 300, '0.0032'), r), { usd: 2_892_779_239n, used: ['kucoin', 'gate', 'coingecko'], spreadBps: 337, freshAt: T0 });
    // freshAt: gate read again 30 s on; for aggregators alone, the newest of theirs.
    clock.t = T0 + 30_000;
    await r.look(['gate'], { force: ['gate'] });
    assert.equal(priced(referenceOf(settings([...TRACK_SOURCES]), r)).freshAt, T0 + 30_000);
    assert.equal(priced(referenceOf(settings(['kucoin', 'coingecko']), r)).freshAt, T0);
    assert.equal(priced(referenceOf(settings(['coinpaprika', 'coingecko']), r)).freshAt, T0);
    // The average leaves a stale source out when enough others are fresh, and says which it used.
    clock.t = READ.coinmarketcap.at + 600_001;
    await r.look(['kucoin', 'gate']);
    const ref = priced(referenceOf(settings([...TRACK_SOURCES]), r));
    assert.deepEqual(ref.used, ['coinpaprika', 'coingecko', 'kucoin', 'gate']);
    assert.equal(ref.usd, (READ.coinpaprika.usd + READ.coingecko.usd + READ.kucoin.usd + READ.gate.usd) / 4n);
  });

  test('several sources: at least two fresh (a list of two needs both), and one of them an exchange when the set holds one; aggregators alone need none', async () => {
    const { r } = await readAll({ [URL_OF.gate]: { status: 429 }, [URL_OF.kucoin]: { body: kucoinBook('0.003', '0.0029') } });
    const two = unpriced(referenceOf(settings(['kucoin', 'coingecko']), r), 'too_few');
    assert.equal(two.why, 'fewer than two of its sources give a fresh SOUL price: kucoin (book too thin)');
    const noEx = unpriced(referenceOf(settings([...TRACK_SOURCES]), r), 'no_exchange');
    assert.equal(noEx.why, 'no fresh SOUL price from its exchanges: kucoin (book too thin), gate (rate limited)');
    assert.equal(unpriced(referenceOf(settings(['kucoin', 'gate']), r), 'too_few').why, 'fewer than two of its sources give a fresh SOUL price: kucoin (book too thin), gate (rate limited)');
    const aggs = priced(referenceOf(settings(['coinpaprika', 'coinmarketcap', 'coingecko']), r));
    assert.equal(aggs.usd, (READ.coinpaprika.usd + READ.coinmarketcap.usd + READ.coingecko.usd) / 3n);
    // "average" with only one source fresh: too few.
    const one = await readAll({ [URL_OF.coinpaprika]: 'throw', [URL_OF.coinmarketcap]: { status: 429 }, [URL_OF.coingecko]: { status: 403 }, [URL_OF.gate]: { body: '[]' } });
    assert.equal(unpriced(referenceOf(settings([...TRACK_SOURCES]), one.r), 'too_few').why,
      'fewer than two of its sources give a fresh SOUL price: coinpaprika (no answer), coinmarketcap (rate limited), coingecko (refused), gate (SOUL not listed)');
  });

  test('disagreement: the highest fresh reading at most 5% over the lowest, however many there are, or there is no price, and none is ever dropped (a lagging majority does not outvote a moving exchange)', async () => {
    assert.equal(AGREE_BPS, 500);
    // Gate's book moves to 0.00303 / 0.00305 (mid 0.00304): 6.3% over kucoin's 0.00286, the lowest of all five.
    const moved = await readAll({ [URL_OF.gate]: { body: gateBook('0.00303', '0.00305') } });
    assert.equal(unpriced(referenceOf(settings([...TRACK_SOURCES]), moved.r), 'disagree').why, 'its sources disagree: kucoin and gate are more than 5% apart');
    assert.equal(unpriced(referenceOf(settings(['kucoin', 'gate', 'coingecko']), moved.r), 'disagree').why, 'its sources disagree: kucoin and gate are more than 5% apart');
    // Two sources, the same rule: 0.00286 and 0.00304 are 6.3% apart (each was within 5% of their median, 0.00295).
    unpriced(referenceOf(settings(['kucoin', 'gate']), moved.r), 'disagree');
    // The others, 1.2% apart, still agree.
    assert.equal(priced(referenceOf(settings(['coinpaprika', 'coinmarketcap', 'coingecko']), moved.r)).spreadBps, 116);
    // The pair the median rule let agree: 0.0019 and 0.0021 are 10.5% apart, each 5% from their median: no price now.
    const wide = await readAll({ [URL_OF.kucoin]: { body: kucoinBook('0.00189', '0.00191') }, [URL_OF.gate]: { body: gateBook('0.00209', '0.00211') } });
    assert.equal(unpriced(referenceOf(settings(['kucoin', 'gate']), wide.r), 'disagree').why, 'its sources disagree: kucoin and gate are more than 5% apart');
    // On the edge: 0.002 and 0.0021 are exactly 5% apart and agree, at their mean; 0.0021001 is past it.
    const edge = await readAll({ [URL_OF.kucoin]: { body: kucoinBook('0.00199', '0.00201') }, [URL_OF.gate]: { body: gateBook('0.00209', '0.00211') } });
    assert.deepEqual(referenceOf(settings(['kucoin', 'gate']), edge.r), { usd: 2_050_000_000n, used: ['kucoin', 'gate'], spreadBps: 500, freshAt: T0 });
    const past = await readAll({ [URL_OF.kucoin]: { body: kucoinBook('0.00199', '0.00201') }, [URL_OF.gate]: { body: gateBook('0.0020901', '0.0021101') } });
    unpriced(referenceOf(settings(['kucoin', 'gate']), past.r), 'disagree');
    // 4.9% apart: a price, their mean; 5.1% apart: none.
    const close = await readAll({ [URL_OF.kucoin]: { body: kucoinBook('0.00199', '0.00201') }, [URL_OF.gate]: { body: gateBook('0.002097', '0.002099') } });
    assert.equal(priced(referenceOf(settings(['kucoin', 'gate']), close.r)).usd, 2_049_000_000n);
    const apart = await readAll({ [URL_OF.kucoin]: { body: kucoinBook('0.00199', '0.00201') }, [URL_OF.gate]: { body: gateBook('0.002101', '0.002103') } });
    assert.equal(unpriced(referenceOf(settings(['kucoin', 'gate']), apart.r), 'disagree').why, 'its sources disagree: kucoin and gate are more than 5% apart');
    // Three readings spanning 6%, each within 3% of their median 0.00206 (which the median rule let agree): no price.
    const cg = (usd: number) => ({ body: JSON.stringify({ phantasma: { usd, last_updated_at: 1_796_478_306 } }) });
    const three = await readAll({ [URL_OF.kucoin]: { body: kucoinBook('0.00199', '0.00201') }, [URL_OF.gate]: { body: gateBook('0.002059', '0.002061') }, [URL_OF.coingecko]: cg(0.00212) });
    assert.equal(unpriced(referenceOf(settings(['kucoin', 'gate', 'coingecko']), three.r), 'disagree').why, 'its sources disagree: kucoin and coingecko are more than 5% apart');
    // The lowest reading's source is named first, then the highest's; on a tie, the first in the entry's order.
    assert.equal(unpriced(referenceOf(settings(['coingecko', 'gate', 'kucoin']), three.r), 'disagree').why, 'its sources disagree: kucoin and coingecko are more than 5% apart');
    const tieLow = await readAll({ [URL_OF.kucoin]: { body: kucoinBook('0.00199', '0.00201') }, [URL_OF.gate]: { body: gateBook('0.00199', '0.00201') }, [URL_OF.coingecko]: cg(0.00212) });
    assert.equal(unpriced(referenceOf(settings(['kucoin', 'gate', 'coingecko']), tieLow.r), 'disagree').why, 'its sources disagree: kucoin and coingecko are more than 5% apart');
    assert.equal(unpriced(referenceOf(settings(['gate', 'kucoin', 'coingecko']), tieLow.r), 'disagree').why, 'its sources disagree: gate and coingecko are more than 5% apart');
    const tieHigh = await readAll({ [URL_OF.kucoin]: { body: kucoinBook('0.002119', '0.002121') }, [URL_OF.gate]: { body: gateBook('0.002119', '0.002121') }, [URL_OF.coingecko]: cg(0.002) });
    assert.equal(unpriced(referenceOf(settings(['kucoin', 'gate', 'coingecko']), tieHigh.r), 'disagree').why, 'its sources disagree: coingecko and kucoin are more than 5% apart');
    assert.equal(unpriced(referenceOf(settings(['gate', 'kucoin', 'coingecko']), tieHigh.r), 'disagree').why, 'its sources disagree: coingecko and gate are more than 5% apart');
    // No reading is left out to make a price: a lagging majority close together, one exchange 5.1% away, no price.
    const lag = await readAll({
      [URL_OF.coinpaprika]: { body: SAMPLE.coinpaprika.replace('"price":0.002861214849603184', '"price":0.002') },
      [URL_OF.coinmarketcap]: { body: SAMPLE.coinmarketcap.replace('"price":0.002894562695211665', '"price":0.002') },
      [URL_OF.coingecko]: cg(0.002), [URL_OF.kucoin]: { body: kucoinBook('0.002101', '0.002103') }, [URL_OF.gate]: { body: gateBook('0.00199', '0.00201') }
    });
    assert.equal(unpriced(referenceOf(settings([...TRACK_SOURCES]), lag.r), 'disagree').why, 'its sources disagree: coinpaprika and kucoin are more than 5% apart');
  });

  test('a tight margin and two exchanges: KuCoin at 0.00286 and Gate at 0.003 agree (4.9% apart), so a 1% bid on ["kucoin", "gate"] lists at 0.0029, over KuCoin\'s price; on "kucoin" alone it lists at 0.002831, 1% under it', async () => {
    const { r } = await readAll({ [URL_OF.kucoin]: { body: kucoinBook('0.00285', '0.00287') }, [URL_OF.gate]: { body: gateBook('0.00299', '0.00301') } });
    /** KuCoin's mid in raw USDC: 2860, 0.00286 USDC. */
    const kucoinRaw = BigInt(r.state('kucoin')!.usd!) / 1_000_000n;
    assert.deepEqual([kucoinRaw, r.state('gate')!.usd], [2860n, '3000000000']);
    // Both exchanges: their mean, 0.00293, and the bid 1% under it.
    const both = settings(['kucoin', 'gate'], 100, '0.0032');
    const mean = priced(referenceOf(both, r));
    assert.deepEqual([mean.usd, mean.used, mean.spreadBps], [2_930_000_000n, ['kucoin', 'gate'], 489]);
    const bid = entryPrice('buy', both, mean)!;
    assert.deepEqual(bid, { raw: 2900n, clamped: false });
    assert.ok(bid.raw > kucoinRaw, 'the bid of the pair lists over KuCoin\'s price');
    // KuCoin alone: the bid 1% under KuCoin's price.
    const alone = settings(['kucoin'], 100, '0.0032');
    const own = entryPrice('buy', alone, priced(referenceOf(alone, r)))!;
    assert.deepEqual(own, { raw: 2831n, clamped: false });
    assert.ok(own.raw < kucoinRaw);
  });

  test('volatility: a source set\'s references more than 10% apart within the hour give no price until that hour has passed; exactly 10% is still a price', async () => {
    assert.deepEqual([VOLATILE_BPS, VOLATILE_WINDOW_MS], [1000, 3_600_000]);
    let book = kucoinBook('0.0028', '0.00292');
    const f = new Sources({ [URL_OF.kucoin]: () => ({ body: book }) });
    const clock = new Clock();
    const r = new PriceReader({ fetch: f.fetch, now: clock.now });
    const at = async (t: number) => {
      clock.t = t;
      await r.look(['kucoin'], { force: ['kucoin'] });
      return referenceOf(settings(['kucoin']), r);
    };
    assert.equal(priced(await at(T0)).usd, 2_860_000_000n);
    // 0.00286 to exactly 0.003146 (+10%): still a price.
    book = kucoinBook('0.003145', '0.003147');
    assert.equal(priced(await at(T0 + 60_000)).usd, 3_146_000_000n);
    // Then 0.0032 (+11.9% over the hour's lowest): no price, for as long as 0.00286 is within the hour.
    book = kucoinBook('0.00319', '0.00321');
    const no = unpriced(await at(T0 + 120_000), 'volatile');
    assert.equal(no.why, 'SOUL moved more than 10% within the last hour on kucoin');
    unpriced(await at(T0 + 1_800_000), 'volatile');
    unpriced(await at(T0 + VOLATILE_WINDOW_MS), 'volatile');
    // An hour after the last 0.00286, the hour's range is 0.003146 to 0.0032: calm again.
    assert.equal(priced(await at(T0 + VOLATILE_WINDOW_MS + 1)).usd, 3_200_000_000n);
    // Several sources: both exchanges jump to 0.00365 a minute later. With the lagging aggregators that is a
    // disagreement first; kucoin and gate alone agree with each other, and their own hour has moved too far.
    const moved = await readAll();
    assert.equal(priced(referenceOf(settings(['kucoin', 'gate']), moved.r)).usd, (READ.kucoin.usd + READ.gate.usd) / 2n);
    moved.clock.t = T0 + 60_000;
    moved.f.routes.set(URL_OF.kucoin, { body: kucoinBook('0.0036', '0.0037') });
    moved.f.routes.set(URL_OF.gate, { body: gateBook('0.0036', '0.0037') });
    await moved.r.look(TRACK_SOURCES);
    assert.equal(moved.r.state('kucoin')!.usd, '3650000000');
    unpriced(referenceOf(settings([...TRACK_SOURCES]), moved.r), 'disagree');
    assert.equal(unpriced(referenceOf(settings(['kucoin', 'gate']), moved.r), 'volatile').why, 'SOUL moved more than 10% within the last hour on its sources');
  });
});

// ── Entry prices and the config ──────────────────────────────────────────────

describe('soul-price: entry prices and the config', () => {
  const ref = (usd: bigint): Reference => ({ usd, used: ['kucoin'], spreadBps: 0, freshAt: T0 });
  const t = (marginBps: number, limitPrice: string) => settings(['kucoin'], marginBps, limitPrice);

  test('entryPrice: a sell rounds up and a buy down to raw USDC, then the limit holds (a sell never under it, a buy never over it); 0 is no price', () => {
    // 0.00286121485 USD: +4% is 0.002975663444 (0.002976 USDC), -3% is 0.0027753784045 (0.002775 USDC).
    assert.deepEqual(entryPrice('sell', t(400, '0.0025'), ref(2_861_214_850n)), { raw: 2976n, clamped: false });
    assert.deepEqual(entryPrice('buy', t(300, '0.0032'), ref(2_861_214_850n)), { raw: 2775n, clamped: false });
    // The samples' average: a sell at +4% and a buy at -3%.
    assert.deepEqual(entryPrice('sell', t(400, '0.0025'), ref(2_886_823_052n)), { raw: 3003n, clamped: false });
    assert.deepEqual(entryPrice('buy', t(300, '0.0032'), ref(2_886_823_052n)), { raw: 2800n, clamped: false });
    // Exact results are not moved; one unit of 1e-12 USD over rounds a sell up a whole raw unit, and a buy not at all.
    assert.deepEqual(entryPrice('sell', t(400, '0.0025'), ref(2_500_000_000n)), { raw: 2600n, clamped: false });
    assert.deepEqual(entryPrice('buy', t(400, '0.0032'), ref(2_500_000_000n)), { raw: 2400n, clamped: false });
    assert.deepEqual(entryPrice('sell', t(0, '0.0025'), ref(2_500_000_001n)), { raw: 2501n, clamped: false });
    assert.deepEqual(entryPrice('buy', t(0, '0.0032'), ref(2_500_000_001n)), { raw: 2500n, clamped: false });
    assert.deepEqual(entryPrice('buy', t(5000, '0.0032'), ref(2_861_214_850n)), { raw: 1430n, clamped: false });
    // The limit.
    assert.deepEqual(entryPrice('sell', t(400, '0.003'), ref(2_861_214_850n)), { raw: 3000n, clamped: true });
    assert.deepEqual(entryPrice('buy', t(300, '0.0027'), ref(2_861_214_850n)), { raw: 2700n, clamped: true });
    assert.deepEqual(entryPrice('sell', t(400, '0.002976'), ref(2_861_214_850n)), { raw: 2976n, clamped: false });
    assert.deepEqual(entryPrice('buy', t(300, '0.002775'), ref(2_861_214_850n)), { raw: 2775n, clamped: false });
    // 0 raw USDC is no price; a sell never gets there (its limit holds it up).
    assert.equal(entryPrice('buy', t(300, '0.0032'), ref(1_000_000n)), null);
    assert.equal(entryPrice('buy', t(0, '0.0032'), ref(999_999n)), null);
    assert.deepEqual(entryPrice('sell', t(400, '0.0025'), ref(1n)), { raw: 2500n, clamped: true });
    assert.equal(entryPrice('sell', t(400, '0.0025'), ref(0n)), null);
    // Settings that are not ones parseTrack gives: no price rather than a guess.
    assert.equal(entryPrice('sell', t(400, 'abc'), ref(2_861_214_850n)), null);
    assert.equal(entryPrice('sell', t(-100, '0.0025'), ref(2_861_214_850n)), null);
    assert.equal(entryPrice('buy', t(2.5, '0.0032'), ref(2_861_214_850n)), null);
  });

  test('parseTrack: one source, "average" or a list of two to five; a margin from 0 to 50 with at most two decimals; limitPrice as text; plain JSON', () => {
    assert.deepEqual(parseTrack({ source: 'kucoin', marginPct: 4, limitPrice: '0.0025' }, 'offers[0]', 'SOUL'),
      { source: 'kucoin', sources: ['kucoin'], marginPct: 4, marginBps: 400, limitPrice: '0.0025' });
    assert.deepEqual(parseTrack({ source: 'average', marginPct: 4, limitPrice: '0.0025' }, 'offers[0]', 'SOUL').sources, [...TRACK_SOURCES]);
    const list = parseTrack({ source: ['kucoin', 'gate', 'coingecko'], marginPct: 3, limitPrice: '0.0032' }, 'bids[0]', 'SOUL', 'buy');
    assert.deepEqual(list, { source: ['kucoin', 'gate', 'coingecko'], sources: ['kucoin', 'gate', 'coingecko'], marginPct: 3, marginBps: 300, limitPrice: '0.0032' });
    assert.deepEqual(JSON.parse(JSON.stringify(list)), list);
    for (const s of TRACK_SOURCES) assert.deepEqual(parseTrack({ source: s, marginPct: 1, limitPrice: '1' }, 'offers[0]', 'SOUL').sources, [s]);
    assert.deepEqual(parseTrack({ source: ['gate', 'kucoin'], marginPct: 1, limitPrice: '1' }, 'offers[0]', 'SOUL').sources, ['gate', 'kucoin']);
    assert.equal(parseTrack({ source: [...TRACK_SOURCES], marginPct: 1, limitPrice: '1' }, 'offers[0]', 'SOUL').sources.length, 5);
    // Margins that are not exact in binary still read as written: 2.55 x 100 is 254.99999999999997.
    for (const [pct, bps] of [[2.55, 255], [4.35, 435], [1.15, 115], [0.29, 29], [0, 0], [0.01, 1], [12.5, 1250], [50, 5000]] as const) {
      const x = parseTrack({ source: 'gate', marginPct: pct, limitPrice: '0.0025' }, 'offers[0]', 'SOUL');
      assert.deepEqual([x.marginPct, x.marginBps], [pct, bps], String(pct));
    }
    const zero = parseTrack({ source: 'gate', marginPct: -0, limitPrice: '0.0025' }, 'offers[0]', 'SOUL');
    assert.ok(Object.is(zero.marginBps, 0) && Object.is(zero.marginPct, 0));
    assert.equal(parseTrack({ source: 'gate', marginPct: 4, limitPrice: '0.000001' }, 'offers[0]', 'SOUL').limitPrice, '0.000001');
    assert.equal(MARGIN_PCT_MAX, 50);
  });

  test('parseTrack refuses, each with its sentence: another token, aliases and other spellings (with the name to write), unknown names, lists of one, six or with a repeat, "average" in a list, a sign, three decimals, over 50, text, and a bad limitPrice', () => {
    const ok = { source: 'kucoin', marginPct: 4, limitPrice: '0.0025' };
    const w = (track: unknown, where = 'offers[0]', symbol = 'SOUL', side?: 'sell' | 'buy') => () => parseTrack(track, where, symbol, side);
    refused(w(ok, 'offers[0]', 'TAZ'), 'offers[0].track reads outside prices of SOUL only; list TAZ with a "price" or a "follow".');
    refused(w('kucoin'), 'offers[0].track is an object such as {"source": "kucoin", "marginPct": 4, "limitPrice": "0.0025"}.');
    refused(w(null), /is an object such as/);
    refused(w({ ...ok, offsetBps: 200 }), 'offers[0].track has an unknown key "offsetBps" (allowed: source, marginPct, limitPrice).');
    // Aliases and other spellings: refused with the name to write.
    assert.deepEqual({ ...SOURCE_ALIASES }, { paprika: 'coinpaprika', cmc: 'coinmarketcap', gecko: 'coingecko', gateio: 'gate', 'gate.io': 'gate' });
    for (const [alias, name] of [['cmc', 'coinmarketcap'], ['paprika', 'coinpaprika'], ['gecko', 'coingecko'], ['gateio', 'gate'], ['gate.io', 'gate'],
      ['KuCoin', 'kucoin'], ['CMC', 'coinmarketcap'], ['Gate.io', 'gate'], ['CoinGecko', 'coingecko'], [' kucoin', 'kucoin'], ['Average', 'average']]) {
      refused(w({ ...ok, source: alias }), `offers[0].track.source ${JSON.stringify(alias)} is written "${name}".`);
    }
    refused(w({ ...ok, source: ['kucoin', 'cmc'] }, 'bids[1]'), 'bids[1].track.source[1] "cmc" is written "coinmarketcap".');
    refused(w({ ...ok, source: 'binance' }), 'offers[0].track.source "binance" is not a price source here: write one of coinpaprika, coinmarketcap, coingecko, kucoin, gate, or "average" for all five.');
    refused(w({ ...ok, source: ['kucoin', 'binance'] }), 'offers[0].track.source[1] "binance" is not a price source here: write one of coinpaprika, coinmarketcap, coingecko, kucoin, gate.');
    refused(w({ ...ok, source: ['average', 'kucoin'] }), 'offers[0].track.source[0] "average" stands alone, for all five sources: a list names the sources themselves.');
    // Lists: two to five, each once.
    const lists = 'offers[0].track.source lists two to five sources (one alone is written as text, such as "kucoin"; all five as "average").';
    refused(w({ ...ok, source: ['kucoin'] }), lists);
    refused(w({ ...ok, source: [] }), lists);
    refused(w({ ...ok, source: [...TRACK_SOURCES, 'kucoin'] }), lists);
    refused(w({ ...ok, source: ['kucoin', 'gate', 'kucoin'] }), 'offers[0].track.source names "kucoin" twice.');
    refused(w({ ...ok, source: ['kucoin', 4] }), /^offers\[0\]\.track\.source\[1\] is a source name, as text/);
    const what = 'offers[0].track.source is one of coinpaprika, coinmarketcap, coingecko, kucoin, gate, "average" (all five), or a list of two to five of them, such as ["kucoin", "gate", "coingecko"].';
    refused(w({ marginPct: 4, limitPrice: '0.0025' }), what);
    refused(w({ ...ok, source: 5 }), what);
    // The margin: no sign, two decimals at most, 0 to 50, a number.
    refused(w({ ...ok, marginPct: -3 }, 'bids[0]', 'SOUL', 'buy'), 'bids[0].track.marginPct has no sign: write 3 (a buy lists 3% under the price).');
    refused(w({ ...ok, marginPct: -4 }, 'offers[0]', 'SOUL', 'sell'), 'offers[0].track.marginPct has no sign: write 4 (a sell lists 4% over the price).');
    refused(w({ ...ok, marginPct: -2.5 }), 'offers[0].track.marginPct has no sign: write 2.5 (a sell lists 2.5% over the price, a buy 2.5% under it).');
    refused(w({ ...ok, marginPct: 4.125 }), 'offers[0].track.marginPct has at most two decimals, such as 2.55 (4.125 has more).');
    refused(w({ ...ok, marginPct: 0.001 }), /has at most two decimals/);
    refused(w({ ...ok, marginPct: 50.01 }), 'offers[0].track.marginPct is a percent from 0 to 50.');
    refused(w({ ...ok, marginPct: 51 }), 'offers[0].track.marginPct is a percent from 0 to 50.');
    refused(w({ ...ok, marginPct: '4' }), 'offers[0].track.marginPct is a number such as 4, not text: a percent from 0 to 50, with at most two decimals.');
    refused(w({ ...ok, marginPct: Number.NaN }), /is a number such as 4/);
    refused(w({ ...ok, marginPct: Number.POSITIVE_INFINITY }), /is a number such as 4/);
    refused(w({ source: 'kucoin', limitPrice: '0.0025' }), 'offers[0].track.marginPct is required: a percent from 0 to 50 (4: a sell lists 4% over the SOUL price, a buy 4% under it).');
    // limitPrice: required text the kit takes as a price.
    const needed = 'offers[0].track.limitPrice is required, as text: USDC per SOUL, the lowest price of a sell or the highest of a buy.';
    refused(w({ source: 'kucoin', marginPct: 4 }), needed);
    refused(w({ ...ok, limitPrice: 0.0025 }), needed);
    refused(w({ ...ok, limitPrice: ' ' }), needed);
    refused(w({ ...ok, limitPrice: '0.0025001' }), 'offers[0].track: limitPrice has more than 6 decimal places.');
    refused(w({ ...ok, limitPrice: '0' }), 'offers[0].track: limitPrice must be more than zero.');
    refused(w({ ...ok, limitPrice: '1,000' }), /^offers\[0\]\.track: limitPrice is a decimal number written as text/);
    refused(w({ ...ok, limitPrice: '-0.0025' }), /^offers\[0\]\.track: limitPrice is a decimal number written as text/);
  });

  test('trackWords: the source, the margin with its sign by side, and the limit, with no live price', () => {
    const p = (track: unknown, side: 'sell' | 'buy') => parseTrack(track, side === 'sell' ? 'offers[0]' : 'bids[0]', 'SOUL', side);
    assert.equal(trackWords('sell', p({ source: 'kucoin', marginPct: 4, limitPrice: '0.0025' }, 'sell'), 'USDC'), 'tracking SOUL on kucoin +4%, never below 0.0025 USDC');
    assert.equal(trackWords('buy', p({ source: ['kucoin', 'gate', 'coingecko'], marginPct: 3, limitPrice: '0.0032' }, 'buy'), 'USDC'),
      'tracking the average of SOUL on kucoin, gate and coingecko -3%, never above 0.0032 USDC');
    assert.equal(trackWords('sell', p({ source: 'average', marginPct: 2.55, limitPrice: '0.0025' }, 'sell'), 'mUSDC'),
      'tracking the average of SOUL on coinpaprika, coinmarketcap, coingecko, kucoin and gate +2.55%, never below 0.0025 mUSDC');
    assert.equal(trackWords('buy', p({ source: ['gate', 'kucoin'], marginPct: 0, limitPrice: '0.003' }, 'buy')), 'tracking the average of SOUL on gate and kucoin +0%, never above 0.003 USDC');
    assert.equal(trackWords('buy', p({ source: 'coinmarketcap', marginPct: 12.5, limitPrice: '0.003' }, 'buy')), 'tracking SOUL on coinmarketcap -12.5%, never above 0.003 USDC');
    assert.deepEqual([marginText('sell', 400), marginText('buy', 300), marginText('buy', 0), marginText('sell', 255), marginText('buy', 250)], ['+4%', '-3%', '+0%', '+2.55%', '-2.5%']);
    assert.deepEqual([sourceWords(['kucoin']), sourceWords(['kucoin', 'gate']), sourceWords(['kucoin', 'gate', 'coingecko'])], ['kucoin', 'kucoin and gate', 'kucoin, gate and coingecko']);
    assert.ok(EXCHANGES.has('kucoin') && EXCHANGES.has('gate') && EXCHANGES.size === 2);
  });
});
