/**
 * The fleet (src/fleet.ts) on Node, with a fake Durable Object (its SQLite is
 * node:sqlite, its key-value storage a map, its alarm a field), a fake kit
 * and a virtual clock: the starts and their gates, the sessions an alarm
 * runs (a pause at their end, never a stop), the stop and the halt, the
 * waits after a failed session, the dry run, and the watchdog: what follows
 * a session cut off in the middle (a deploy). Then the offers that track
 * SOUL's price (`track`): the fleet's one feed, read through the host's
 * fetch (here a fake that serves the five sources at their exact URLs and
 * throws on any other), shared by every bot and kept across sessions and
 * cuts, with the Worker-wide price keys sent in their headers alone (a key
 * new to the feed tried at once, a wait its key's 429 set kept, a source
 * whose key was deleted read at once without one), its lines to every bot
 * that reads the source, and status after a stop. Last, `rebuy`: the kept
 * look of a bot without it across the upgrade, and of one whose entry
 * changes; what a session says of a sale and what its look, status and
 * ?text say is kept; the accept guard in a hosted session; the dry run,
 * read at the host's time; and an orphan whose kept config has no such key.
 *
 * No request leaves this process: the process's own fetch fails the tests
 * if anything calls it.
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  Fleet, loadBots, loadBotsConfig, SESSION_MS, OVERLAP_MS, DEADMAN_MS, DEADMAN_MAX_MS, WATCH_EVERY_MS, CUTS_IN_A_ROW, PROVEN_MS, NEXT_MS, JOIN_POLL_MS, BACKOFF_MS,
  type FleetHost, type FleetKit, type Pricing
} from '../src/fleet.js';
import { handle, TOKEN_MIN, type FleetApi } from '../src/http.js';
import { BoardError, tokenToRaw, usdcToRaw, P2P_TOKENS, type HostedKitOptions, type LocalOffer, type LocalTrade, type OfferInput, type Policy, type Trade } from '../../src/index.js';
import type { FeedState, TrackSource } from '../../examples/soul-price.js';

/** Every call of the process's own fetch: none may come (a price is read through a world's fake fetch, or not at all). */
const realFetchCalls: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  realFetchCalls.push(String(input instanceof Request ? input.url : input));
  throw new Error('a test reached for the network');
}) as typeof fetch;
after(() => {
  globalThis.fetch = realFetch;
  assert.deepEqual(realFetchCalls, [], 'no test reached for the network');
});

const T0 = 1_790_000_000_000;
const settle = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

/** Virtual time: waits last until advance() reaches them, or their signal aborts. */
class VTime {
  ms = T0;
  #timers: Array<{ at: number; done: () => void }> = [];
  now = (): number => this.ms;
  sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise<void>((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    // A wait of 0 ends at once, as the Worker's own does (src/board.ts sleep).
    if (!(ms > 0)) { resolve(); return; }
    const t = { at: this.ms + ms, done: () => { signal?.removeEventListener('abort', t.done); this.#timers = this.#timers.filter((x) => x !== t); resolve(); } };
    this.#timers.push(t);
    signal?.addEventListener('abort', t.done, { once: true });
  });
  async advance(ms: number): Promise<void> {
    const end = this.ms + ms;
    for (let guard = 0; guard < 100_000; guard++) {
      await settle(2);
      const due = this.#timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.ms = Math.max(this.ms, due.at);
      due.done();
    }
    this.ms = end;
    await settle();
  }
}

/** A kit as the runner sees it; its offers and trades outlive a session, as a store's do. */
class FakeKit {
  readonly network: 'devnet' | 'mainnet';
  readonly address = { pha: 'P2K' + 'F'.repeat(44), base: `0x${'f1'.repeat(20)}` as `0x${string}` };
  offers: LocalOffer[] = [];
  trades: LocalTrade[] = [];
  calls: Array<{ fn: string; arg?: unknown; at: number }> = [];
  running = false;
  policy: Policy | undefined;
  preflightItems: Array<{ name: string; ok: boolean; text: string; code?: string }> = [{ name: 'pins', ok: true, text: 'pinned' }];
  /** A preflight waits for this (a slow board or chain). */
  preflightGate: Promise<void> | null = null;
  /** After its signal aborts, run() takes this long to end: the step in flight finishing (a Base transaction being mined). */
  windDownMs = 0;
  /** Raw units of a token where it holds another amount than the default, and its raw USDC. */
  tokens = new Map<string, bigint>();
  usdc = 10n ** 12n;
  /** What the board says is left of an offer (raw units; its total when not set). */
  left = new Map<number, bigint>();
  /** The price the board lists an offer at, where it is not the record's (a reprice the board never took). */
  boardPrice = new Map<number, string>();
  /** What the next reprices are answered, in turn: an error, thrown before the board took the price. */
  repriceErrors: Error[] = [];
  /** While set, a reprice waits for it, its record written and the board not asked yet. */
  repriceGate: Promise<void> | null = null;
  /** How often the balances and the board's word on an offer were read. */
  reads = { balances: 0, readFunds: 0, heartbeat: 0 };
  #next = 1;
  /** How its run() waits (a last step finishing): the waits of the world that runs it, so that a cut stops them too. */
  constructor(readonly clock: () => number, network: 'devnet' | 'mainnet', public sleep: (ms: number) => Promise<void> = async () => {}) { this.network = network; }
  count(fn: string): number { return this.calls.filter((c) => c.fn === fn).length; }
  #call(fn: string, arg?: unknown) { this.calls.push({ fn, arg, at: this.clock() }); }
  /** As the store's patchOffer: a price joins the history, unless it is the last one there already. */
  #record(o: LocalOffer, price: string) {
    o.price = price;
    if (o.priceHistory.at(-1)?.price !== price) o.priceHistory = [...o.priceHistory, { price, at: this.clock() }];
  }
  readonly board = {
    api: 'https://apiops.saturnx.cc',
    // The board's list: the open offers (of one token, when one is asked for), each at its price there.
    offers: async (q: { symbol?: string } = {}, _o?: unknown) => this.offers.filter((o) => o.closedAt == null && (!q.symbol || o.symbol === q.symbol))
      .map((o) => ({ id: o.id, side: o.side, symbol: o.symbol, status: 'open', price: this.boardPrice.get(o.id) ?? o.price, remaining: (this.left.get(o.id) ?? BigInt(o.tazTotal)).toString() })),
    recent: async () => ({ trades: [], next: null }),
    reference: async () => { throw new Error('no reference on the fake kit'); },
    heartbeat: async (id: number) => {
      this.reads.heartbeat++;
      const o = this.offers.find((x) => x.id === id && x.closedAt == null);
      if (!o) throw new Error(`the fake board has no open offer #${id}`);
      return { offer: { id, status: 'open', price: this.boardPrice.get(id) ?? o.price, remaining: (this.left.get(id) ?? BigInt(o.tazTotal)).toString(), follow: null }, trades: [], waited: false };
    }
  };
  readonly store = {
    listOffers: async () => this.offers.map((o) => ({ ...o, priceHistory: [...o.priceHistory] })),
    listTrades: async () => this.trades.map((t) => ({ ...t })),
    /** A new price in the record alone: the board goes on listing the one it had. */
    patchOffer: async (id: number, patch: { price?: string }): Promise<LocalOffer> => {
      const o = this.offers.find((x) => x.id === id)!;
      if (!this.boardPrice.has(id)) this.boardPrice.set(id, o.price);
      this.#record(o, patch.price!);
      return { ...o, priceHistory: [...o.priceHistory] };
    },
    listPending: async () => []
  };
  readonly pha = {
    balances: async () => {
      this.reads.balances++;
      return new Map(P2P_TOKENS.map((t) => [t.symbol, { raw: this.tokens.get(t.symbol) ?? 10n ** 15n, decimals: t.decimals }]));
    }
  };
  readonly base = {
    readFunds: async () => {
      this.reads.readFunds++;
      return { usdc: this.usdc, allowance: 0n, eth: 10n ** 18n };
    }
  };
  async preflight() {
    this.#call('preflight');
    if (this.preflightGate) await this.preflightGate;
    return { network: this.network, ok: this.preflightItems.every((i) => i.ok), address: this.address, items: this.preflightItems, balances: { pha: null, base: null }, clockSkewS: 0 };
  }
  async postOffer(o: OfferInput): Promise<LocalOffer> {
    this.#call('postOffer', o);
    const raw = (v: string) => tokenToRaw(o.symbol, v).toString();
    const rec: LocalOffer = {
      id: this.#next++, network: this.network, side: o.side, symbol: o.symbol, makerPha: this.address.pha, makerBase: this.address.base,
      tazTotal: raw(o.total), tazMin: raw(o.min), tazMax: raw(o.max), price: usdcToRaw(o.price!).toString(), makerToken: 'ab'.repeat(32), tokenSource: 'client',
      priceHistory: [{ price: usdcToRaw(o.price!).toString(), at: this.clock() }], follow: null, acceptOnTheirOwn: o.acceptOnTheirOwn !== false, mode: o.mode ?? 'standard', createdAt: this.clock(), closedAt: null
    };
    this.offers.push(rec);
    return rec;
  }
  async cancelOffer(id: number) {
    this.#call('cancelOffer', id);
    const o = this.offers.find((x) => x.id === id);
    if (o) o.closedAt = this.clock();
  }
  /** As the kit: a new fixed price for an open offer, kept with the offer's price history before the board is asked; the board takes it. */
  async repriceOffer(id: number, change: { price: string }) {
    this.#call('repriceOffer', { id, ...change });
    const o = this.offers.find((x) => x.id === id && x.closedAt == null);
    if (!o) throw new Error(`the fake board has no open offer #${id}`);
    const before = this.boardPrice.get(id) ?? o.price;
    this.#record(o, usdcToRaw(change.price).toString());
    this.boardPrice.set(id, before);
    if (this.repriceGate) await this.repriceGate;
    const e = this.repriceErrors.shift();
    if (e) throw e;
    this.boardPrice.delete(id);
  }
  async buyUpTo(o: unknown) { this.#call('buyUpTo', o); return []; }
  async sellDownTo(o: unknown) { this.#call('sellDownTo', o); return []; }
  async run(policy?: Policy, signal?: AbortSignal) {
    this.#call('run');
    this.policy = policy;
    this.running = true;
    await new Promise<void>((r) => { if (!signal || signal.aborted) r(); else signal.addEventListener('abort', () => r(), { once: true }); });
    if (this.windDownMs > 0) await this.sleep(this.windDownMs);
    this.#call('ended');
    this.running = false;
  }
  async close() {
    this.#call('close');
    assert.equal(this.running, false, 'close() only once run() has ended');
  }
}

const SELL = { symbol: 'TAZ', total: '30', min: '1', max: '5', price: '1.08' };

// ── The price sources of the entries that track SOUL's price ────────────────

/** Each source's URL, written out here (not taken from the kit): the fake answers these, by origin, path and query, and nothing else. */
const PRICE_URL: Readonly<Record<TrackSource, string>> = {
  coinpaprika: 'https://api.coinpaprika.com/v1/tickers/soul-phantasma',
  coinmarketcap: 'https://pro-api.coinmarketcap.com/public-api/v3/cryptocurrency/quotes/latest?id=2827',
  coingecko: 'https://api.coingecko.com/api/v3/simple/price?ids=phantasma&vs_currencies=usd&include_last_updated_at=true&precision=full',
  kucoin: 'https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=SOUL-USDT',
  gate: 'https://api.gateio.ws/api/v4/spot/tickers?currency_pair=SOUL_USDT'
};
/** CoinMarketCap with a key: its keyed API. */
const CMC_KEYED_URL = 'https://pro-api.coinmarketcap.com/v3/cryptocurrency/quotes/latest?id=2827';

/** The source a request is for, by its URL's origin, path and query (a URL with anything else is no source's). */
function routeOf(url: string): TrackSource | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.username || u.password || u.hash) return null;
  const at = `${u.origin}${u.pathname}${u.search}`;
  if (at === CMC_KEYED_URL) return 'coinmarketcap';
  return (Object.keys(PRICE_URL) as TrackSource[]).find((s) => PRICE_URL[s] === at) ?? null;
}

/** USD text as 1e-12 units, and back. */
const units12 = (usd: string): bigint => {
  const [w, f = ''] = usd.split('.');
  return BigInt(w!) * 10n ** 12n + BigInt(f.padEnd(12, '0'));
};
const text12 = (u: bigint): string => {
  const f = (u % 10n ** 12n).toString().padStart(12, '0').replace(/0+$/, '');
  return `${u / 10n ** 12n}${f ? `.${f}` : ''}`;
};

/** A source's answer, in its own shape, for a price of `usd` (decimal text) at `at` (ms): an exchange's book 1% wide around it. */
function priceBody(s: TrackSource, usd: string, at: number): string {
  const mid = units12(usd);
  const bid = text12(mid - mid / 200n), ask = text12(mid + mid / 200n);
  switch (s) {
    case 'coinpaprika': return JSON.stringify({ id: 'soul-phantasma', name: 'Phantasma', symbol: 'SOUL', last_updated: new Date(at).toISOString().replace(/\.\d{3}Z$/, 'Z'), quotes: { USD: { price: Number(usd) } } });
    case 'coinmarketcap': return JSON.stringify({ data: [{ id: 2827, symbol: 'SOUL', quote: [{ id: 2781, symbol: 'USD', price: Number(usd), last_updated: new Date(at).toISOString() }] }], status: { error_code: '0' } });
    case 'coingecko': return JSON.stringify({ phantasma: { usd: Number(usd), last_updated_at: Math.floor(at / 1000) } });
    case 'kucoin': return JSON.stringify({ code: '200000', data: { price: usd, bestBid: bid, bestAsk: ask } });
    case 'gate': return JSON.stringify([{ currency_pair: 'SOUL_USDT', last: usd, highest_bid: bid, lowest_ask: ask }]);
  }
}

/** What a source answers: a price (USD per SOUL, decimal text), another HTTP status, or no answer at all. */
type PriceAnswer = string | number | 'none';

/**
 * The five price sources on a fake fetch, which a world gives its host: each answers what the test set, at the
 * world's clock; a request to any other URL throws (a wrong host, or a key in a URL, fails the test). Every request is
 * kept with its headers.
 */
class Prices {
  now: () => number = () => T0;
  readonly calls: Array<{ source: TrackSource; url: string; method: string; redirect: string | undefined; headers: Record<string, string>; at: number }> = [];
  readonly unknown: string[] = [];
  readonly answers = new Map<TrackSource, PriceAnswer>();
  set(o: Partial<Record<TrackSource, PriceAnswer>>): this {
    for (const [s, a] of Object.entries(o)) this.answers.set(s as TrackSource, a!);
    return this;
  }
  count(s: TrackSource): number { return this.calls.filter((c) => c.source === s).length; }
  readonly fetch = (async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const s = routeOf(url);
    if (!s) {
      this.unknown.push(url);
      throw new TypeError(`no route for ${url}`);
    }
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => { headers[k] = v; });
    this.calls.push({ source: s, url, method: init.method ?? 'GET', redirect: init.redirect, headers, at: this.now() });
    const a = this.answers.get(s) ?? 'none';
    if (a === 'none') throw new TypeError('fetch failed');
    if (typeof a === 'number') return new Response('{}', { status: a, headers: { 'content-type': 'application/json' } });
    return new Response(priceBody(s, a, this.now()), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

interface World {
  vt: VTime; fleet: Fleet;
  /** The price sources its host's fetch reaches, or null: a host without a fetch. */
  prices: Prices | null;
  /**
   * `alarms`: every time the alarm was set, in order. `failAlarms`: the next so many setAlarm calls fail. `puts`: every
   * key written to the key-value storage, in order. `failPuts`: the next so many writes of the key named fail.
   */
  host: FleetHost & { alarmAt: number | null; lines: string[]; alarms: number[]; failAlarms: number; puts: string[]; failPuts: { key: string; times: number } | null };
  kits: Map<string, FakeKit>; opts: HostedKitOptions[]; failNext: Error[];
  db: DatabaseSync; kvMap: Map<string, unknown>;
  /**
   * Cuts this world off in the middle of whatever it does, as a deploy cuts an object off: nothing of it runs on
   * (none of its waits ever ends, its kits' among them), and whatever of it still reached for the storage or the
   * alarm would throw, as it does for an object that was reset. Its storage and its alarm stay:
   * `world(bots, env, w)` is the object after it.
   */
  cut(): void;
}

/**
 * A fleet on a fake Durable Object. `bots` is bots.json; `env` its vars and secrets; `redeployOf`: the same object's
 * storage, after a deploy; `prices`: the price sources its host's fetch reaches (none: a host without a fetch).
 */
function world(bots: Record<string, unknown>, env: Record<string, unknown> = {}, redeployOf?: World, o: { prices?: Prices } = {}): World {
  const vt = redeployOf?.vt ?? new VTime();
  const db = redeployOf?.db ?? new DatabaseSync(':memory:');
  const kv = redeployOf?.kvMap ?? new Map<string, unknown>();
  const kits = redeployOf?.kits ?? new Map<string, FakeKit>();
  const prices = o.prices ?? redeployOf?.prices ?? null;
  if (prices) prices.now = vt.now;
  const opts: HostedKitOptions[] = [];
  const failNext: Error[] = [];
  let cutOff = false;
  const never = new Promise<void>(() => {});
  /** An object that was reset reaches its storage no more: a test in which it tries fails loudly. */
  const alive = () => { if (cutOff) throw new Error('this object was cut off: it reaches its storage no more'); };
  const host = {
    alarmAt: null as number | null,
    lines: [] as string[],
    alarms: [] as number[],
    failAlarms: 0,
    puts: [] as string[],
    failPuts: null as { key: string; times: number } | null,
    sql: { exec: (q: string, ...b: Array<string | number | null>) => { alive(); const rows = db.prepare(q).all(...b); return { toArray: () => rows }; } },
    kv: {
      get: (k: string) => { alive(); return kv.has(k) ? structuredClone(kv.get(k)) : undefined; },
      put: (k: string, v: unknown) => {
        alive();
        if (host.failPuts && host.failPuts.key === k && host.failPuts.times > 0) { host.failPuts.times--; throw new Error('the storage did not take the write'); }
        host.puts.push(k);
        kv.set(k, structuredClone(v));
      },
      delete: (k: string) => { alive(); return kv.delete(k); },
      keys: (prefix: string) => { alive(); return [...kv.keys()].filter((k) => k.startsWith(prefix)).sort(); }
    },
    setAlarm(at: number) {
      alive();
      if (this.failAlarms > 0) { this.failAlarms--; throw new Error('the storage did not answer'); }
      this.alarms.push(at);
      this.alarmAt = at;
    },
    getAlarm() { alive(); return this.alarmAt; },
    deleteAlarm() { alive(); this.alarmAt = null; },
    env: { CONTROL_TOKEN: 'c'.repeat(40), KIT_ALLOW_MAINNET: '0', MARKET_PHA_KEY: '{"wif":"x"}', MARKET_BASE_KEY: '{"privateKey":"y"}', ...env },
    async makeKit(o: HostedKitOptions): Promise<FleetKit> {
      opts.push(o);
      const failure = failNext.shift();
      if (failure) throw failure;
      const name = (o.store as unknown as { where: string }).where.replace(/^durable-object:/, '').split('/')[0]!;
      let k = kits.get(name);
      if (!k) { k = new FakeKit(vt.now, o.network, (ms) => host.sleep(ms)); kits.set(name, k); }
      return k as unknown as FleetKit;
    },
    now: vt.now,
    sleep: (ms: number, signal?: AbortSignal): Promise<void> => (cutOff ? never : vt.sleep(ms, signal).then(() => (cutOff ? never : undefined))),
    print(line: string) { this.lines.push(line); },
    // The fetch of the kits (which the fake kit never uses) and of the fleet's price reads: the fake sources, or none.
    ...(prices ? { fetch: prices.fetch } : {})
  };
  if (redeployOf) host.alarmAt = redeployOf.host.alarmAt;
  // The kits of the object before this one are this one's now: what they wait for from here on is this world's.
  for (const k of kits.values()) k.sleep = (ms) => host.sleep(ms);
  const fleet = new Fleet(host, loadBots(bots));
  const cut = () => {
    cutOff = true;
    // Its kits' run() ended with it, without a word.
    for (const k of kits.values()) k.running = false;
  };
  return { vt, fleet, host, kits, opts, failNext, db, kvMap: kv, cut, prices };
}

const devnetBot = (o: Record<string, unknown> = {}) => ({ network: 'devnet', offers: [SELL], ...o });
const mainnetBot = (o: Record<string, unknown> = {}) => ({ network: 'mainnet', offers: [SELL], ...o });

/** Run one alarm while virtual time moves on: the session's whole length, and a little more. */
async function session(w: World, ms = SESSION_MS + 5_000): Promise<void> {
  const a = w.fleet.alarm();
  await w.vt.advance(ms);
  await a;
}

describe('bots.json', () => {
  test('bot names and their configs, each checked as a hosted config; a bad one is kept with its error', () => {
    const ok = loadBots({ market: mainnetBot(), 'dev-seller': devnetBot() });
    assert.equal(ok.error, null);
    assert.deepEqual(ok.list.map((b) => [b.name, b.prefix, b.error]), [['market', 'MARKET', null], ['dev-seller', 'DEV_SELLER', null]]);
    assert.match(loadBots({ Market: devnetBot() }).error!, /not a bot name/);
    assert.match(loadBots([]).error!, /JSON object/);
    assert.match(loadBots({}).error!, /names no bot/);
    const bad = loadBots({ market: { ...mainnetBot(), keys: { pha: 'a', base: 'b' } } });
    assert.equal(bad.error, null);
    assert.match(bad.list[0]!.error!, /"keys", which names a file/);
    // Whether a config can be used never depends on the secrets: npm run check-config and the Worker agree.
    const instant = { network: 'devnet', offers: [{ ...SELL, mode: 'instant' }] };
    assert.equal(loadBots({ seller: instant }).list[0]!.error, null);
  });

  test('the BOTS_CONFIG secret: not set, not JSON, or the bots of bots.json', () => {
    assert.match(loadBotsConfig(undefined).error!, /BOTS_CONFIG secret is not set.*npm run deploy/);
    assert.match(loadBotsConfig('  ').error!, /not set/);
    assert.match(loadBotsConfig('{"market": ').error!, /BOTS_CONFIG secret is not JSON/);
    const ok = loadBotsConfig(JSON.stringify({ market: mainnetBot() }));
    assert.equal(ok.error, null);
    assert.deepEqual(ok.list.map((b) => [b.name, b.error]), [['market', null]]);
  });

  test('an instant offer needs the bot\'s API key secret: without it the start is refused, as for a missing key', async () => {
    const w = world({ seller: { network: 'devnet', offers: [{ ...SELL, mode: 'instant' }] } }, { SELLER_PHA_KEY: '{}', SELLER_BASE_KEY: '{}' });
    const r = await w.fleet.start('seller');
    assert.equal(r.status, 409);
    assert.match(String(r.body.error), /Set the secret SELLER_API_KEY first: an instant offer needs an API key/);
    assert.match(String((w.fleet.status().body.bots as Array<{ secrets: string }>)[0]!.secrets), /SELLER_API_KEY/);
    const w2 = world({ seller: { network: 'devnet', offers: [{ ...SELL, mode: 'instant' }] } }, { SELLER_PHA_KEY: '{}', SELLER_BASE_KEY: '{}', SELLER_API_KEY: 'sat_y' });
    assert.equal((await w2.fleet.start('seller')).status, 200);
  });
});

describe('start: the gates, then running', () => {
  test('a mainnet bot needs its start\'s yes and KIT_ALLOW_MAINNET, as npm run market needs --mainnet and KIT_ALLOW_MAINNET=1', async () => {
    const w = world({ market: mainnetBot() });
    assert.equal((await w.fleet.start('market')).status, 409);
    assert.match(String((await w.fleet.start('market')).body.error), /\{"mainnet": true\}/);
    const r = await w.fleet.start('market', { mainnet: true });
    assert.equal(r.status, 409);
    assert.match(String(r.body.error), /KIT_ALLOW_MAINNET = "1"/);
    assert.equal(w.opts.length, 0, 'nothing built, nothing read');
    // On mainnet the board takes nothing from a bot without an API key: it says so instead of running for nothing.
    const w1 = world({ market: mainnetBot() }, { KIT_ALLOW_MAINNET: '1' }), noKey = await w1.fleet.start('market', { mainnet: true });
    assert.equal(noKey.status, 409);
    assert.match(String(noKey.body.error), /^Set the secret MARKET_API_KEY first \(npx wrangler secret put MARKET_API_KEY\)/);
    assert.equal(w1.opts.length, 0, 'no kit was made for it');
    const w2 = world({ market: mainnetBot() }, { KIT_ALLOW_MAINNET: '1', MARKET_API_KEY: 'sat_made_up' });
    const ok = await w2.fleet.start('market', { mainnet: true });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(w2.opts[0]!.allowMainnet, true);
    assert.deepEqual(w2.opts[0]!.env, { KIT_ALLOW_MAINNET: '1' });
    assert.equal(w2.host.alarmAt, T0 + NEXT_MS, 'its first session within a second');
    // A devnet bot refuses the mainnet yes.
    const w3 = world({ seller: devnetBot() }, { SELLER_PHA_KEY: '{}', SELLER_BASE_KEY: '{}' });
    assert.match(String((await w3.fleet.start('seller', { mainnet: true })).body.error), /config is for devnet/);
  });

  test('missing secrets, a failed preflight item and an unknown bot refuse the start; nothing runs', async () => {
    const w = world({ seller: devnetBot() });
    const r = await w.fleet.start('seller');
    assert.equal(r.status, 409);
    assert.match(String(r.body.error), /SELLER_PHA_KEY and SELLER_BASE_KEY/);
    assert.equal((await w.fleet.start('nobody')).status, 404);
    const w2 = world({ market: devnetBot() });
    const kit = new FakeKit(w2.vt.now, 'devnet');
    kit.preflightItems = [{ name: 'board', ok: false, text: 'P2P is off on devnet at this board.' }];
    w2.kits.set('market', kit);
    const b = await w2.fleet.start('market');
    assert.equal(b.status, 409);
    assert.deepEqual(b.body.blocking, ['board']);
    assert.ok((b.body.lines as string[]).some((l) => /preflight FAIL board: P2P is off/.test(l)));
    assert.equal(w2.host.alarmAt, null);
    assert.equal(w2.fleet.status().body.bots instanceof Array && (w2.fleet.status().body.bots as Array<{ mode: string }>)[0]!.mode, 'stopped');
    assert.equal(kit.count('close'), 1, 'the preflight\'s kit closed');
  });

  test('the kit it builds: keys from the secrets, the store in the object\'s SQLite under the bot\'s name, no long-polls', async () => {
    const w = world({ market: devnetBot() }, { MARKET_API_KEY: '  sat_abc  ', MARKET_STORE_KEY: 'ab'.repeat(32) + '\n' });
    assert.equal((await w.fleet.start('market')).status, 200);
    const o = w.opts[0]!;
    assert.deepEqual(o.keys, { pha: '{"wif":"x"}', base: '{"privateKey":"y"}', names: { pha: 'MARKET_PHA_KEY', base: 'MARKET_BASE_KEY' } });
    assert.equal(o.store.where, 'durable-object:market/devnet');
    assert.equal(o.storeKey, 'ab'.repeat(32));
    assert.equal(o.apiKey, '  sat_abc  ', 'trimmed by the kit');
    assert.equal(o.internals?.pollWaitS, 0);
    assert.deepEqual(o.internals?.argv, []);
    assert.equal(o.allowMainnet, undefined);
  });
});

describe('sessions: an alarm runs every running bot for SESSION_MS, then sets the next', () => {
  test('a session lists the offers and runs run(); its end is a pause (nothing cancelled); the next session lists nothing twice', async () => {
    const w = world({ market: devnetBot() });
    await w.fleet.start('market');
    const a = w.fleet.alarm();
    await w.vt.advance(1_000);
    assert.equal(w.host.alarmAt, T0 + DEADMAN_MS, 'the backstop alarm, set as the session starts');
    const kit = w.kits.get('market')!;
    assert.equal(kit.count('postOffer'), 1);
    assert.equal(kit.running, true);
    assert.equal(w.fleet.status().body.bots instanceof Array && (w.fleet.status().body.bots as Array<{ sessionRunning: boolean }>)[0]!.sessionRunning, true);
    await w.vt.advance(SESSION_MS + 5_000);
    await a;
    assert.equal(kit.running, false, 'run() ended with the session');
    assert.equal(kit.count('cancelOffer'), 0, 'a pause cancels nothing');
    assert.ok(w.host.alarmAt !== null && w.host.alarmAt <= w.vt.now() + NEXT_MS, 'the next session within a second of this one\'s end');
    await session(w);
    assert.equal(kit.count('postOffer'), 1, 'its offer is still listed: nothing posted twice');
    assert.equal(kit.count('run'), 2);
    assert.equal(kit.count('close'), 3, 'the preflight\'s kit and each session\'s kit closed');
    const st = w.fleet.status().body.bots as Array<Record<string, unknown>>;
    assert.deepEqual(st[0]!.openOffers, [1]);
    assert.equal(st[0]!.mode, 'running');
  });

  test('sizeFromBalances: one look at the balances per sizeEveryS, however many sessions; a changed offer, turning it off and on, and a start look at once; status says when', async () => {
    const SIZED = { offers: [SELL], sizeFromBalances: true, sizeEveryS: 3_600 };
    const totals = (kit: FakeKit) => kit.calls.filter((c) => c.fn === 'postOffer').map((c) => (c.arg as OfferInput).total);
    const w = world({ market: devnetBot(SIZED) });
    await w.fleet.start('market');
    const kit = w.kits.get('market')!;
    kit.tokens.set('TAZ', tokenToRaw('TAZ', '12.345'));
    assert.equal(w.kvMap.has('size:market'), false);
    assert.deepEqual((w.fleet.status().body.bots as Array<Record<string, unknown>>)[0]!.sizing, { everyS: 3_600, lastLookAt: null, nextLookAt: null, lastLook: null }, 'no look yet: its next session looks');
    await session(w);
    assert.deepEqual(totals(kit), ['12.34'], 'listed at what it holds, under the config\'s 30');
    assert.equal(kit.reads.balances, 1);
    const kept = w.kvMap.get('size:market') as { of: string; at: number; lookedAt: number; said: string };
    assert.equal(kept.said, 'Sized the offers from the balances: 1 listed. The next look is in 3600 s.');
    assert.equal(kept.at, kept.lookedAt, 'a look that decided everything counts from its own time');
    // Eight more sessions, 55 minutes in all: the look is not due, and no session reads a balance at its start.
    for (let i = 0; i < 8; i++) await session(w);
    assert.equal(kit.count('run'), 9);
    assert.deepEqual(kit.reads, { balances: 1, readFunds: 0, heartbeat: 0 }, 'nine sessions, one look');
    const st = (w.fleet.status().body.bots as Array<Record<string, unknown>>)[0]!;
    assert.deepEqual(st.sizing, { everyS: 3_600, lastLookAt: new Date(kept.lookedAt).toISOString(), nextLookAt: new Date(kept.lookedAt + 3_600_000).toISOString(), lastLook: kept.said });
    assert.deepEqual(st.offers, ['at most sell 30 TAZ (1 to 5 per trade) at 1.08 mUSDC'], 'the config\'s total is the most it lists');
    assert.deepEqual(st.listedOffers, ['#1 sell 12.34 TAZ'], 'and status says what is listed');
    assert.deepEqual(st.openOffers, [1]);
    // The balance fell meanwhile. Once the hour is over the look comes, once, and the offer is listed again at what the bot holds.
    kit.tokens.set('TAZ', tokenToRaw('TAZ', '8'));
    for (let i = 0; i < 3; i++) await session(w);
    assert.equal(kit.reads.balances, 2);
    assert.deepEqual(totals(kit), ['12.34', '8']);
    assert.equal(kit.count('cancelOffer'), 1);
    assert.ok((w.kvMap.get('size:market') as { lookedAt: number }).lookedAt >= kept.lookedAt + 3_600_000);
    // A deploy with another total: what was kept is for another config, so the next session looks at once.
    const w2 = world({ market: devnetBot({ ...SIZED, offers: [{ ...SELL, total: '40' }] }) }, {}, w);
    assert.deepEqual((w2.fleet.status().body.bots as Array<Record<string, unknown>>)[0]!.sizing, { everyS: 3_600, lastLookAt: null, nextLookAt: null, lastLook: null });
    await session(w2);
    assert.equal(kit.reads.balances, 3);
    assert.deepEqual(totals(kit), ['12.34', '8'], 'the offer at 8 TAZ is still its entry: nothing listed again');
    // A deploy with the same config: nothing is read.
    const w3 = world({ market: devnetBot({ ...SIZED, offers: [{ ...SELL, total: '40' }] }) }, {}, w2);
    await session(w3);
    assert.equal(kit.reads.balances, 3);
    // Turned off: nothing is kept (and the offer goes back to the config's total, whatever the bot holds).
    const w4 = world({ market: devnetBot({ offers: [{ ...SELL, total: '40' }] }) }, {}, w3);
    await session(w4);
    assert.equal(w4.kvMap.has('size:market'), false);
    assert.deepEqual(totals(kit), ['12.34', '8', '40']);
    assert.equal((w4.fleet.status().body.bots as Array<Record<string, unknown>>)[0]!.sizing, undefined);
    // Turned on again: it looks at once, though the last look was minutes ago.
    const w5 = world({ market: devnetBot({ ...SIZED, offers: [{ ...SELL, total: '40' }] }) }, {}, w4);
    const before = kit.reads.balances;
    await session(w5);
    assert.equal(kit.reads.balances, before + 1);
    assert.deepEqual(totals(kit), ['12.34', '8', '40', '8']);
    assert.equal(w5.kvMap.has('size:market'), true);
    // A halt, then a start: the start forgets the last look, so its first session looks (whatever moved meanwhile).
    await w5.fleet.halt('market');
    const halted = (w5.fleet.status().body.bots as Array<{ sizing: { lastLookAt: string | null; nextLookAt: string | null } }>)[0]!.sizing;
    assert.ok(halted.lastLookAt !== null && halted.nextLookAt === null, 'a bot that does not run names no next look');
    assert.equal((await w5.fleet.start('market')).status, 200);
    assert.equal(w5.kvMap.has('size:market'), false);
    const read = kit.reads.balances;
    await session(w5);
    assert.equal(kit.reads.balances, read + 1);
  });

  test('a recurring order keeps its time across sessions: no early take when a session starts', async () => {
    const w = world({ market: devnetBot({ take: { symbol: 'TAZ', amount: '2', maxPrice: '1.10', everyS: 3_600 } }) });
    await w.fleet.start('market');
    await session(w);
    const kit = w.kits.get('market')!;
    assert.equal(kit.count('buyUpTo'), 1, 'the first order, in the first session');
    for (let i = 0; i < 4; i++) await session(w);
    assert.equal(kit.count('buyUpTo'), 1, 'five sessions later (30 minutes), not due yet');
    for (let i = 0; i < 6; i++) await session(w);
    assert.equal(kit.count('buyUpTo'), 2, 'an hour after the first');
  });

  test('stop: the running session cancels the offers and, once every trade has finished, the bot is stopped and no alarm is left', async () => {
    const w = world({ market: devnetBot() });
    await w.fleet.start('market');
    const kit = w.kits.get('market') ?? new FakeKit(w.vt.now, 'devnet');
    const a = w.fleet.alarm();
    await w.vt.advance(1_000);
    const k = w.kits.get('market')!;
    k.trades = [{ id: 7, status: 'pha_locked' } as unknown as LocalTrade];
    const r = await w.fleet.stop('market');
    assert.equal(r.body.mode, 'stopping');
    await w.vt.advance(10_000);
    assert.equal(k.count('cancelOffer'), 1, 'its offer cancelled at once');
    assert.equal(await k.policy!.accept!({} as Trade, { offer: {} as LocalOffer, checks: { ok: true } }), false, 'no take accepted while stopping');
    await w.vt.advance(SESSION_MS);
    await a;
    assert.equal((w.fleet.status().body.bots as Array<{ mode: string }>)[0]!.mode, 'stopping', 'a trade still runs: still stopping');
    assert.notEqual(w.host.alarmAt, null, 'so the sessions go on');
    // The next session finishes it.
    const b = w.fleet.alarm();
    await w.vt.advance(20_000);
    k.trades = [{ id: 7, status: 'done', endedAt: w.vt.now() } as unknown as LocalTrade];
    await w.vt.advance(20_000);
    await b;
    const st = (w.fleet.status().body.bots as Array<{ mode: string; note: string }>)[0]!;
    assert.equal(st.mode, 'stopped');
    assert.match(st.note, /Stopped cleanly/);
    assert.equal(w.host.alarmAt, null, 'no alarm while every bot is stopped');
    assert.equal(k.count('postOffer'), 1, 'never listed again');
    void kit;
  });

  test('halt: the session ends at once, nothing is cancelled, the bot is stopped', async () => {
    const w = world({ market: devnetBot() });
    await w.fleet.start('market');
    const a = w.fleet.alarm();
    await w.vt.advance(1_000);
    const k = w.kits.get('market')!;
    k.trades = [{ id: 9, status: 'base_locked' } as unknown as LocalTrade];
    const r = await w.fleet.halt('market');
    assert.equal(r.body.mode, 'stopped');
    assert.match(String(r.body.note), /start it again soon/);
    await w.vt.advance(5_000);
    await a;
    assert.equal(k.running, false);
    assert.equal(k.count('cancelOffer'), 0);
    assert.equal(w.host.alarmAt, null);
    assert.equal((await w.fleet.halt('market')).body.note, 'It is stopped.');
    // Started again, it resumes: the same store (the fake kit's offers), no offer posted twice.
    assert.equal((await w.fleet.start('market')).status, 200);
    await session(w);
    assert.equal(k.count('postOffer'), 1);
  });

  test('a session that cannot start waits 60 s, then twice as long after each failure; a session that runs clears the wait', async () => {
    const w = world({ market: devnetBot() });
    await w.fleet.start('market');
    w.failNext.push(new Error('Could not read the Base RPC\'s chain id.'), new Error('again'));
    await session(w, 1_000);
    let st = (w.fleet.status().body.bots as Array<Record<string, unknown>>)[0]!;
    assert.equal(st.mode, 'running', 'its state does not change');
    assert.equal(st.failures, 1);
    assert.match(String(st.lastError), /chain id/);
    assert.equal(w.host.alarmAt, w.vt.now() - 1_000 + BACKOFF_MS, 'the next try in 60 s');
    await w.vt.advance(BACKOFF_MS);
    await session(w, 1_000);
    st = (w.fleet.status().body.bots as Array<Record<string, unknown>>)[0]!;
    assert.equal(st.failures, 2);
    assert.equal(w.host.alarmAt, w.vt.now() - 1_000 + 2 * BACKOFF_MS);
    // An alarm that comes before the wait is over runs nothing for it.
    const built = w.opts.length;
    await session(w, 1_000);
    assert.equal(w.opts.length, built, 'no kit built before the wait is over');
    await w.vt.advance(2 * BACKOFF_MS);
    await session(w);
    st = (w.fleet.status().body.bots as Array<Record<string, unknown>>)[0]!;
    assert.equal(st.failures, undefined, 'cleared by a session that ran');
    assert.equal(st.lastError, undefined);
    assert.ok(w.host.lines.some((l) => /This session could not run: Could not read the Base RPC/.test(l)));
  });

  test('two bots in one session; a bot started while a session runs joins it; stopping one leaves the other running', async () => {
    const w = world({ seller: devnetBot(), buyer: devnetBot({ offers: [], bids: [SELL] }) },
      { SELLER_PHA_KEY: '{}', SELLER_BASE_KEY: '{}', BUYER_PHA_KEY: '{}', BUYER_BASE_KEY: '{}' });
    await w.fleet.start('seller');
    const a = w.fleet.alarm();
    await w.vt.advance(10_000);
    assert.equal(w.kits.get('buyer'), undefined);
    await w.fleet.start('buyer');
    await w.vt.advance(JOIN_POLL_MS + 1_000);
    assert.equal(w.kits.get('buyer')!.running, true, 'the buyer joined the running session');
    await w.fleet.stop('seller');
    await w.vt.advance(10_000);
    assert.equal(w.kits.get('seller')!.running, false, 'the seller stopped (no trade to finish)');
    assert.equal(w.kits.get('buyer')!.running, true, 'the buyer runs on');
    await w.vt.advance(SESSION_MS);
    await a;
    const modes = Object.fromEntries((w.fleet.status().body.bots as Array<{ name: string; mode: string }>).map((b) => [b.name, b.mode]));
    assert.deepEqual(modes, { seller: 'stopped', buyer: 'running' });
    assert.notEqual(w.host.alarmAt, null);
  });

  test('wake (the cron): an alarm for a running bot when none is set; none while every bot is stopped', async () => {
    const w = world({ market: devnetBot() });
    await w.fleet.wake();
    assert.equal(w.host.alarmAt, null);
    await w.fleet.start('market');
    w.host.alarmAt = null;
    await w.fleet.wake();
    assert.equal(w.host.alarmAt, T0 + NEXT_MS);
    w.host.alarmAt = T0 + 999_999;
    await w.fleet.wake();
    assert.equal(w.host.alarmAt, T0 + 999_999, 'an alarm already set is left as it is');
  });
});

describe('the watchdog: an alarm at work keeps the alarm ahead of itself, so a session cut off is soon followed', () => {
  const ahead = (w: World) => w.host.alarmAt! - w.vt.now();
  const cutLines = (w: World) => w.host.lines.filter((l) => /was cut off in the middle of a session/.test(l));

  test('the alarm is moved on every WATCH_EVERY_MS and is never more than DEADMAN_MS ahead; the session\'s end sets the next one', async () => {
    const w = world({ market: devnetBot() });
    await w.fleet.start('market');
    const a = w.fleet.alarm();
    await w.vt.advance(1_000);
    assert.equal(w.host.alarmAt, T0 + DEADMAN_MS);
    assert.deepEqual(w.kvMap.get('work'), { cuts: 0 }, 'its note, in storage while it is at work');
    for (let t = 1_000; t + 3_000 < SESSION_MS; t += 3_000) {
      await w.vt.advance(3_000);
      assert.ok(ahead(w) <= DEADMAN_MS, 'never further ahead than DEADMAN_MS');
      assert.ok(ahead(w) > DEADMAN_MS - WATCH_EVERY_MS - JOIN_POLL_MS, `never left behind (${ahead(w)} ms ahead)`);
    }
    // One move per WATCH_EVERY_MS, not one per turn of its loop: each is a write to the object's storage.
    const moves = w.host.alarms.filter((at) => at > T0 + DEADMAN_MS).length;
    assert.ok(moves >= SESSION_MS / WATCH_EVERY_MS - 2 && moves <= SESSION_MS / WATCH_EVERY_MS, `${moves} moves in one session`);
    // The start's alarm, the alarm's first, then one every WATCH_EVERY_MS.
    assert.deepEqual(w.host.alarms.slice(0, 5), [T0 + NEXT_MS, ...[0, 1, 2, 3].map((i) => T0 + i * WATCH_EVERY_MS + DEADMAN_MS)]);
    await w.vt.advance(10_000);
    await a;
    assert.ok(w.host.alarmAt !== null && w.host.alarmAt <= w.vt.now() + NEXT_MS, 'the next session within a second of this one\'s end');
    assert.equal(w.kvMap.has('work'), false, 'its note is gone: it reached its end');
    assert.equal(cutLines(w).length, 0);
    assert.equal(w.host.puts.filter((k) => k === 'work').length, 1, 'the note is written once: an alarm that follows no cut has no count to set back');
  });

  test('a session cut off (a deploy) is followed by the next within DEADMAN_MS: nothing is listed twice, and its lines say what happened', async () => {
    const bots = { market: devnetBot() };
    const w = world(bots);
    await w.fleet.start('market');
    void w.fleet.alarm();
    await w.vt.advance(95_000);
    const kit = w.kits.get('market')!;
    assert.equal(kit.count('postOffer'), 1);
    assert.equal(kit.running, true);
    // The cut: the object is gone in the middle of its session. Its storage stays, and the alarm in it.
    w.cut();
    const cutAt = w.vt.now();
    const w2 = world(bots, {}, w);
    assert.ok(w2.host.alarmAt! > cutAt + DEADMAN_MS - WATCH_EVERY_MS - JOIN_POLL_MS && w2.host.alarmAt! <= cutAt + DEADMAN_MS, 'the alarm in storage: at most DEADMAN_MS after the cut');
    await w2.vt.advance(w2.host.alarmAt! - cutAt);
    const b = w2.fleet.alarm();
    await w2.vt.advance(1_000);
    assert.equal(kit.count('run'), 2, 'the next session runs the bot again');
    assert.equal(kit.running, true);
    assert.equal(kit.count('postOffer'), 1, 'its offer is still listed: nothing posted twice');
    assert.equal(kit.count('cancelOffer'), 0);
    assert.equal(cutLines(w2).length, 1);
    assert.match(cutLines(w2)[0]!, /^\[market\] \S+ \[market\] The object was cut off in the middle of a session \(a deploy, or Cloudflare restarting it\): this session takes over\.$/);
    assert.equal(ahead(w2), DEADMAN_MS - 1_000, 'and it keeps its own watchdog, as long as the first');
    assert.deepEqual(w2.kvMap.get('work'), { cuts: 1 });
    await w2.vt.advance(PROVEN_MS - 3_000);
    assert.deepEqual(w2.kvMap.get('work'), { cuts: 1 }, 'still counted two seconds before it has run for PROVEN_MS');
    await w2.vt.advance(2_000);
    assert.deepEqual(w2.kvMap.get('work'), { cuts: 0 }, 'it has run for PROVEN_MS: the count starts again');
    assert.equal(w2.host.lines.filter((l) => /No cut for/.test(l)).length, 0, 'its watchdog was short all along: nothing to say');
    await w2.vt.advance(SESSION_MS + 5_000 - PROVEN_MS);
    await b;
    assert.equal(w2.kvMap.has('work'), false);
    // The session after it follows one that reached its end: it has nothing to say.
    await session(w2);
    assert.equal(cutLines(w2).length, 1);
    assert.equal(kit.count('run'), 3);
    assert.equal(kit.count('postOffer'), 1);
    assert.equal(w.host.alarms.length < 12, true, 'the object that was cut off set no alarm after its cut');
  });

  test('sessions cut off one after another come further apart, up to DEADMAN_MAX_MS; one that reaches its end clears the count', async () => {
    const bots = { market: devnetBot() };
    let w = world(bots);
    await w.fleet.start('market');
    const aheads: number[] = [];
    for (let i = 0; i < 10; i++) {
      void w.fleet.alarm();
      await w.vt.advance(1_000);
      aheads.push(ahead(w) + 1_000);
      // An alarm that came while this one is at work would move the watchdog on by the same distance, and no more.
      await w.fleet.alarm();
      assert.equal(ahead(w), aheads[i]);
      // Its moves keep that distance.
      await w.vt.advance(25_000);
      assert.ok(ahead(w) <= aheads[i]! && ahead(w) > aheads[i]! - WATCH_EVERY_MS - JOIN_POLL_MS, `alarm ${i}: ${ahead(w)} ms ahead`);
      w.cut();
      w = world(bots, {}, w);
    }
    const D = DEADMAN_MS;
    assert.equal(CUTS_IN_A_ROW, 3);
    assert.deepEqual(aheads, [D, D, D, 2 * D, 4 * D, 8 * D, 16 * D, DEADMAN_MAX_MS, DEADMAN_MAX_MS, DEADMAN_MAX_MS]);
    assert.equal(DEADMAN_MAX_MS > 15 * 60_000, true, 'past an alarm\'s 15 minutes');
    // The eleventh reaches its end.
    const a = w.fleet.alarm();
    await w.vt.advance(1_000);
    assert.equal(ahead(w) + 1_000, DEADMAN_MAX_MS);
    assert.match(cutLines(w)[0]!, /\[market\] The object was cut off in the middle of a session 10 times in a row: this session takes over\. Should it be cut off within the next 60 s too, the next session starts only within 930 s of that; after them, within 30 s again\.$/);
    await w.vt.advance(SESSION_MS + 5_000);
    await a;
    assert.ok(w.host.alarmAt !== null && w.host.alarmAt <= w.vt.now() + NEXT_MS);
    const b = w.fleet.alarm();
    await w.vt.advance(1_000);
    assert.equal(ahead(w) + 1_000, D, 'the count is cleared: the watchdog is short again');
    assert.equal(cutLines(w).length, 1);
    await w.vt.advance(SESSION_MS + 5_000);
    await b;
  });

  test('an alarm that has been at work for PROVEN_MS sets the count back: its long watchdog is short again at that very turn, and it says so', async () => {
    const bots = { market: devnetBot() };
    let w = world(bots);
    await w.fleet.start('market');
    // Four alarms cut off one after another, each 20 s in.
    for (let i = 0; i < 4; i++) {
      void w.fleet.alarm();
      await w.vt.advance(20_000);
      w.cut();
      w = world(bots, {}, w);
    }
    const startedAt = w.vt.now();
    void w.fleet.alarm();
    await w.vt.advance(1_000);
    assert.equal(ahead(w) + 1_000, 4 * DEADMAN_MS);
    assert.deepEqual(w.kvMap.get('work'), { cuts: 4 });
    assert.match(cutLines(w)[0]!, /The object was cut off in the middle of a session 4 times in a row: this session takes over\. Should it be cut off within the next 60 s too, the next session starts only within 120 s of that; after them, within 30 s again\.$/);
    const proven = (x: World) => x.host.lines.filter((l) => /No cut for/.test(l));
    // Two moves fail (at 10 s and 12 s), so the moves that follow come at 14 s, 24 s, ... 54 s, 64 s: none at 60 s.
    await w.vt.advance(8_000);
    w.host.failAlarms = 2;
    await w.vt.advance(6_000);
    assert.equal(w.host.alarmAt, startedAt + 14_000 + 4 * DEADMAN_MS);
    await w.vt.advance(PROVEN_MS - 3_000 - 14_000 - 4_000);
    assert.deepEqual(w.kvMap.get('work'), { cuts: 4 }, 'six seconds before PROVEN_MS it still counts');
    assert.ok(ahead(w) > 4 * DEADMAN_MS - WATCH_EVERY_MS - JOIN_POLL_MS, 'with its long watchdog');
    assert.equal(proven(w).length, 0);
    await w.vt.advance(4_000);
    assert.deepEqual(w.kvMap.get('work'), { cuts: 4 }, 'and two seconds before it');
    assert.equal(proven(w).length, 0);
    await w.vt.advance(2_000);
    assert.equal(w.vt.now(), startedAt + PROVEN_MS);
    assert.deepEqual(w.kvMap.get('work'), { cuts: 0 }, 'at PROVEN_MS the count starts again');
    assert.equal(ahead(w), DEADMAN_MS, 'and the alarm is moved to the short distance at that very turn');
    assert.equal(proven(w).length, 1);
    assert.match(proven(w)[0]!, /^\[market\] \S+ \[market\] No cut for 60 s: should the object be cut off now, the next session starts within 30 s again\.$/);
    // It stays short, and says it once.
    for (let i = 0; i < 10; i++) {
      await w.vt.advance(3_000);
      assert.ok(ahead(w) <= DEADMAN_MS && ahead(w) > DEADMAN_MS - WATCH_EVERY_MS - JOIN_POLL_MS, `${ahead(w)} ms ahead`);
    }
    assert.equal(proven(w).length, 1);
    assert.deepEqual(w.kvMap.get('work'), { cuts: 0 });
    assert.equal(w.host.puts.filter((k) => k === 'work').length, 2, 'the note was written twice: at the alarm\'s start, and when the count was set back');
    // An alarm that came meanwhile would move the watchdog on by the short distance too.
    await w.fleet.alarm();
    assert.equal(ahead(w), DEADMAN_MS);
    // Cut off now, it is the first of a new count.
    w.cut();
    const cutAt = w.vt.now();
    w = world(bots, {}, w);
    assert.ok(w.host.alarmAt! > cutAt && w.host.alarmAt! <= cutAt + DEADMAN_MS);
    void w.fleet.alarm();
    await w.vt.advance(1_000);
    assert.deepEqual(w.kvMap.get('work'), { cuts: 1 });
    assert.equal(ahead(w) + 1_000, DEADMAN_MS);
    assert.match(cutLines(w)[0]!, /The object was cut off in the middle of a session \(a deploy, or Cloudflare restarting it\): this session takes over\.$/);
  });

  test('a note that cannot be written when the count is to be set back changes nothing: the sessions run on, and the next turn sets it back', async () => {
    const bots = { market: devnetBot() };
    let w = world(bots);
    await w.fleet.start('market');
    for (let i = 0; i < 4; i++) {
      void w.fleet.alarm();
      await w.vt.advance(20_000);
      w.cut();
      w = world(bots, {}, w);
    }
    let failed: unknown = null;
    const a = w.fleet.alarm().catch((e: unknown) => { failed = e; });
    await w.vt.advance(PROVEN_MS - 1_000);
    w.host.failPuts = { key: 'work', times: 2 };
    await w.vt.advance(1_000);
    assert.deepEqual(w.kvMap.get('work'), { cuts: 4 }, 'the write at 60 s failed');
    assert.ok(ahead(w) > DEADMAN_MS, 'so its watchdog is still the long one');
    assert.equal(w.kits.get('market')!.running, true, 'and its session runs on');
    await w.vt.advance(2_000);
    assert.deepEqual(w.kvMap.get('work'), { cuts: 4 }, 'so did the one at 62 s');
    await w.vt.advance(2_000);
    assert.deepEqual(w.kvMap.get('work'), { cuts: 0 }, 'the one at 64 s is kept');
    assert.equal(ahead(w), DEADMAN_MS);
    assert.equal(w.host.lines.filter((l) => /No cut for/.test(l)).length, 1, 'said once, when it was so');
    assert.equal(failed, null);
    await w.vt.advance(SESSION_MS);
    await a;
    assert.equal(failed, null);
    assert.equal(w.kvMap.has('work'), false);
  });

  test('deploys a few minutes apart are each followed within DEADMAN_MS, however many: each cuts a session that had shown it runs', async () => {
    const bots = { market: devnetBot() };
    /** The object as the platform runs it, until `until`: its alarm fires when it is due, one at a time. */
    const drive = async (x: World, until: number): Promise<void> => {
      let atWork = false;
      while (x.vt.now() < until) {
        if (!atWork && x.host.alarmAt !== null && x.host.alarmAt <= x.vt.now()) {
          atWork = true;
          void x.fleet.alarm().then(() => { atWork = false; });
        }
        await x.vt.advance(1_000);
      }
    };
    let w = world(bots);
    await w.fleet.start('market');
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      await drive(w, w.vt.now() + 5 * 60_000);
      assert.deepEqual(w.kvMap.get('work'), { cuts: 0 }, `deploy ${i + 1} cuts a session that has run for over a minute: nothing is counted`);
      w.cut();
      const cutAt = w.vt.now();
      w = world(bots, {}, w);
      waits.push(w.host.alarmAt! - cutAt);
    }
    assert.ok(waits.every((ms) => ms > 0 && ms <= DEADMAN_MS), `the next session after each of 8 deploys: ${waits.map((ms) => ms / 1000).join(', ')} s`);
    const kit = w.kits.get('market')!;
    assert.equal(kit.count('run'), 8, 'one session per deploy so far');
    assert.equal(kit.count('postOffer'), 1, 'and its offer was listed once');
    await drive(w, w.vt.now() + 60_000);
    assert.equal(kit.count('run'), 9);
    assert.match(cutLines(w)[0]!, /The object was cut off in the middle of a session \(a deploy/);
  });

  test('the second cut in a row says so; its watchdog is as short as ever, so it says no more', async () => {
    const bots = { market: devnetBot() };
    let w = world(bots);
    await w.fleet.start('market');
    for (let i = 0; i < 2; i++) {
      void w.fleet.alarm();
      await w.vt.advance(40_000);
      w.cut();
      w = world(bots, {}, w);
    }
    void w.fleet.alarm();
    await w.vt.advance(1_000);
    assert.match(cutLines(w)[0]!, /\[market\] The object was cut off in the middle of a session 2 times in a row: this session takes over\.$/);
    assert.equal(ahead(w) + 1_000, DEADMAN_MS);
  });

  test('the watchdog is kept after the session\'s end too: through a last step of five minutes, and through an extra session\'s own last step', async () => {
    const held = (w: World, when: string) => assert.ok(ahead(w) <= DEADMAN_MS && ahead(w) > DEADMAN_MS - WATCH_EVERY_MS - JOIN_POLL_MS, `${when}: ${ahead(w)} ms ahead at +${w.vt.now() - T0} ms`);
    // One bot whose last step takes five minutes: far past the session's end, and past the extra sessions' time.
    const one = world({ market: devnetBot() });
    await one.fleet.start('market');
    const a = one.fleet.alarm();
    await one.vt.advance(1_000);
    one.kits.get('market')!.windDownMs = 5 * 60_000;
    let done = false;
    void a.then(() => { done = true; });
    await one.vt.advance(SESSION_MS - 1_000);
    for (let t = 0; t + 3_000 < 5 * 60_000; t += 3_000) {
      await one.vt.advance(3_000);
      assert.equal(done, false, 'the alarm is still at work');
      held(one, 'a last step');
    }
    assert.ok(one.vt.now() > T0 + SESSION_MS + OVERLAP_MS);
    await one.vt.advance(10_000);
    await a;
    assert.ok(one.host.alarmAt !== null && one.host.alarmAt <= one.vt.now() + NEXT_MS);
    assert.equal(one.kvMap.has('work'), false);
    // Two bots: the buyer's session ends, it goes on in an extra session while the seller finishes its last step
    // (90 s), and that extra session then has a last step of its own (60 s more), with no regular session left.
    const two = world({ seller: devnetBot(), buyer: devnetBot({ offers: [], bids: [SELL] }) },
      { SELLER_PHA_KEY: '{}', SELLER_BASE_KEY: '{}', BUYER_PHA_KEY: '{}', BUYER_BASE_KEY: '{}' });
    const t0 = two.vt.now();
    await two.fleet.start('seller');
    await two.fleet.start('buyer');
    const b = two.fleet.alarm();
    await two.vt.advance(5_000);
    two.kits.get('seller')!.windDownMs = 90_000;
    two.kits.get('buyer')!.windDownMs = 60_000;
    let over = false;
    void b.then(() => { over = true; });
    await two.vt.advance(SESSION_MS - 5_000);
    for (let t = 0; t + 3_000 < 150_000; t += 3_000) {
      await two.vt.advance(3_000);
      assert.equal(over, false, `still at work ${t + 3_000} ms after the session's end`);
      assert.ok(ahead(two) <= DEADMAN_MS && ahead(two) > DEADMAN_MS - WATCH_EVERY_MS - JOIN_POLL_MS, `${ahead(two)} ms ahead at +${two.vt.now() - t0} ms`);
    }
    assert.equal(two.kits.get('buyer')!.count('run'), 2, 'the buyer had an extra session');
    await two.vt.advance(10_000);
    await b;
    assert.ok(two.host.alarmAt !== null && two.host.alarmAt <= two.vt.now() + NEXT_MS);
  });

  test('a session cut off while a bot finishes its last step: the next takes over, and nothing of the one cut off runs on', async () => {
    const bots = { market: devnetBot() };
    const w = world(bots);
    await w.fleet.start('market');
    void w.fleet.alarm();
    await w.vt.advance(1_000);
    const kit = w.kits.get('market')!;
    kit.windDownMs = 3 * 60_000;
    await w.vt.advance(SESSION_MS + 20_000);
    assert.equal(kit.running, true, 'its last step is still under way, 21 s after the session\'s end');
    assert.ok(ahead(w) > 0 && ahead(w) <= DEADMAN_MS);
    w.cut();
    const cutAt = w.vt.now();
    const w2 = world(bots, {}, w);
    assert.ok(w2.host.alarmAt! > cutAt && w2.host.alarmAt! <= cutAt + DEADMAN_MS);
    await w2.vt.advance(w2.host.alarmAt! - cutAt);
    const b = w2.fleet.alarm();
    await w2.vt.advance(1_000);
    assert.deepEqual(w2.kvMap.get('work'), { cuts: 1 });
    assert.equal(kit.count('run'), 2);
    assert.equal(kit.count('ended'), 0, 'the run() that was cut off never ended');
    // Long after the last step of the session that was cut off would have ended, nothing of it has happened.
    await w2.vt.advance(4 * 60_000);
    assert.equal(kit.count('ended'), 0);
    assert.equal(kit.running, true);
    assert.deepEqual(w2.kvMap.get('work'), { cuts: 0 }, 'the note is the new alarm\'s own');
    assert.equal(w.host.alarmAt! <= cutAt + DEADMAN_MS, true, 'and the object that was cut off set no alarm after its cut');
    kit.windDownMs = 0;
    await w2.vt.advance(SESSION_MS);
    await b;
    assert.equal(kit.count('ended'), 1);
  });

  test('the kits\' marks of signing flows under way are the instance\'s own: one set for all its kits, a new one for the object after a cut', async () => {
    const bots = { market: devnetBot(), other: devnetBot() };
    const env = { OTHER_PHA_KEY: '{}', OTHER_BASE_KEY: '{}' };
    const w = world(bots, env);
    await w.fleet.start('market');
    assert.equal((await w.fleet.dryRun('other')).status, 200);
    void w.fleet.alarm();
    await w.vt.advance(20_000);
    assert.equal(w.opts.length, 3, 'the start\'s preflight, the dry run and the session each built a kit');
    const marks = w.opts[0]!.internals!.signGuards!;
    assert.ok(marks.busy instanceof Set && marks.claiming instanceof Set);
    assert.ok(w.opts.every((o) => o.internals!.signGuards === marks), 'every kit of the instance has the same marks');
    // A flow under way when the object is cut off leaves its mark in that instance's marks, and only there.
    marks.busy.add('devnet:7');
    w.cut();
    const w2 = world(bots, env, w);
    void w2.fleet.alarm();
    await w2.vt.advance(1_000);
    const next = w2.opts[0]!.internals!.signGuards!;
    assert.notEqual(next, marks, 'the object after the cut has marks of its own');
    assert.equal(next.busy.size + next.claiming.size, 0, 'with nothing under way');
    assert.ok(w2.opts.every((o) => o.internals!.signGuards === next));
  });

  test('a halt in the same turn as an alarm\'s start leaves the alarm to it', async () => {
    const w = world({ seller: devnetBot(), buyer: devnetBot({ offers: [], bids: [SELL] }) },
      { SELLER_PHA_KEY: '{}', SELLER_BASE_KEY: '{}', BUYER_PHA_KEY: '{}', BUYER_BASE_KEY: '{}' });
    await w.fleet.start('seller');
    await w.fleet.start('buyer');
    const a = w.fleet.alarm();
    await w.fleet.halt('buyer');
    assert.equal(w.host.alarmAt, T0 + DEADMAN_MS);
    await w.vt.advance(SESSION_MS + 5_000);
    await a;
    assert.equal(w.kits.get('seller')!.count('run'), 1);
  });

  test('a cut is told to the bots whose session starts with the alarm that follows it, and the short watchdog to those in a session then', async () => {
    const bots = { seller: devnetBot(), buyer: devnetBot({ offers: [], bids: [SELL] }), third: devnetBot() };
    const env = { SELLER_PHA_KEY: '{}', SELLER_BASE_KEY: '{}', BUYER_PHA_KEY: '{}', BUYER_BASE_KEY: '{}', THIRD_PHA_KEY: '{}', THIRD_BASE_KEY: '{}' };
    const of = (x: World, re: RegExp) => x.host.lines.filter((l) => re.test(l)).map((l) => l.slice(0, l.indexOf(']') + 1));
    let w = world(bots, env);
    await w.fleet.start('seller');
    await w.fleet.start('third');
    // Four cuts in a row, 20 s apart. The buyer is never started; the third bot's session fails in the fourth alarm,
    // so it waits a minute before its next try.
    for (let i = 0; i < 4; i++) {
      if (i === 3) w.failNext.push(new Error('the Base RPC does not answer'));
      void w.fleet.alarm();
      await w.vt.advance(20_000);
      w.cut();
      w = world(bots, env, w);
    }
    const st = () => Object.fromEntries((w.fleet.status().body.bots as Array<{ name: string; mode: string; retryAt?: string }>).map((b) => [b.name, b.retryAt ? 'waits' : b.mode]));
    assert.deepEqual(st(), { seller: 'waits', buyer: 'stopped', third: 'running' }, 'the kit that could not be built was the first one asked for: the seller\'s');
    void w.fleet.alarm();
    await w.vt.advance(1_000);
    assert.deepEqual(of(w, /was cut off in the middle of a session 4 times in a row/), ['[third]'], 'the buyer is stopped, and the seller has no session until its wait is over');
    // The seller's wait is over 60 s after its failure, 40 s into this alarm; its kit cannot be built again, so it
    // waits on. At 60 s the watchdog is short again: said to the bot that is in a session, and to no other.
    w.failNext.push(new Error('the Base RPC does not answer'));
    await w.vt.advance(59_000);
    assert.deepEqual(st(), { seller: 'waits', buyer: 'stopped', third: 'running' });
    assert.deepEqual(of(w, /No cut for 60 s/), ['[third]']);
    // Its second wait (two minutes) over, the seller joins the alarm at work: it is told nothing of the cuts, which
    // are no longer what this alarm follows.
    await w.vt.advance(120_000);
    assert.equal(w.kits.get('seller')!.running, true);
    assert.deepEqual(of(w, /was cut off in the middle/), ['[third]']);
    assert.deepEqual(of(w, /No cut for 60 s/), ['[third]']);
    assert.equal(w.kits.get('buyer'), undefined);
  });

  test('the short watchdog is said once the alarm has been moved to it, not before: a move that fails at that turn is tried again, and then it is said', async () => {
    const bots = { market: devnetBot() };
    let w = world(bots);
    await w.fleet.start('market');
    for (let i = 0; i < 4; i++) {
      void w.fleet.alarm();
      await w.vt.advance(20_000);
      w.cut();
      w = world(bots, {}, w);
    }
    void w.fleet.alarm();
    await w.vt.advance(PROVEN_MS - 1_000);
    const said = () => w.host.lines.filter((l) => /No cut for/.test(l)).length;
    w.host.failAlarms = 2;
    await w.vt.advance(1_000);
    assert.deepEqual(w.kvMap.get('work'), { cuts: 0 }, 'the count is set back at 60 s');
    assert.ok(ahead(w) > DEADMAN_MS, 'but the move failed: the alarm is still far');
    assert.equal(said(), 0, 'so nothing is said yet');
    await w.vt.advance(2_000);
    assert.ok(ahead(w) > DEADMAN_MS);
    assert.equal(said(), 0);
    await w.vt.advance(2_000);
    assert.equal(ahead(w), DEADMAN_MS, 'the move at 64 s is kept');
    assert.equal(said(), 1);
    await w.vt.advance(30_000);
    assert.equal(said(), 1);
  });

  test('while an alarm is at work a start, a stop, a halt and the cron leave the alarm to it; it sets the next one, or none, as it ends', async () => {
    const w = world({ seller: devnetBot(), buyer: devnetBot({ offers: [], bids: [SELL] }) },
      { SELLER_PHA_KEY: '{}', SELLER_BASE_KEY: '{}', BUYER_PHA_KEY: '{}', BUYER_BASE_KEY: '{}' });
    await w.fleet.start('seller');
    assert.equal(w.host.alarmAt, T0 + NEXT_MS, 'no alarm at work: the start sets the alarm');
    const a = w.fleet.alarm();
    await w.vt.advance(5_000);
    const watchdog = T0 + DEADMAN_MS;
    assert.equal(w.host.alarmAt, watchdog);
    await w.fleet.start('buyer');
    assert.equal(w.host.alarmAt, watchdog, 'a start leaves the alarm where it is');
    await w.vt.advance(JOIN_POLL_MS);
    assert.equal(w.kits.get('buyer')!.count('run'), 1, 'and the alarm at work takes the bot in');
    await w.fleet.stop('seller');
    assert.equal(w.host.alarmAt, watchdog, 'so does a stop');
    await w.fleet.wake();
    assert.equal(w.host.alarmAt, watchdog, 'and the cron');
    // Should the alarm ever read as none while one is at work, the cron still leaves it: the next move sets it.
    w.host.alarmAt = null;
    await w.fleet.wake();
    assert.equal(w.host.alarmAt, null);
    await w.vt.advance(WATCH_EVERY_MS);
    assert.ok(ahead(w) > DEADMAN_MS - WATCH_EVERY_MS - JOIN_POLL_MS && ahead(w) <= DEADMAN_MS);
    const before = w.host.alarmAt;
    await w.fleet.halt('buyer');
    assert.equal(w.host.alarmAt, before, 'and a halt');
    await w.vt.advance(5_000);
    await a;
    const modes = Object.fromEntries((w.fleet.status().body.bots as Array<{ name: string; mode: string }>).map((b) => [b.name, b.mode]));
    assert.deepEqual(modes, { seller: 'stopped', buyer: 'stopped' });
    assert.equal(w.host.alarmAt, null, 'every bot is stopped as it ends: no alarm');
    assert.equal(w.kvMap.has('work'), false);
    // With no alarm at work a start sets the alarm itself again.
    await w.fleet.start('seller');
    assert.equal(w.host.alarmAt, w.vt.now() + NEXT_MS);
  });

  test('a move of the watchdog that fails is tried again at the next turn; the session goes on', async () => {
    const w = world({ market: devnetBot() });
    await w.fleet.start('market');
    const a = w.fleet.alarm();
    await w.vt.advance(9_000);
    w.host.failAlarms = 2;
    await w.vt.advance(2_000);
    assert.equal(w.host.alarmAt, T0 + DEADMAN_MS, 'the move at 10 s failed: the alarm stays where it was');
    await w.vt.advance(2_000);
    assert.equal(w.host.alarmAt, T0 + DEADMAN_MS, 'and the one at 12 s');
    await w.vt.advance(2_000);
    assert.equal(w.host.failAlarms, 0);
    assert.equal(w.host.alarmAt, T0 + 14_000 + DEADMAN_MS, 'the one at 14 s moved it');
    assert.equal(w.kits.get('market')!.running, true);
    await w.vt.advance(SESSION_MS);
    await a;
    const st = (w.fleet.status().body.bots as Array<Record<string, unknown>>)[0]!;
    assert.equal(st.lastError, undefined);
    assert.equal(st.mode, 'running');
    assert.ok(w.host.alarmAt !== null && w.host.alarmAt <= w.vt.now() + NEXT_MS);
  });

  test('a halt after a cut: no session takes over, and a later start has nothing cut off before it', async () => {
    const bots = { market: devnetBot() };
    const w = world(bots);
    await w.fleet.start('market');
    void w.fleet.alarm();
    await w.vt.advance(20_000);
    w.cut();
    const w2 = world(bots, {}, w);
    assert.equal(w2.kvMap.has('work'), true, 'the note of the alarm that was cut off');
    await w2.fleet.halt('market');
    assert.equal(w2.host.alarmAt, null);
    assert.equal(w2.kvMap.has('work'), false, 'no bot runs: its note goes with the alarm');
    await w2.fleet.start('market');
    const b = w2.fleet.alarm();
    await w2.vt.advance(1_000);
    assert.equal(ahead(w2) + 1_000, DEADMAN_MS);
    assert.deepEqual(w2.kvMap.get('work'), { cuts: 0 });
    await w2.vt.advance(SESSION_MS + 5_000);
    await b;
    assert.equal(cutLines(w2).length, 0);
  });

  test('an alarm that cannot set its first alarm starts no session and counts as no cut: its note goes back to what it found', async () => {
    const bots = { market: devnetBot() };
    let w = world(bots);
    await w.fleet.start('market');
    // The storage fails as the alarm starts: its first setAlarm. Three times, as the platform tries an alarm that threw again.
    for (let i = 0; i < 3; i++) {
      w.host.failAlarms = 1;
      await assert.rejects(w.fleet.alarm(), /the storage did not answer/);
      assert.equal(w.kvMap.has('work'), false, 'no note: no session started');
    }
    assert.equal(w.opts.length, 1, 'no kit was built since the start\'s preflight');
    // The object is no longer at work: the cron, finding no alarm, sets one (here the start's is still set).
    assert.equal(w.host.alarmAt, T0 + NEXT_MS);
    w.host.alarmAt = null;
    await w.fleet.wake();
    assert.equal(w.host.alarmAt, T0 + NEXT_MS);
    void w.fleet.alarm();
    await w.vt.advance(1_000);
    assert.deepEqual(w.kvMap.get('work'), { cuts: 0 });
    assert.equal(cutLines(w).length, 0, 'and nothing is said of a cut');
    assert.equal(w.kits.get('market')!.count('run'), 1);
    // After real cuts the note it found is put back as it was: the count neither grows nor is lost.
    for (let i = 0; i < 2; i++) {
      await w.vt.advance(20_000);
      w.cut();
      w = world(bots, {}, w);
      if (i === 0) void w.fleet.alarm();
    }
    assert.deepEqual(w.kvMap.get('work'), { cuts: 1 });
    w.host.failAlarms = 1;
    await assert.rejects(w.fleet.alarm(), /the storage did not answer/);
    assert.deepEqual(w.kvMap.get('work'), { cuts: 1 });
    void w.fleet.alarm();
    await w.vt.advance(1_000);
    assert.deepEqual(w.kvMap.get('work'), { cuts: 2 });
    assert.match(cutLines(w)[0]!, /cut off in the middle of a session 2 times in a row/);
  });

  test('an alarm that cannot write its note starts no session either, and the next try comes within DEADMAN_MS, however long its watchdog would have been', async () => {
    const bots = { market: devnetBot() };
    for (const [found, aheadMs] of [[undefined, DEADMAN_MS], [{ cuts: 2 }, DEADMAN_MS], [{ cuts: 6 }, DEADMAN_MS]] as Array<[unknown, number]>) {
      const w = world(bots);
      await w.fleet.start('market');
      if (found !== undefined) w.kvMap.set('work', found);
      w.host.failPuts = { key: 'work', times: 1 };
      await assert.rejects(w.fleet.alarm(), /the storage did not take the write/);
      assert.equal(ahead(w), aheadMs, `a note of ${JSON.stringify(found)}: the next try`);
      assert.deepEqual(w.kvMap.get('work'), found, 'the note is as it was found');
      assert.equal(w.opts.length, 1, 'no kit was built: no session started');
      // The object is not left at work: the next alarm starts a session as ever.
      void w.fleet.alarm();
      await w.vt.advance(1_000);
      assert.equal(w.kits.get('market')!.count('run'), 1);
    }
  });

  test('whatever the note holds, it is a note: the alarm starts, and only a whole number in it counts', async () => {
    const bots = { market: devnetBot() };
    for (const [held, cuts] of [[null, 1], ['x', 1], [5, 1], [[], 1], [{}, 1], [{ cuts: 'a' }, 1], [{ cuts: -1 }, 1], [{ cuts: 1.5 }, 1], [{ cuts: 1e300 }, 1], [{ cuts: 2 }, 3], [{ cuts: 31 }, 30], [{ cuts: 0 }, 1]] as Array<[unknown, number]>) {
      const w = world(bots);
      await w.fleet.start('market');
      w.kvMap.set('work', held);
      const a = w.fleet.alarm();
      await w.vt.advance(1_000);
      assert.deepEqual(w.kvMap.get('work'), { cuts }, `a note of ${JSON.stringify(held)}`);
      assert.equal(w.kits.get('market')!.count('run'), 1);
      await w.fleet.halt('market');
      await w.vt.advance(5_000);
      await a;
    }
  });
});

describe('the dry run', () => {
  test('what a stopped bot would list and take, through read-only transports; refused while the bot runs', async () => {
    const w = world({ market: devnetBot({ take: { symbol: 'TAZ', amount: '2', maxPrice: '1.10', everyS: 120 } }) });
    const r = await w.fleet.dryRun('market');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const lines = (r.body.lines as string[]).join('\n');
    assert.match(lines, /preflight ok pins/);
    assert.match(lines, /Would list: sell 30 TAZ/);
    assert.match(lines, /Would buy up to 2 TAZ every 120 s/);
    assert.match(lines, /Dry run done: nothing was sent/);
    assert.equal(r.body.wouldStart, true);
    const o = w.opts[0]!;
    assert.equal(typeof o.internals?.fetch, 'function', 'the board\'s fetch is the read-only one');
    assert.equal(typeof o.internals?.pha?.sendRaw, 'function');
    await assert.rejects(o.internals!.pha!.sendRaw('00'), /dry run: a Phantasma send was refused/);
    const kit = w.kits.get('market')!;
    assert.equal(kit.count('postOffer'), 0);
    await w.fleet.start('market');
    assert.equal((await w.fleet.dryRun('market')).status, 409);
  });

  test('a board that gets no answer is said of the Worker, never of this machine, its internet connection or a proxy: each kit is told its host (its preflight), and so is the dry run\'s own board line', async () => {
    const w = world({ market: devnetBot() });
    const kit = new FakeKit(w.vt.now, 'devnet');
    w.kits.set('market', kit);
    // The board's list gets no answer, as when workerd's fetch finds no connection.
    const lost = new BoardError('NETWORK', 0, true, null, null, 'Could not reach the board (Network connection lost)', 'Network connection lost', 'connect');
    const offers = kit.board.offers;
    kit.board.offers = async () => { throw lost; };
    const r = await w.fleet.dryRun('market');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(w.opts[0]!.host, 'the Worker', 'the kit says its preflight\'s board item of the Worker');
    const lines = r.body.lines as string[];
    assert.ok(lines.includes('[market] Board: The Worker cannot reach the board at https://apiops.saturnx.cc (Network connection lost): check the api setting, and try again in a few minutes.'), lines.join('\n'));
    assert.ok(!lines.some((l) => /machine|internet|proxy|README/i.test(l)), lines.join('\n'));
    assert.ok(!lines.some((l) => /feed of done trades|reference price/.test(l)), 'the later board reads are not sent');
    assert.ok(lines.some((l) => /Dry run done: nothing was sent/.test(l)));
    // So does every kit after it: the start's preflight and the sessions (the board answers again).
    kit.board.offers = offers;
    assert.equal((await w.fleet.start('market')).status, 200);
    await session(w);
    assert.ok(w.opts.length >= 3, `the dry run, the start and a session each built a kit (${w.opts.length})`);
    assert.deepEqual([...new Set(w.opts.map((o) => o.host))], ['the Worker']);
  });
});

describe('races and redeploys', () => {
  test('a stop or a halt that comes while a start\'s preflight runs cancels the start: the bot stays stopped, with no alarm', async () => {
    for (const call of ['halt', 'stop'] as const) {
      const w = world({ market: mainnetBot() }, { KIT_ALLOW_MAINNET: '1', MARKET_API_KEY: 'sat_made_up' });
      const kit = new FakeKit(w.vt.now, 'mainnet');
      let release!: () => void;
      kit.preflightGate = new Promise<void>((r) => { release = r; });
      w.kits.set('market', kit);
      const starting = w.fleet.start('market', { mainnet: true });
      await settle();
      assert.equal(kit.count('preflight'), 1, 'the preflight runs');
      const r = await w.fleet[call]('market');
      assert.equal(r.status, 200);
      assert.match(String(r.body.note), /It was starting: the start is cancelled/);
      release();
      const s = await starting;
      assert.equal(s.status, 409, `${call}: ${JSON.stringify(s.body)}`);
      assert.match(String(s.body.error), new RegExp(`a ${call} was asked while it was starting`));
      assert.equal((w.fleet.status().body.bots as Array<{ mode: string }>)[0]!.mode, 'stopped');
      assert.equal(w.host.alarmAt, null, 'no session will run');
      assert.equal(kit.count('close'), 1, 'the preflight\'s kit closed');
      assert.equal((await w.fleet.start('market', { mainnet: true })).status, 200, 'a later start works');
    }
  });

  test('a bot whose session has ended goes on in an extra session while another bot still finishes its last step', async () => {
    const w = world({ seller: devnetBot(), buyer: devnetBot({ offers: [], bids: [SELL] }) },
      { SELLER_PHA_KEY: '{}', SELLER_BASE_KEY: '{}', BUYER_PHA_KEY: '{}', BUYER_BASE_KEY: '{}' });
    await w.fleet.start('seller');
    await w.fleet.start('buyer');
    const a = w.fleet.alarm();
    await w.vt.advance(5_000);
    const slow = w.kits.get('seller')!, quick = w.kits.get('buyer')!;
    slow.windDownMs = 90_000;
    assert.equal(quick.count('run'), 1);
    let done = false;
    void a.then(() => { done = true; });
    await w.vt.advance(SESSION_MS + 10_000);
    assert.equal(slow.running, true, 'the seller still finishes its last step');
    assert.equal(quick.count('run'), 2, 'the buyer went on in an extra session meanwhile');
    assert.equal(quick.running, true);
    await w.vt.advance(90_000);
    assert.equal(slow.running, false);
    assert.equal(quick.running, false, 'the extra session ended with the seller\'s');
    await settle();
    assert.equal(done, true, 'the alarm is over, with no idle wait for anyone');
    assert.equal(slow.count('run'), 1, 'one session for the seller');
    assert.ok(w.host.alarmAt !== null && w.host.alarmAt <= w.vt.now() + NEXT_MS);
  });

  test('a bot that still has a session never gets a second one (an alarm that came while it ran)', async () => {
    const w = world({ market: devnetBot() });
    await w.fleet.start('market');
    const first = w.fleet.alarm();
    await w.vt.advance(5_000);
    const kit = w.kits.get('market')!;
    assert.equal(kit.running, true);
    const second = w.fleet.alarm();
    await second;
    assert.equal(w.host.alarmAt, w.vt.now() + DEADMAN_MS, 'it moved the watchdog on, and that is all');
    await w.vt.advance(5_000);
    assert.equal(kit.count('run'), 1, 'no second session');
    const st = (w.fleet.status().body.bots as Array<Record<string, unknown>>)[0]!;
    assert.equal(st.lastError, undefined, 'and no failure (no store lock fought over)');
    assert.equal(st.sessionRunning, true, 'the first session is still the one stop and halt reach');
    assert.equal(w.kvMap.has('work'), true, 'the note of the alarm at work is still there');
    // The first alarm is still the one at work: it keeps its watchdog, and a control call still leaves the alarm to it.
    await w.vt.advance(3 * WATCH_EVERY_MS);
    assert.ok(w.host.alarmAt! - w.vt.now() > DEADMAN_MS - WATCH_EVERY_MS - JOIN_POLL_MS);
    await w.fleet.halt('market');
    assert.ok(w.host.alarmAt! > w.vt.now() + NEXT_MS, 'the halt left the alarm to the alarm at work');
    await w.vt.advance(5_000);
    await first;
    assert.equal(kit.running, false);
    assert.equal(w.host.alarmAt, null, 'which ended with no bot running: no alarm');
    assert.equal(w.kvMap.has('work'), false);
  });

  test('a running bot whose entry leaves bots.json stops with the config it last ran with, then needs a new start; it never resumes on its own', async () => {
    const w = world({ market: mainnetBot() }, { KIT_ALLOW_MAINNET: '1', MARKET_API_KEY: 'sat_made_up' });
    assert.equal((await w.fleet.start('market', { mainnet: true })).status, 200);
    await session(w);
    const kit = w.kits.get('market')!;
    assert.equal(kit.count('postOffer'), 1);
    kit.trades = [{ id: 5, status: 'pha_locked' } as unknown as LocalTrade];
    // A deploy without it.
    const w2 = world({ other: devnetBot() }, { KIT_ALLOW_MAINNET: '1', OTHER_PHA_KEY: '{}', OTHER_BASE_KEY: '{}' }, w);
    const listed = (w2.fleet.status().body.bots as Array<Record<string, unknown>>).find((b) => b.name === 'market')!;
    assert.equal(listed.mode, 'stopping');
    assert.equal(listed.orphan, true);
    assert.match(String(listed.note), /its entry left bots\.json: it stops with the config it last ran with/);
    assert.equal((await w2.fleet.start('market', { mainnet: true })).status, 409, 'not startable while it is not in bots.json');
    assert.equal((await w2.fleet.dryRun('market')).status, 409);
    await session(w2);
    assert.equal(kit.count('cancelOffer'), 1, 'its offer cancelled');
    assert.equal(kit.count('postOffer'), 1, 'nothing listed');
    assert.equal((w2.fleet.status().body.bots as Array<{ name: string; mode: string }>).find((b) => b.name === 'market')!.mode, 'stopping', 'its trade still runs');
    kit.trades = [{ id: 5, status: 'done', endedAt: w2.vt.now() } as unknown as LocalTrade];
    await session(w2);
    const after = (w2.fleet.status().body.bots as Array<Record<string, unknown>>).find((b) => b.name === 'market')!;
    assert.equal(after.mode, 'stopped');
    assert.match(String(after.note), /Stopped cleanly after it left bots\.json/);
    // A deploy that brings it back: it stays stopped until a new start, with its dry run and its yes.
    const w3 = world({ market: mainnetBot() }, { KIT_ALLOW_MAINNET: '1', MARKET_API_KEY: 'sat_made_up' }, w2);
    await w3.fleet.wake();
    await session(w3);
    assert.equal(kit.count('run'), 3, 'no session of its own after it came back');
    assert.equal((w3.fleet.status().body.bots as Array<{ mode: string }>)[0]!.mode, 'stopped');
    assert.equal((await w3.fleet.start('market', { mainnet: true })).status, 200);
  });

  test('a running bot whose config can no longer be used stops the same way; one that never ran a session is stopped and says why', async () => {
    const w = world({ market: devnetBot() });
    await w.fleet.start('market');
    await session(w);
    const w2 = world({ market: { ...devnetBot(), price: 'bad' } }, {}, w);
    const listed = (w2.fleet.status().body.bots as Array<Record<string, unknown>>)[0]!;
    assert.equal(listed.mode, 'stopping');
    assert.match(String(listed.note), /its config in bots\.json cannot be used/);
    await session(w2);
    assert.equal((w2.fleet.status().body.bots as Array<{ mode: string }>)[0]!.mode, 'stopped');
    assert.equal(w2.kits.get('market')!.count('cancelOffer'), 1);
    // Started, but removed before its first session: no config of it is kept, so it is stopped, and status says so.
    const v = world({ market: devnetBot() });
    await v.fleet.start('market');
    const v2 = world({ other: devnetBot() }, { OTHER_PHA_KEY: '{}', OTHER_BASE_KEY: '{}' }, v);
    const orphan = (v2.fleet.status().body.bots as Array<Record<string, unknown>>).find((b) => b.name === 'market')!;
    assert.equal(orphan.mode, 'stopped');
    assert.match(String(orphan.note), /no config of it is kept/);
  });
});

describe('offers that track SOUL\'s price (track): the fleet\'s one feed', () => {
  /** A sell of SOUL 4% over KuCoin's price, never under 0.0025. */
  const SOUL_SELL = { symbol: 'SOUL', total: '200000', min: '1000', max: '50000', track: { source: 'kucoin', marginPct: 4, limitPrice: '0.0025' } };
  const SOUL_SELL_WORDS = 'sell 200000 SOUL (1000 to 50000 per trade) tracking SOUL on kucoin +4%, never below 0.0025 mUSDC';
  const soulBot = (o: Record<string, unknown>) => ({ network: 'devnet', ...o });
  const posted = (kit: FakeKit) => kit.calls.filter((c) => c.fn === 'postOffer').map((c) => c.arg as OfferInput & { track?: unknown });
  const said = (w: World, re: RegExp) => w.host.lines.filter((l) => re.test(l));
  const botOf = (w: World, name = 'market') => (w.fleet.status().body.bots as Array<Record<string, unknown>>).find((b) => b.name === name)!;
  const pricingOf = (w: World, name = 'market') => botOf(w, name).pricing as Pricing;
  const TOKEN = 'k'.repeat(TOKEN_MIN);
  /** The control API in front of a world's fleet, as the Worker serves it. */
  const api = (w: World): FleetApi => ({
    status: () => w.fleet.status(), logs: (n, k) => w.fleet.logs(n, k), dryRun: (n) => w.fleet.dryRun(n),
    start: (n, mainnet) => w.fleet.start(n, { mainnet }), prices: (n, body) => w.fleet.prices(n, body), stop: (n) => w.fleet.stop(n), halt: (n) => w.fleet.halt(n)
  });
  const statusText = async (w: World) => (await handle(new Request('https://p2p-bots.example.workers.dev/status?text', { headers: { authorization: `Bearer ${TOKEN}` } }), TOKEN, api(w))).text();

  /** Move a world's clock a second at a time until `cond` holds. */
  async function until(w: World, cond: () => boolean, what: string, max = 120): Promise<void> {
    for (let i = 0; i < max; i++) {
      if (cond()) return;
      await w.vt.advance(1_000);
    }
    assert.fail(`${what} did not happen`);
  }

  test('a tracked entry: listed at its price now once run() has started; a take held until KuCoin is read after it came; repriced in place on a move in a later session; pulled once its price is stale, and listed again once it is back; status and its ?text say where it stands', async () => {
    const prices = new Prices().set({ kucoin: '0.00286' });
    const w = world({ market: soulBot({ offers: [SOUL_SELL] }) }, {}, undefined, { prices });
    assert.equal((await w.fleet.start('market')).status, 200, 'a start needs no price key');
    const kit = w.kits.get('market')!;
    const a = w.fleet.alarm();
    await until(w, () => kit.count('postOffer') === 1, 'the listing');
    // SOUL at 0.00286 on KuCoin, +4%: 0.0029744, rounded up for a sell.
    assert.deepEqual(posted(kit).map((o) => [o.price, 'track' in o]), [['0.002975', false]], 'listed at its price now; its track is the runner\'s alone');
    assert.ok(kit.calls.findIndex((c) => c.fn === 'run') < kit.calls.findIndex((c) => c.fn === 'postOffer'), 'once run() has started');
    assert.equal(said(w, /\[market\] Listed offer #1: sell 200000 SOUL \(1000 to 50000 per trade\) tracking SOUL on kucoin \+4%, never below 0\.0025 mUSDC, at 0\.002975 mUSDC now\.$/).length, 1);
    assert.deepEqual(prices.calls.map((c) => [c.method, c.url, c.redirect]), [['GET', PRICE_URL.kucoin, 'error']], 'one GET, through the host\'s fetch, that follows no redirect');
    // A take on it is held until KuCoin has been read after it came (the loop reads it within seconds), then accepted.
    const offer = kit.offers[0]!;
    const take = { id: 7, offerId: offer.id, side: 'sell', symbol: 'SOUL', price: offer.price, status: 'requested' } as unknown as Trade;
    assert.equal(await kit.policy!.accept!(take, { offer, checks: { ok: true } }), false, 'held');
    assert.equal(said(w, /\[market\] Take #7 on offer #1 waits: a price from kucoin read after it came \(the bot reads it now\)\.$/).length, 1);
    await until(w, () => prices.count('kucoin') === 2, 'a read of KuCoin for the take', 30);
    assert.equal(await kit.policy!.accept!(take, { offer, checks: { ok: true } }), true, 'accepted at its price, now that KuCoin has been read since it came');
    await w.vt.advance(SESSION_MS);
    await a;
    assert.equal(kit.count('repriceOffer'), 0, 'no move, no reprice');
    // The next session: SOUL moved to 0.003, and the offer is repriced in place.
    prices.set({ kucoin: '0.003' });
    await session(w);
    assert.deepEqual(kit.calls.filter((c) => c.fn === 'repriceOffer').map((c) => c.arg), [{ id: 1, price: '0.00312' }]);
    assert.equal(said(w, /\[market\] Offer #1 repriced from 0\.002975 to 0\.00312 mUSDC \(SOUL at 0\.003 USD on kucoin, \+4%\)\.$/).length, 1);
    assert.equal(kit.count('postOffer'), 1, 'in place: never listed twice');
    assert.equal(kit.count('cancelOffer'), 0);
    let p = pricingOf(w);
    assert.equal(p.usdc, 'mUSDC');
    assert.deepEqual(p.sources.map((s) => ({ ...s, at: typeof s.at, nextAt: typeof s.nextAt })), [{ name: 'kucoin', key: 'n/a', lastWithKey: false, usd: '0.003', at: 'string', failing: null, nextAt: 'string' }]);
    assert.deepEqual(p.tracked?.entries, [{ offer: SOUL_SELL_WORDS, price: '0.00312', listed: { id: 1, price: '0.00312' }, why: null }]);
    // KuCoin stops answering: once its last price is two minutes old the offer is pulled.
    prices.set({ kucoin: 'none' });
    await session(w);
    assert.equal(kit.count('cancelOffer'), 1);
    assert.equal(said(w, /\[market\] No SOUL price from kucoin now: it does not answer, or not in time \(network\)\.$/).length, 1);
    assert.equal(said(w, /\[market\] Offer #1 cancelled: no fresh SOUL price from kucoin \(no answer\); the bot lists it again once it has a price\.$/).length, 1);
    p = pricingOf(w);
    assert.equal(p.sources[0]!.failing?.kind, 'network');
    assert.equal(p.sources[0]!.usd, '0.003', 'its last reading is still shown, with its time');
    assert.deepEqual(p.tracked?.entries, [{ offer: SOUL_SELL_WORDS, price: null, listed: null, why: 'no fresh SOUL price from kucoin (no answer)' }]);
    // Back: read again once its wait after the failures is over, and listed afresh.
    prices.set({ kucoin: '0.003' });
    for (let i = 0; i < 6 && kit.count('postOffer') < 2; i++) await session(w);
    assert.deepEqual(posted(kit).map((o) => o.price), ['0.002975', '0.00312']);
    assert.equal(said(w, /\[market\] The SOUL price from kucoin is read again\.$/).length, 1);
    assert.equal(said(w, /\[market\] Listed offer #2: sell 200000 SOUL .* at 0\.00312 mUSDC now\.$/).length, 1);
    // ?text: the source, then the entry, under the bot's other lines.
    const text = await statusText(w);
    assert.match(text, /^  SOUL price from kucoin: 0\.003 USD as of \d{4}-\d\d-\d\dT[\d:.]+Z; next read \d{4}-\d\d-\d\dT[\d:.]+Z$/m);
    assert.match(text, /^  sell 200000 SOUL \(1000 to 50000 per trade\) tracking SOUL on kucoin \+4%, never below 0\.0025 mUSDC: 0\.00312 mUSDC now; listed as offer #2 at 0\.00312 mUSDC \(as of \d{4}-\d\d-\d\dT[\d:.]+Z\)$/m);
    assert.match(text, /^  open offers: #2 sell 200000 SOUL$/m, 'the open offers as before');
    // Halted: it names no next read, and keeps its last price step.
    await w.fleet.halt('market');
    p = pricingOf(w);
    assert.equal(p.sources[0]!.nextAt, null, 'a bot that does not run names no next read');
    assert.equal(p.tracked?.entries[0]!.price, '0.00312');
    assert.doesNotMatch(await statusText(w), /next read/);
    // Started again, then gone from bots.json: an orphan, which only stops, shows no prices.
    assert.equal((await w.fleet.start('market')).status, 200);
    const w2 = world({ other: devnetBot() }, { OTHER_PHA_KEY: '{}', OTHER_BASE_KEY: '{}' }, w);
    assert.equal(botOf(w2).orphan, true);
    assert.equal(botOf(w2).pricing, undefined);
    assert.deepEqual(prices.unknown, [], 'no request to any other URL');
  });

  test('two bots that track the same sources share the fleet\'s one feed: each source is read once per its pace for both, never once per bot', async () => {
    const prices = new Prices().set({ kucoin: '0.00286', coingecko: '0.00287' });
    const track = { source: ['kucoin', 'coingecko'], marginPct: 4, limitPrice: '0.0025' };
    const w = world({
      seller: soulBot({ offers: [{ ...SOUL_SELL, track }] }),
      buyer: soulBot({ bids: [{ ...SOUL_SELL, track: { ...track, marginPct: 3, limitPrice: '0.0032' } }] })
    }, { SELLER_PHA_KEY: '{}', SELLER_BASE_KEY: '{}', BUYER_PHA_KEY: '{}', BUYER_BASE_KEY: '{}' }, undefined, { prices });
    await w.fleet.start('seller');
    await w.fleet.start('buyer');
    await session(w);
    await session(w);
    // The mean of 0.00286 and 0.00287 is 0.002865: a sell 4% over it, rounded up; a bid 3% under it, rounded down.
    assert.deepEqual(posted(w.kits.get('seller')!).map((o) => o.price), ['0.00298']);
    assert.deepEqual(posted(w.kits.get('buyer')!).map((o) => o.price), ['0.002779']);
    // Two sessions of two bots: KuCoin at most once a minute and CoinGecko once in five, for both together.
    const at = (s: TrackSource) => prices.calls.filter((c) => c.source === s).map((c) => c.at);
    const gaps = (v: number[]) => v.slice(1).map((t, i) => t - v[i]!);
    assert.ok(gaps(at('kucoin')).every((g) => g >= 60_000), `KuCoin read ${gaps(at('kucoin')).join(', ')} ms apart`);
    assert.ok(gaps(at('coingecko')).every((g) => g >= 300_000), `CoinGecko read ${gaps(at('coingecko')).join(', ')} ms apart`);
    const span = 2 * (SESSION_MS + 5_000);
    assert.ok(prices.count('kucoin') >= 10 && prices.count('kucoin') <= Math.floor(span / 60_000) + 1, `${prices.count('kucoin')} reads of KuCoin`);
    assert.ok(prices.count('coingecko') >= 2 && prices.count('coingecko') <= Math.floor(span / 300_000) + 1, `${prices.count('coingecko')} reads of CoinGecko`);
    // Both bots show the same sources, as the one feed keeps them.
    assert.deepEqual(pricingOf(w, 'seller').sources, pricingOf(w, 'buyer').sources);
    assert.deepEqual(pricingOf(w, 'buyer').sources.map((s) => [s.name, s.key, s.usd]), [['coingecko', 'none', '0.00287'], ['kucoin', 'n/a', '0.00286']]);
  });

  test('the feed is kept in the object\'s storage: a dry run reads each source once, its readings serve the first session after the start, and the object after a cut reads no source before its time', async () => {
    const prices = new Prices().set({ kucoin: '0.00286', coingecko: '0.00287' });
    const bots = { market: soulBot({ offers: [{ ...SOUL_SELL, track: { source: ['kucoin', 'coingecko'], marginPct: 4, limitPrice: '0.0025' } }] }) };
    const w = world(bots, {}, undefined, { prices });
    const dry = await w.fleet.dryRun('market');
    assert.equal(dry.status, 200, JSON.stringify(dry.body));
    const lines = (dry.body.lines as string[]).join('\n');
    assert.match(lines, /^\[market\] SOUL price from coingecko \(no key\): 0\.00287 USD as of \d{4}-\d\d-\d\dT[\d:]+Z\.$/m);
    assert.match(lines, /^\[market\] SOUL price from kucoin: 0\.00286 USD as of \d{4}-\d\d-\d\dT[\d:]+Z\.$/m);
    assert.match(lines, /^\[market\] Would list: sell 200000 SOUL \(1000 to 50000 per trade\) tracking the average of SOUL on kucoin and coingecko \+4%, never below 0\.0025 mUSDC, at 0\.00298 mUSDC\.$/m);
    assert.equal(dry.body.wouldStart, true);
    assert.deepEqual([prices.count('kucoin'), prices.count('coingecko')], [1, 1], 'one read of each');
    assert.ok(prices.calls.every((c) => c.method === 'GET'), 'GETs only');
    const kept = w.kvMap.get('feed') as FeedState;
    assert.deepEqual([kept.sources.kucoin?.usd, kept.sources.coingecko?.usd], ['2860000000', '2870000000'], 'kept in the object\'s storage, in 1e-12 USD');
    // The start; its first session prices the entry from the dry run's readings, and reads nothing before its time.
    assert.equal((await w.fleet.start('market')).status, 200);
    const kit = w.kits.get('market')!;
    void w.fleet.alarm();
    await until(w, () => kit.count('postOffer') === 1, 'the listing');
    assert.deepEqual([prices.count('kucoin'), prices.count('coingecko')], [1, 1]);
    await w.vt.advance(90_000);
    assert.ok(prices.count('kucoin') >= 2, 'KuCoin read again once its minute was over');
    assert.equal(prices.count('coingecko'), 1);
    // A cut. The object after it has a reader of its own, which carries on from the feed in storage.
    w.cut();
    const cutAt = w.vt.now();
    const w2 = world(bots, {}, w);
    await w2.vt.advance(w2.host.alarmAt! - cutAt);
    const b = w2.fleet.alarm();
    await until(w2, () => kit.count('run') === 2, 'the session after the cut');
    await w2.vt.advance(10_000);
    assert.equal(prices.count('coingecko'), 1, 'CoinGecko\'s five minutes are not over: not read again after the cut');
    assert.equal(kit.count('postOffer'), 1, 'nothing listed twice');
    assert.equal(kit.count('cancelOffer'), 0, 'priced from the kept readings throughout');
    assert.deepEqual(pricingOf(w2).sources.map((s) => [s.name, s.usd]), [['coingecko', '0.00287'], ['kucoin', '0.00286']]);
    await w2.vt.advance(SESSION_MS);
    await b;
    assert.ok(prices.count('coingecko') >= 2, 'and read again once they are');
  });

  test('a source that refuses the bot\'s reads is said once, not at every session: its failure, and when it was said, are kept with the feed, across a deploy too', async () => {
    const prices = new Prices().set({ kucoin: '0.00286', gate: '0.00287', coingecko: 403 });
    const bots = { market: soulBot({ offers: [{ ...SOUL_SELL, track: { source: ['kucoin', 'gate', 'coingecko'], marginPct: 4, limitPrice: '0.0025' } }] }) };
    const w = world(bots, {}, undefined, { prices });
    await w.fleet.start('market');
    await session(w);
    await session(w);
    w.cut();
    const w2 = world(bots, {}, w);
    await session(w2);
    const kit = w.kits.get('market')!;
    assert.equal(kit.count('run'), 3, 'three sessions');
    const about = [...w.host.lines, ...w2.host.lines].filter((l) => /price from coingecko/.test(l));
    assert.equal(about.length, 1, about.join('\n'));
    assert.match(about[0]!, /\[market\] No SOUL price from coingecko now: it refuses the bot's reads \(the key, or reads from this address\) \(refused\)\.$/);
    assert.equal(prices.count('coingecko'), 2, 'read again only once its wait was over: 10 minutes, then 20');
    // KuCoin and Gate price it throughout: listed once, never pulled, and nothing else said of it.
    assert.equal(kit.count('postOffer'), 1);
    assert.equal(kit.count('cancelOffer'), 0);
    assert.equal([...w.host.lines, ...w2.host.lines].filter((l) => /Not listing/.test(l)).length, 0);
    const cg = pricingOf(w2).sources.find((s) => s.name === 'coingecko')!;
    assert.deepEqual([cg.key, cg.usd, cg.failing?.kind], ['none', null, 'refused']);
    assert.match(await statusText(w2), /^  SOUL price from coingecko \(no key\): none now, refused since \d{4}-\d\d-\d\dT[\d:.]+Z; next read \d{4}-\d\d-\d\dT[\d:.]+Z$/m);
  });

  test('the price keys: Worker-wide secrets, trimmed, sent in their own headers alone; never in a URL, a line, a reply, the storage or status; a bot needs none to start', async () => {
    const CMC = 'b54bcf4d-1bca-4e8e-9a24-22ff2c3d462c', CG = 'CG-a1b2c3d4e5f6g7h8i9j0k1l2';
    const five = { coinpaprika: '0.00286', coinmarketcap: '0.00287', coingecko: '0.00286', kucoin: '0.00286', gate: '0.00287' };
    const bots = { market: soulBot({ offers: [{ ...SOUL_SELL, track: { source: 'average', marginPct: 4, limitPrice: '0.0025' } }] }) };
    const prices = new Prices().set(five);
    const w = world(bots, { COINMARKETCAP_KEY: `  ${CMC}\n`, COINGECKO_KEY: CG }, undefined, { prices });
    const dry = await w.fleet.dryRun('market');
    assert.equal(dry.status, 200, JSON.stringify(dry.body));
    assert.match((dry.body.lines as string[]).join('\n'), /SOUL price from coinmarketcap \(with its key\): 0\.00287 USD as of /);
    assert.match((dry.body.lines as string[]).join('\n'), /SOUL price from coingecko \(with its key\): 0\.00286 USD as of /);
    assert.equal((await w.fleet.start('market')).status, 200);
    await session(w);
    assert.equal(w.kits.get('market')!.count('postOffer'), 1);
    const sent = (s: TrackSource) => prices.calls.filter((c) => c.source === s);
    assert.ok(sent('coinmarketcap').length >= 1 && sent('coinmarketcap').every((c) => c.url === CMC_KEYED_URL && c.headers['x-cmc_pro_api_key'] === CMC), 'trimmed, in its header, to the keyed API');
    assert.ok(sent('coingecko').length >= 1 && sent('coingecko').every((c) => c.url === PRICE_URL.coingecko && c.headers['x-cg-demo-api-key'] === CG));
    for (const s of ['coinpaprika', 'kucoin', 'gate'] as const) {
      assert.ok(sent(s).length >= 1 && sent(s).every((c) => !('x-cmc_pro_api_key' in c.headers) && !('x-cg-demo-api-key' in c.headers)), `${s} gets no key`);
    }
    assert.ok(prices.calls.every((c) => c.headers['user-agent'] === 'saturn-p2p-bot-kit' && c.headers.accept === 'application/json'));
    assert.deepEqual(prices.unknown, []);
    const st = botOf(w);
    assert.equal(st.secrets, 'set', 'the bot\'s own secrets: the price keys are no part of them');
    assert.deepEqual(pricingOf(w).sources.map((s) => [s.name, s.key]), [['coinpaprika', 'n/a'], ['coinmarketcap', 'set'], ['coingecko', 'set'], ['kucoin', 'n/a'], ['gate', 'n/a']]);
    const everything = [
      JSON.stringify(dry.body), ...w.host.lines, JSON.stringify(w.fleet.status().body), JSON.stringify(w.fleet.logs('market').body),
      await statusText(w), JSON.stringify([...w.kvMap.entries()]), ...prices.calls.map((c) => c.url)
    ].join('\n');
    for (const key of [CMC, CG]) assert.equal(everything.includes(key), false, 'a key appears nowhere but in its header');
    // Without the keys: both read keyless, status says so, and the start is not refused for it.
    const bare = new Prices().set(five);
    const w2 = world(bots, {}, undefined, { prices: bare });
    assert.equal((await w2.fleet.start('market')).status, 200);
    await session(w2);
    assert.ok(bare.calls.filter((c) => c.source === 'coinmarketcap').every((c) => c.url === PRICE_URL.coinmarketcap && !('x-cmc_pro_api_key' in c.headers)));
    assert.deepEqual(pricingOf(w2).sources.filter((s) => s.key !== 'n/a').map((s) => [s.name, s.key]), [['coinmarketcap', 'none'], ['coingecko', 'none']]);
    assert.match(await statusText(w2), /^  SOUL price from coingecko \(no key\): 0\.00286 USD as of /m);
  });

  test('a key set after its source refused the bot is tried at once: the deploy that sets it makes a new reader, which reads that source at its next look, not after its wait; and once that key is refused, the deploy that deletes it reads the source at once without one', async () => {
    const KEY = 'CG-a1b2c3d4e5f6g7h8i9j0k1l2';
    const prices = new Prices().set({ kucoin: '0.00286', coingecko: 429 });
    const bots = { market: soulBot({ offers: [{ ...SOUL_SELL, track: { source: ['kucoin', 'coingecko'], marginPct: 4, limitPrice: '0.0025' } }] }) };
    const w = world(bots, {}, undefined, { prices });
    const coingeckoLine = async (x: World) => ((await x.fleet.dryRun('market')).body.lines as string[]).find((l) => /SOUL price from coingecko/.test(l));
    assert.equal(await coingeckoLine(w), '[market] SOUL price from coingecko (no key): none now, it allows no more reads for now, and the bot waits as long as it asks (rate_limited): set a key for it (keyless reads from an address that many share, such as a cloud\'s, run out soon), or leave coingecko out of track.source.');
    assert.equal(prices.count('coingecko'), 1);
    // A minute later, on the same instance: it waits (ten minutes after a first failure), and is not read again.
    await w.vt.advance(60_000);
    await coingeckoLine(w);
    assert.equal(prices.count('coingecko'), 1);
    // npx wrangler secret put COINGECKO_KEY: a new version of the Worker, and so a new instance of the object.
    prices.set({ coingecko: '0.00287' });
    w.cut();
    const w2 = world(bots, { COINGECKO_KEY: KEY }, w);
    assert.match((await coingeckoLine(w2))!, /^\[market\] SOUL price from coingecko \(with its key\): 0\.00287 USD as of \S+Z\.$/);
    assert.equal(prices.count('coingecko'), 2, 'read at once, with its key');
    assert.equal(prices.calls.at(-1)!.headers['x-cg-demo-api-key'], KEY);
    // Refused with its key, it waits as its failures say. The deploy that deletes the key makes a new instance, which
    // reads it at its next look, once, without a key (its wait was the key's). Refused without one too, that wait then
    // stands at the next instance without a key.
    prices.set({ coingecko: 401 });
    await w2.vt.advance(300_000);
    assert.equal(await coingeckoLine(w2), '[market] SOUL price from coingecko (with its key): none now, it refuses the bot\'s reads (the key, or reads from this address) (refused): check its key, or leave coingecko out of track.source.');
    assert.equal(prices.count('coingecko'), 3);
    await w2.vt.advance(60_000);
    w2.cut();
    const w3 = world(bots, {}, w2);
    assert.equal(await coingeckoLine(w3), '[market] SOUL price from coingecko (no key): none now, it refuses the bot\'s reads (the key, or reads from this address) (refused): set a key for it (keyless reads from an address that many share, such as a cloud\'s, run out soon), or leave coingecko out of track.source.');
    assert.equal(prices.count('coingecko'), 4, 'no key now: read at once, without one');
    const keyless = prices.calls.filter((c) => c.source === 'coingecko').at(-1)!;
    assert.deepEqual([keyless.url, keyless.headers['x-cg-demo-api-key']], [PRICE_URL.coingecko, undefined]);
    await w3.vt.advance(60_000);
    w3.cut();
    const w4 = world(bots, {}, w3);
    assert.match((await coingeckoLine(w4))!, /^\[market\] SOUL price from coingecko \(no key\): not read now \(its next read is due at \S+Z\); kept: none since \S+Z, it refuses the bot's reads \(the key, or reads from this address\) \(refused\): set a key for it /);
    assert.equal(prices.count('coingecko'), 4, 'refused without a key: its wait stands at a new instance without one');
  });

  test('a host without a fetch reads no price, and never falls back on one of its own: the entry is not listed, and nothing reaches for the network', async () => {
    const w = world({ market: soulBot({ offers: [SOUL_SELL] }) });
    assert.equal(w.prices, null);
    await w.fleet.start('market');
    await session(w);
    await session(w);
    const kit = w.kits.get('market')!;
    assert.equal(kit.count('postOffer'), 0);
    assert.equal(said(w, /\[market\] No SOUL price from kucoin now: this bot was given no fetch to read prices with \(no_fetch\)\.$/).length, 1, 'said once across its sessions');
    assert.ok(said(w, /\[market\] Not listing sell 200000 SOUL .* now: no fresh SOUL price from kucoin \(no fetch\)\.$/).length >= 1);
    assert.deepEqual(realFetchCalls, []);
    // A bot that tracks nothing: no prices in its status, and no feed in the storage.
    const plain = world({ market: devnetBot() });
    await plain.fleet.start('market');
    await session(plain);
    assert.equal(botOf(plain).pricing, undefined);
    assert.equal([...plain.kvMap.keys()].some((k) => k === 'feed' || k.startsWith('track:')), false);
  });

  test('a write of the feed that the storage refuses changes nothing for the bots, and is said once; a bot that no longer tracks a price keeps no price step', async () => {
    const prices = new Prices().set({ kucoin: '0.00286' });
    const bots = { market: soulBot({ offers: [SOUL_SELL] }) };
    const w = world(bots, {}, undefined, { prices });
    await w.fleet.start('market');
    w.host.failPuts = { key: 'feed', times: 1_000 };
    await session(w);
    const kit = w.kits.get('market')!;
    assert.equal(kit.count('postOffer'), 1, 'listed from what the reader keeps in memory');
    assert.ok(prices.count('kucoin') >= 6, 'and read at its pace all the same');
    const failed = said(w, /The SOUL price feed could not be kept in the object's storage/);
    assert.equal(failed.length, 1, failed.join('\n'));
    assert.match(failed[0]!, /^\[market\] \S+ \[market\] The SOUL price feed could not be kept in the object's storage \(the storage did not take the write\): what it read stays in memory here, and its next write tries again\.$/);
    assert.equal(w.kvMap.has('feed'), false);
    w.host.failPuts = null;
    await session(w);
    assert.equal(w.kvMap.has('feed'), true, 'kept again once the storage takes it');
    assert.equal(w.kvMap.has('track:market'), true);
    // A deploy without the track: its price step is forgotten, and status shows no prices.
    const w2 = world({ market: devnetBot() }, {}, w);
    await session(w2);
    assert.equal(w2.kvMap.has('track:market'), false);
    assert.equal(botOf(w2).pricing, undefined);
  });

  /** A sell that tracks the average of KuCoin and CoinMarketCap (CoinMarketCap takes a key). */
  const CMC_BOTS = { market: soulBot({ offers: [{ ...SOUL_SELL, track: { source: ['kucoin', 'coinmarketcap'], marginPct: 4, limitPrice: '0.0025' } }] }) };
  const CMC_KEY = 'b54bcf4d-1bca-4e8e-9a24-22ff2c3d462c';
  /** The dry run's line of a source. */
  const dryLine = async (w: World, s: TrackSource, name = 'market') => ((await w.fleet.dryRun(name)).body.lines as string[]).find((l) => l.includes(`SOUL price from ${s}`));
  const sourceOf = (w: World, s: TrackSource, name = 'market') => pricingOf(w, name).sources.find((x) => x.name === s)!;
  const cmcCalls = (p: Prices) => p.calls.filter((c) => c.source === 'coinmarketcap');

  test('a key set while its source reads well without one is tried at once: the deploy that sets it makes a new instance, which reads that source with its key at the next look; status and the dry run say whether the reading shown was made with the key', async () => {
    const prices = new Prices().set({ kucoin: '0.00286', coinmarketcap: '0.00289' });
    const w = world(CMC_BOTS, {}, undefined, { prices });
    assert.match((await dryLine(w, 'coinmarketcap'))!, /^\[market\] SOUL price from coinmarketcap \(no key\): 0\.00289 USD as of \S+Z\.$/);
    assert.equal(prices.count('coinmarketcap'), 1);
    assert.deepEqual([sourceOf(w, 'coinmarketcap').key, sourceOf(w, 'coinmarketcap').lastWithKey], ['none', false]);
    // A minute later, npx wrangler secret put COINMARKETCAP_KEY: a new instance, whose reader has the key. Before any
    // look, its source's last reading (without the key) is shown as such.
    await w.vt.advance(60_000);
    w.cut();
    const w2 = world(CMC_BOTS, { COINMARKETCAP_KEY: CMC_KEY }, w);
    assert.deepEqual([sourceOf(w2, 'coinmarketcap').key, sourceOf(w2, 'coinmarketcap').lastWithKey, sourceOf(w2, 'coinmarketcap').usd], ['set', false, '0.00289']);
    assert.match(await statusText(w2), /^ {2}SOUL price from coinmarketcap \(key set, not yet read with it\): 0\.00289 USD as of \S+$/m);
    // The next look (here a dry run) reads it at once, with its key, rather than at the end of its five minutes.
    assert.match((await dryLine(w2, 'coinmarketcap'))!, /^\[market\] SOUL price from coinmarketcap \(with its key\): 0\.00289 USD as of \S+Z\.$/);
    assert.equal(prices.count('coinmarketcap'), 2, 'read at once');
    assert.deepEqual([cmcCalls(prices).at(-1)!.url, cmcCalls(prices).at(-1)!.headers['x-cmc_pro_api_key']], [CMC_KEYED_URL, CMC_KEY]);
    assert.deepEqual([sourceOf(w2, 'coinmarketcap').key, sourceOf(w2, 'coinmarketcap').lastWithKey], ['set', true]);
    assert.match(await statusText(w2), /^ {2}SOUL price from coinmarketcap \(with its key\): 0\.00289 USD as of \S+$/m);
    // Read with its key: a later instance with the same key keeps its pace, and the dry run shows it as the feed keeps it.
    await w2.vt.advance(60_000);
    w2.cut();
    const w3 = world(CMC_BOTS, { COINMARKETCAP_KEY: CMC_KEY }, w2);
    assert.match((await dryLine(w3, 'coinmarketcap'))!, /^\[market\] SOUL price from coinmarketcap \(with its key\): not read now \(its next read is due at \S+Z\); kept: 0\.00289 USD as of \S+Z\.$/);
    assert.equal(prices.count('coinmarketcap'), 2, 'not read again before its five minutes are over');
    assert.deepEqual(cmcCalls(prices).map((c) => [c.url, c.headers['x-cmc_pro_api_key']]), [[PRICE_URL.coinmarketcap, undefined], [CMC_KEYED_URL, CMC_KEY]]);
    assert.deepEqual(prices.unknown, []);
  });

  test('a key set after its source refused the bot without one is tried at once, with the key: CoinMarketCap answering 401 keyless, then COINMARKETCAP_KEY set; and a key put in place of one it refused, too', async () => {
    const prices = new Prices().set({ kucoin: '0.00286', coinmarketcap: 401 });
    const w = world(CMC_BOTS, {}, undefined, { prices });
    assert.match((await dryLine(w, 'coinmarketcap'))!, /^\[market\] SOUL price from coinmarketcap \(no key\): none now, it refuses the bot's reads \(the key, or reads from this address\) \(refused\): set a key for it/);
    // A minute later on the same instance it waits (ten minutes after a first refusal), and is not read again.
    await w.vt.advance(60_000);
    assert.match((await dryLine(w, 'coinmarketcap'))!, /^\[market\] SOUL price from coinmarketcap \(no key\): not read now \(its next read is due at \S+Z\); kept: none since \S+Z, it refuses the bot's reads/);
    assert.equal(prices.count('coinmarketcap'), 1);
    // The key is set: a new instance reads it at its next look, with the key, to the keyed API.
    prices.set({ coinmarketcap: '0.00289' });
    w.cut();
    const w2 = world(CMC_BOTS, { COINMARKETCAP_KEY: CMC_KEY }, w);
    assert.match((await dryLine(w2, 'coinmarketcap'))!, /^\[market\] SOUL price from coinmarketcap \(with its key\): 0\.00289 USD as of \S+Z\.$/);
    assert.equal(prices.count('coinmarketcap'), 2, 'read at once, not after its wait');
    assert.deepEqual(cmcCalls(prices).map((c) => [c.url, c.headers['x-cmc_pro_api_key']]), [[PRICE_URL.coinmarketcap, undefined], [CMC_KEYED_URL, CMC_KEY]], 'refused keyless, then read with its key');
    // Its key refused at its next read (a key revoked, say): it waits; a new key put in its place is tried at once.
    prices.set({ coinmarketcap: 401 });
    await w2.vt.advance(300_000);
    assert.match((await dryLine(w2, 'coinmarketcap'))!, /^\[market\] SOUL price from coinmarketcap \(with its key\): none now, it refuses the bot's reads \(the key, or reads from this address\) \(refused\): check its key, or leave coinmarketcap out of track\.source\.$/);
    assert.equal(prices.count('coinmarketcap'), 3);
    prices.set({ coinmarketcap: '0.00289' });
    await w2.vt.advance(60_000);
    w2.cut();
    const NEW_KEY = '0f9e8d7c-6b5a-4f3e-8d2c-1b0a9f8e7d6c';
    const w3 = world(CMC_BOTS, { COINMARKETCAP_KEY: NEW_KEY }, w2);
    assert.match((await dryLine(w3, 'coinmarketcap'))!, /^\[market\] SOUL price from coinmarketcap \(with its key\): 0\.00289 USD as of \S+Z\.$/);
    assert.equal(prices.count('coinmarketcap'), 4, 'read at once, not after the ten minutes its refusal set');
    assert.equal(cmcCalls(prices).at(-1)!.headers['x-cmc_pro_api_key'], NEW_KEY);
  });

  test('a source read with its key that limits the bot keeps its wait at a new instance (an eviction, a restart, a deploy with the same key): it is read again only once that wait is over, however often the object starts anew', async () => {
    const prices = new Prices().set({ kucoin: '0.00286', coinmarketcap: 429 });
    let w = world(CMC_BOTS, { COINMARKETCAP_KEY: CMC_KEY }, undefined, { prices });
    await w.fleet.start('market');
    await session(w);
    const cmcAt = () => cmcCalls(prices).map((c) => c.at - T0);
    assert.deepEqual(cmcAt(), [0], 'read with its key at the first step; then ten minutes\' wait after a first 429');
    // A new instance before each session, with the same key (an eviction between alarms, say): none reads it early.
    for (let i = 0; i < 2; i++) {
      w.cut();
      w = world(CMC_BOTS, { COINMARKETCAP_KEY: CMC_KEY }, w);
      const kept = (w.kvMap.get('feed') as FeedState).sources.coinmarketcap!;
      const cmc = sourceOf(w, 'coinmarketcap');
      assert.ok(kept.keyed && kept.nextAt > w.vt.now(), 'its wait is not over');
      assert.deepEqual([cmc.key, cmc.lastWithKey, cmc.failing?.kind, cmc.nextAt], ['set', true, 'rate_limited', new Date(kept.nextAt).toISOString()], 'status names the end of its wait');
      if (i === 0) assert.match(await statusText(w), new RegExp(`^ {2}SOUL price from coinmarketcap \\(with its key\\): none now, rate_limited since \\S+; next read ${new Date(T0 + 600_000).toISOString().replace(/\./g, '\\.')}$`, 'm'));
      await w.vt.advance(Math.max(0, w.host.alarmAt! - w.vt.now()));
      await session(w);
    }
    // Three sessions, two of them on a new instance: read at the first step, then once its ten minutes were over.
    assert.equal(cmcAt().length, 2, `read at ${cmcAt().join(', ')} ms`);
    assert.ok(cmcAt()[1]! >= 600_000, 'not before its wait was over');
    assert.ok(cmcCalls(prices).every((c) => c.url === CMC_KEYED_URL && c.headers['x-cmc_pro_api_key'] === CMC_KEY));
  });

  test('a key deleted after its source refused it or limited the bot: the deploy that deletes it makes a new instance, which reads that source at its next look, once, without a key and at its keyless URL, rather than after the key\'s wait; until then status says its last read sent one; a failure without a key keeps its wait at the next instance without one', async () => {
    // Refused (401) with its key, in a dry run. A minute later, npx wrangler secret delete COINMARKETCAP_KEY: a new
    // instance, whose reader has no key; CoinMarketCap answers keyless.
    const prices = new Prices().set({ kucoin: '0.00286', coinmarketcap: 401 });
    const w = world(CMC_BOTS, { COINMARKETCAP_KEY: CMC_KEY }, undefined, { prices });
    assert.equal(await dryLine(w, 'coinmarketcap'), '[market] SOUL price from coinmarketcap (with its key): none now, it refuses the bot\'s reads (the key, or reads from this address) (refused): check its key, or leave coinmarketcap out of track.source.');
    await w.vt.advance(60_000);
    w.cut();
    prices.set({ coinmarketcap: '0.00289' });
    const w2 = world(CMC_BOTS, {}, w);
    // Before any look, the failure shown is the keyed read's, and status says so: never as a keyless one.
    let cmc = sourceOf(w2, 'coinmarketcap');
    assert.deepEqual([cmc.key, cmc.lastWithKey, cmc.failing?.kind], ['none', true, 'refused']);
    assert.match(await statusText(w2), /^ {2}SOUL price from coinmarketcap \(no key; its last read sent one\): none now, refused since \S+$/m);
    // The next look (here a dry run) reads it at once, without a key, rather than once the key's ten minutes are over.
    assert.match((await dryLine(w2, 'coinmarketcap'))!, /^\[market\] SOUL price from coinmarketcap \(no key\): 0\.00289 USD as of \S+Z\.$/);
    assert.deepEqual(cmcCalls(prices).map((c) => [c.url, c.headers['x-cmc_pro_api_key']]), [[CMC_KEYED_URL, CMC_KEY], [PRICE_URL.coinmarketcap, undefined]]);
    cmc = sourceOf(w2, 'coinmarketcap');
    assert.deepEqual([cmc.key, cmc.lastWithKey, cmc.failing], ['none', false, null]);
    assert.match(await statusText(w2), /^ {2}SOUL price from coinmarketcap \(no key\): 0\.00289 USD as of \S+$/m);
    assert.deepEqual(prices.unknown, []);

    // Rate limited (429) with its key while the bot runs, then the key deleted: the next session reads it at its first
    // step, without a key. Limited without one too (the keyless quota of an address many share), that wait then
    // stands at the next instance without a key.
    const p2 = new Prices().set({ kucoin: '0.00286', coinmarketcap: 429 });
    const v = world(CMC_BOTS, { COINMARKETCAP_KEY: CMC_KEY }, undefined, { prices: p2 });
    await v.fleet.start('market');
    await session(v);
    const cmcAt = () => cmcCalls(p2).map((c) => c.at - T0);
    assert.deepEqual(cmcAt(), [0], 'read with its key at the first step; then ten minutes\' wait after a first 429');
    v.cut();
    const v2 = world(CMC_BOTS, {}, v);
    cmc = sourceOf(v2, 'coinmarketcap');
    assert.deepEqual([cmc.key, cmc.lastWithKey, cmc.failing?.kind, cmc.nextAt], ['none', true, 'rate_limited', new Date(v2.vt.now()).toISOString()], 'due now, not once the key\'s wait is over');
    assert.match(await statusText(v2), /^ {2}SOUL price from coinmarketcap \(no key; its last read sent one\): none now, rate_limited since \S+; next read \S+$/m);
    await v2.vt.advance(Math.max(0, v2.host.alarmAt! - v2.vt.now()));
    const startedAt = v2.vt.now() - T0;
    await session(v2);
    assert.equal(cmcAt().length, 2, `read at ${cmcAt().join(', ')} ms`);
    assert.ok(cmcAt()[1]! >= startedAt && cmcAt()[1]! < 600_000, `read at ${cmcAt()[1]} ms: at the session's first step, before the key's ten minutes were over`);
    assert.deepEqual([cmcCalls(p2)[1]!.url, cmcCalls(p2)[1]!.headers['x-cmc_pro_api_key']], [PRICE_URL.coinmarketcap, undefined]);
    assert.match(await statusText(v2), /^ {2}SOUL price from coinmarketcap \(no key\): none now, rate_limited since \S+; next read \S+$/m);
    v2.cut();
    const v3 = world(CMC_BOTS, {}, v2);
    const kept = (v3.kvMap.get('feed') as FeedState).sources.coinmarketcap!;
    assert.ok(kept.keyed === false && kept.nextAt > v3.vt.now(), 'its keyless wait is not over');
    assert.equal(sourceOf(v3, 'coinmarketcap').nextAt, new Date(kept.nextAt).toISOString(), 'status names the end of its wait');
    await v3.vt.advance(Math.max(0, v3.host.alarmAt! - v3.vt.now()));
    await session(v3);
    assert.equal(cmcAt().length, 2, 'not read again before its wait was over');
    assert.deepEqual(p2.unknown, []);
  });

  test('status never names a next read before now: a source made due by a key new to the feed shows now (never 1970), and so does one that came due while its bot was halted', async () => {
    const KEY = 'CG-a1b2c3d4e5f6g7h8i9j0k1l2';
    const prices = new Prices().set({ kucoin: '0.00286', coingecko: 429 });
    const bots = { market: soulBot({ offers: [{ ...SOUL_SELL, track: { source: ['kucoin', 'coingecko'], marginPct: 4, limitPrice: '0.0025' } }] }) };
    const w = world(bots, {}, undefined, { prices });
    await w.fleet.start('market');
    await session(w);
    // COINGECKO_KEY set while the bot runs: CoinGecko, limited without a key, is due at once on the new instance.
    w.cut();
    const w2 = world(bots, { COINGECKO_KEY: KEY }, w);
    const nowIso = () => new Date(w2.vt.now()).toISOString();
    assert.deepEqual([sourceOf(w2, 'coingecko').lastWithKey, sourceOf(w2, 'coingecko').nextAt], [false, nowIso()]);
    let text = await statusText(w2);
    assert.doesNotMatch(text, /1970/);
    assert.match(text, /^ {2}SOUL price from coingecko \(key set, not yet read with it\): none now, rate_limited since \S+; next read \S+$/m);
    // Halted for an hour, then started again: every source is due by then, and each is shown as read next now.
    await w2.fleet.halt('market');
    await w2.vt.advance(3_600_000);
    assert.equal((await w2.fleet.start('market')).status, 200);
    assert.deepEqual(pricingOf(w2).sources.map((s) => [s.name, s.nextAt]), [['coingecko', nowIso()], ['kucoin', nowIso()]]);
    text = await statusText(w2);
    const named = [...text.matchAll(/next read (\S+)/g)].map((m) => m[1]!);
    assert.equal(named.length, 2);
    assert.ok(named.every((t) => Date.parse(t) >= w2.vt.now()), named.join(', '));
  });

  test('what a read says of a source reaches every bot that reads that source: two bots on the one feed each hear a failure once and its end once, and a running bot hears a failure that a stopped bot\'s dry run read first', async () => {
    const track = { source: ['kucoin', 'coingecko'], marginPct: 4, limitPrice: '0.0025' };
    const bots = {
      seller: soulBot({ offers: [{ ...SOUL_SELL, track }] }),
      buyer: soulBot({ bids: [{ ...SOUL_SELL, track: { ...track, marginPct: 3, limitPrice: '0.0032' } }] }),
      // A bot that reads KuCoin alone, and one that tracks no price: neither hears of CoinGecko.
      solo: soulBot({ offers: [SOUL_SELL] }),
      plain: devnetBot()
    };
    const env = { SELLER_PHA_KEY: '{}', SELLER_BASE_KEY: '{}', BUYER_PHA_KEY: '{}', BUYER_BASE_KEY: '{}' };
    const logOf = (w: World, name: string, re: RegExp) => (w.fleet.logs(name, 400).body.lines as string[]).filter((l) => re.test(l));
    const FAIL = /\] No SOUL price from coingecko now: it refuses the bot's reads \(the key, or reads from this address\) \(refused\)\.$/;
    const BACK = /\] The SOUL price from coingecko is read again\.$/;
    const prices = new Prices().set({ kucoin: '0.00286', coingecko: '0.00287' });
    const w = world(bots, env, undefined, { prices });
    await w.fleet.start('seller');
    await w.fleet.start('buyer');
    await session(w);
    prices.set({ coingecko: 403 });
    for (let i = 0; i < 4 && logOf(w, 'seller', FAIL).length === 0; i++) await session(w);
    prices.set({ coingecko: '0.00287' });
    for (let i = 0; i < 6 && logOf(w, 'seller', BACK).length === 0; i++) await session(w);
    for (const name of ['seller', 'buyer']) {
      assert.equal(logOf(w, name, FAIL).length, 1, `${name}: the failure, once`);
      assert.equal(logOf(w, name, BACK).length, 1, `${name}: its end, once`);
      assert.ok(logOf(w, name, FAIL)[0]!.includes(`[${name}] No SOUL price`), 'in its own lines');
    }
    assert.equal(logOf(w, 'solo', /coingecko/).length, 0);
    assert.equal(logOf(w, 'plain', /SOUL price/).length, 0);
    assert.equal(said(w, /No SOUL price from coingecko now/).length, 2, 'one line per bot that reads it, in the platform\'s logs');
    // A dry run of the stopped buyer reads CoinGecko as it starts to refuse, before the running seller's next step.
    const p2 = new Prices().set({ kucoin: '0.00286', coingecko: '0.00287' });
    const v = world({ seller: bots.seller, buyer: bots.buyer }, env, undefined, { prices: p2 });
    await v.fleet.dryRun('buyer');
    await v.vt.advance(30_000);
    await v.fleet.start('seller');
    const a = v.fleet.alarm();
    // CoinGecko is due at T0 + 300 s (the dry run read it at T0); the seller's steps come at T0 + 30 s + a minute each.
    await v.vt.advance(T0 + 300_000 - v.vt.now());
    p2.set({ coingecko: 403 });
    const before = p2.count('coingecko');
    assert.equal(logOf(v, 'seller', FAIL).length, 0);
    assert.match((await dryLine(v, 'coingecko', 'buyer'))!, /^\[buyer\] SOUL price from coingecko \(no key\): none now, it refuses the bot's reads/);
    assert.equal(p2.count('coingecko'), before + 1, 'the dry run made that read');
    assert.equal(logOf(v, 'seller', FAIL).length, 1, 'the running seller hears it');
    assert.equal(logOf(v, 'buyer', FAIL).length, 1);
    await v.vt.advance(SESSION_MS);
    await a;
    assert.equal(logOf(v, 'seller', FAIL).length, 1, 'once');
  });

  test('a clean stop leaves status with each tracked entry unpriced and unlisted (the stop cancelled its offer), also while a trade still runs', async () => {
    const prices = new Prices().set({ kucoin: '0.00286' });
    const w = world({ market: soulBot({ offers: [SOUL_SELL] }) }, {}, undefined, { prices });
    await w.fleet.start('market');
    await session(w);
    const kit = w.kits.get('market')!;
    assert.deepEqual(pricingOf(w).tracked?.entries[0]?.listed, { id: 1, price: '0.002975' });
    // A trade still runs: the stop cancels the offer, and waits for the trade.
    kit.trades.push({ id: 9, status: 'pha_locked', endedAt: null } as unknown as LocalTrade);
    assert.equal((await w.fleet.stop('market')).status, 200);
    await session(w);
    const stopped = [{ offer: SOUL_SELL_WORDS, price: null, listed: null, why: 'the bot stops: its offers are cancelled' }];
    assert.equal(botOf(w).mode, 'stopping');
    assert.deepEqual(botOf(w).openOffers, []);
    assert.deepEqual(pricingOf(w).tracked?.entries, stopped);
    assert.doesNotMatch(await statusText(w), /listed as offer/);
    // The trade ends: the bot is stopped, and status says the same.
    kit.trades[0]!.endedAt = w.vt.now();
    await session(w);
    assert.equal(botOf(w).mode, 'stopped');
    assert.equal(kit.count('cancelOffer'), 1);
    assert.deepEqual(pricingOf(w).tracked?.entries, stopped);
    const text = await statusText(w);
    assert.doesNotMatch(text, /listed as offer/);
    assert.match(text, /^ {2}open offers: none$/m);
    assert.ok(text.split('\n').includes(`  ${SOUL_SELL_WORDS}: no price now (the bot stops: its offers are cancelled); not listed (as of ${pricingOf(w).tracked!.at})`), text);
  });
});

describe('new prices by a call (POST /bots/<name>/prices): in force in the running session at once, kept for the next ones, and only inside the ranges of bots.json', () => {
  const C_SELL = { symbol: 'C', total: '100', min: '5', max: '100', price: '1.05', priceRange: { min: '1.00', max: '1.20' } };
  const C_BID = { symbol: 'C', total: '100', min: '5', max: '100', price: '0.97', priceRange: { min: '0.80', max: '1.10' } };
  const RA_SELL = { symbol: 'RA', total: '6', min: '1', max: '2', price: '1.95' };
  /** A sell and a bid for C, each with a range, and a sell of RA without one. */
  const bot = (o: Record<string, unknown> = {}) => devnetBot({ offers: [C_SELL, RA_SELL], bids: [C_BID], ...o });
  const botOf = (w: World, name = 'market') => (w.fleet.status().body.bots as Array<Record<string, unknown>>).find((b) => b.name === name)!;
  /** Status's prices in short: "sell C 1.08 call". */
  const pricesOf = (w: World) => (botOf(w).prices as { entries: Array<{ entry: string; price: string; from: string }> }).entries.map((e) => `${e.entry} ${e.price} ${e.from}`);
  const said = (w: World, re: RegExp) => w.host.lines.filter((l) => re.test(l));
  /** What was sent for the offers, in order: "repriceOffer 1 1.12", "cancelOffer 2", "postOffer C 1.05". */
  const sends = (kit: FakeKit, from = 0) => kit.calls.slice(from).filter((c) => ['postOffer', 'cancelOffer', 'repriceOffer'].includes(c.fn)).map((c) => {
    if (c.fn === 'cancelOffer') return `cancelOffer ${String(c.arg)}`;
    const a = c.arg as { id?: number; symbol?: string; price?: string };
    return `${c.fn} ${a.id ?? a.symbol} ${a.price}`;
  });
  /** A started bot in the middle of its first session, its offers listed: #1 the sell of C, #2 of RA, #3 the bid. */
  async function running(cfg: Record<string, unknown> = bot(), setUp: (kit: FakeKit) => void = () => {}): Promise<{ w: World; kit: FakeKit; alarm: Promise<void> }> {
    const w = world({ market: cfg });
    assert.equal((await w.fleet.start('market')).status, 200);
    const kit = w.kits.get('market')!;
    setUp(kit);
    const alarm = w.fleet.alarm();
    await w.vt.advance(65_000);
    return { w, kit, alarm };
  }
  const take = (id: number, price: string, madeAt: number) => ({ id, price: usdcToRaw(price).toString(), createdAt: Math.floor(madeAt / 1000), status: 'requested' }) as unknown as Trade;
  const accepts = async (kit: FakeKit, t: Trade, offerId: number) => kit.policy!.accept!(t, { offer: (await kit.store.listOffers()).find((o) => o.id === offerId)!, checks: { ok: true } } as never);

  test('the session that runs reprices its offers at once and in place; the sessions after it have the prices and list nothing twice; status says which price counts and where it came from', async () => {
    const { w, kit, alarm } = await running();
    assert.deepEqual(sends(kit), ['postOffer C 1.05', 'postOffer RA 1.95', 'postOffer C 0.97']);
    assert.deepEqual(pricesOf(w), ['sell C 1.05 bots.json', 'sell RA 1.95 bots.json', 'buy C 0.97 bots.json']);
    const n = kit.calls.length, at = w.vt.now();
    const r = w.fleet.prices('market', { offers: { C: '1.15' }, bids: { C: '1.02' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.mode, 'running');
    assert.match(String(r.body.note), /^Its session has them now and reprices its offers within seconds/);
    const since = new Date(at).toISOString();
    const rows = {
      usdc: 'mUSDC',
      entries: [
        { entry: 'sell C', price: '1.15', from: 'call', at: since, botsJson: '1.05', range: { min: '1.00', max: '1.20' } },
        { entry: 'sell RA', price: '1.95', from: 'bots.json', at: null, botsJson: '1.95', range: null },
        { entry: 'buy C', price: '1.02', from: 'call', at: since, botsJson: '0.97', range: { min: '0.80', max: '1.10' } }
      ]
    };
    assert.deepEqual(r.body.prices, rows);
    await w.vt.advance(0);
    assert.deepEqual(sends(kit, n), ['repriceOffer 1 1.15', 'repriceOffer 3 1.02']);
    assert.ok(kit.calls.slice(n).every((c) => c.at === at), 'at once: not at the next sync, nor at the next session');
    assert.deepEqual(botOf(w).prices, rows);
    assert.deepEqual(botOf(w).offers, ['sell 100 C (5 to 100 per trade) at 1.15 mUSDC', 'sell 6 RA (1 to 2 per trade) at 1.95 mUSDC', 'buy 100 C (5 to 100 per trade) at 1.02 mUSDC']);
    assert.equal(said(w, /\[market\] New prices by a call: sell C from 1\.05 to 1\.15, buy C from 0\.97 to 1\.02 mUSDC\.$/).length, 1);
    assert.equal(said(w, /Offer #1 repriced from 1\.05 to 1\.15 mUSDC\.$/).length, 1);
    await w.vt.advance(SESSION_MS);
    await alarm;
    // Two more sessions, and a third in a new instance with the same bots.json (an eviction, new code): the same prices, nothing sent.
    await session(w);
    const w2 = world({ market: bot() }, {}, w);
    await session(w2);
    await session(w2);
    assert.equal(kit.count('run'), 4);
    assert.equal(sends(kit, n).length, 2, sends(kit, n).join(', '));
    assert.deepEqual(botOf(w2).prices, rows);
    assert.equal(said(w2, /counts no longer/).length, 0);
    // The same call again changes nothing; null takes a price back.
    const again = w2.fleet.prices('market', { offers: { C: '1.150' } });
    assert.match(String(again.body.note), /^These prices count already/);
    const back = w2.fleet.prices('market', { offers: { C: null }, bids: { C: null } });
    assert.equal(back.status, 200);
    assert.match(String(back.body.note), /^Its next session starts with them\.$/);
    assert.equal(w2.kvMap.has('prices:market'), false, 'nothing is kept of prices that are bots.json\'s own');
    await session(w2);
    assert.deepEqual(sends(kit, n).slice(2), ['repriceOffer 3 0.97', 'repriceOffer 1 1.05'], 'down: the bid first');
  });

  test('sizes from the balances: the offers keep the amounts they are listed at; no offer is cancelled and no balance read for a call, in that session or the next', async () => {
    const { w, kit, alarm } = await running(bot({ offers: [C_SELL], sizeFromBalances: true, sizeEveryS: 3_600 }), (k) => {
      k.tokens.set('C', tokenToRaw('C', '41.5'));
      k.usdc = usdcToRaw('50');
    });
    assert.deepEqual(kit.offers.map((o) => o.tazTotal), [tokenToRaw('C', '41.5').toString(), tokenToRaw('C', '51.54').toString()], 'not the config\'s 100');
    const n = kit.calls.length, reads = { ...kit.reads };
    assert.equal(w.fleet.prices('market', { offers: { C: '1.10' }, bids: { C: '0.95' } }).status, 200);
    await w.vt.advance(SESSION_MS);
    await alarm;
    await session(w);
    assert.deepEqual(sends(kit, n), ['repriceOffer 1 1.10', 'repriceOffer 2 0.95']);
    assert.equal(kit.reads.balances, reads.balances);
    assert.equal(kit.reads.readFunds, reads.readFunds);
    assert.deepEqual(kit.offers.map((o) => o.closedAt), [null, null]);
  });

  test('a take at the moment of a call: one made just before it is accepted at the price its taker saw, in that session and in the next; one made after it is not', async () => {
    const { w, kit, alarm } = await running();
    const at = w.vt.now();
    w.fleet.prices('market', { offers: { C: '1.15' } });
    await w.vt.advance(1_000);
    assert.equal(await accepts(kit, take(1, '1.05', at - 5_000), 1), true);
    assert.equal(await accepts(kit, take(2, '1.05', at + 60_000), 1), false);
    assert.equal(await accepts(kit, take(3, '1.15', at + 1_000), 1), true);
    // The session is cut off now: the one after it holds the same takes to the same rule, from the store.
    w.cut();
    void alarm;
    const w2 = world({ market: bot() }, {}, w);
    await w2.vt.advance(w2.host.alarmAt! - w2.vt.now());
    const b = w2.fleet.alarm();
    await w2.vt.advance(5_000);
    assert.equal(kit.count('run'), 2);
    assert.equal(await accepts(kit, take(1, '1.05', at - 5_000), 1), true);
    assert.equal(await accepts(kit, take(2, '1.05', at + 60_000), 1), false);
    assert.equal(said(w2, /Take #2 on offer #1 waits: its price 1\.05 mUSDC is one the offer had before, which the bot replaced at /).length, 1);
    await w2.vt.advance(SESSION_MS);
    await b;
    assert.equal(kit.count('postOffer') + kit.count('cancelOffer'), 3, 'the three listings of the start');
  });

  test('an entry that tracks SOUL\'s price, or follows the reference price, takes no price from a call: refused, and with it the whole call', async () => {
    const SOUL_SELL = { symbol: 'SOUL', total: '200000', min: '1000', max: '50000', track: { source: 'kucoin', marginPct: 4, limitPrice: '0.0025' } };
    const FOLLOW = { symbol: 'C', total: '100', min: '5', max: '100', follow: { offsetBps: -200, limitPrice: '1.00' } };
    const prices = new Prices().set({ kucoin: '0.00286' });
    const w = world({ market: bot({ offers: [C_SELL, SOUL_SELL], bids: [FOLLOW] }) }, {}, undefined, { prices });
    // The fake kit lists no offer that follows: only the refusals are looked at here.
    const kv = JSON.stringify([...w.kvMap]);
    const soul = w.fleet.prices('market', { offers: { C: '1.10', SOUL: '0.0030' } });
    assert.equal(soul.status, 409);
    assert.match(String(soul.body.error), /^sell SOUL tracks SOUL's price \(track\): .* No price was changed\.$/);
    const c = w.fleet.prices('market', { bids: { C: '0.97' } });
    assert.equal(c.status, 409);
    assert.match(String(c.body.error), /^buy C follows the reference price \(follow\): /);
    assert.equal(JSON.stringify([...w.kvMap]), kv, 'nothing kept');
    assert.deepEqual(pricesOf(w), ['sell C 1.05 bots.json'], 'status lists the fixed prices; the others are in its offers and its pricing');
    // Beside a tracked entry the fixed one takes its price, and the tracked offer goes on by its own rule.
    const w2 = world({ market: bot({ offers: [C_SELL, SOUL_SELL], bids: [] }) }, {}, undefined, { prices });
    await w2.fleet.start('market');
    const a = w2.fleet.alarm();
    await w2.vt.advance(30_000);
    const kit = w2.kits.get('market')!;
    assert.equal(w2.fleet.prices('market', { offers: { C: '1.10' } }).status, 200);
    prices.set({ kucoin: '0.0029' });
    await w2.vt.advance(90_000);
    assert.deepEqual(sends(kit), ['postOffer C 1.05', 'postOffer SOUL 0.002975', 'repriceOffer 1 1.10', 'repriceOffer 2 0.003016']);
    assert.ok((botOf(w2).pricing as Pricing).tracked, 'the price step kept for status still counts after a call');
    await w2.vt.advance(SESSION_MS);
    await a;
  });

  test('TOO_SOON (two calls within ten seconds): the offer stays listed and gets the last price once the board takes it; nothing is cancelled', async () => {
    const { w, kit, alarm } = await running();
    const n = kit.calls.length;
    w.fleet.prices('market', { offers: { C: '1.10' } });
    await w.vt.advance(3_000);
    kit.repriceErrors = [new BoardError('TOO_SOON', 409, true, 7, 'reprice')];
    w.fleet.prices('market', { offers: { C: '1.12' } });
    await w.vt.advance(30_000);
    assert.deepEqual(sends(kit, n), ['repriceOffer 1 1.10', 'repriceOffer 1 1.12', 'repriceOffer 1 1.12']);
    const [, b, c] = kit.calls.slice(n).filter((x) => x.fn === 'repriceOffer').map((x) => x.at);
    assert.ok(c! - b! >= 10_000 && c! - b! <= 16_000, `${(c! - b!) / 1000} s`);
    assert.equal(kit.boardPrice.size, 0);
    await w.vt.advance(SESSION_MS);
    await alarm;
    assert.equal(kit.count('cancelOffer'), 0);
  });

  test('a session cut off in the middle of a change: the next one has the price, asks the board, sends it only if it is not there, and lists nothing twice', async () => {
    for (const took of [false, true]) {
      const { w, kit } = await running();
      const n = kit.calls.length;
      // The kit has written its record and asked the board; no answer has come when the object is reset.
      kit.repriceGate = new Promise<void>(() => {});
      w.fleet.prices('market', { offers: { C: '1.15' } });
      await w.vt.advance(1_000);
      assert.deepEqual(sends(kit, n), ['repriceOffer 1 1.15']);
      w.cut();
      kit.repriceGate = null;
      if (took) kit.boardPrice.delete(1);
      const w2 = world({ market: bot() }, {}, w);
      await w2.vt.advance(w2.host.alarmAt! - w2.vt.now());
      const beats = kit.reads.heartbeat;
      await session(w2);
      assert.deepEqual(sends(kit, n), took ? ['repriceOffer 1 1.15'] : ['repriceOffer 1 1.15', 'repriceOffer 1 1.15']);
      assert.equal(kit.reads.heartbeat, beats + 1);
      assert.equal(kit.boardPrice.size, 0, 'the board has it');
      await session(w2);
      assert.equal(kit.count('postOffer'), 3);
      assert.equal(kit.count('cancelOffer'), 0);
      assert.deepEqual(pricesOf(w2), ['sell C 1.15 call', 'sell RA 1.95 bots.json', 'buy C 0.97 bots.json']);
    }
  });

  test('a call that comes while no session runs, or while one is still starting, reaches the next one', async () => {
    // A stopped bot: its dry run and its start say so, and its first session lists at the price.
    const w = world({ market: bot() });
    const r = w.fleet.prices('market', { offers: { C: '1.15' } });
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.mode, r.body.note], ['stopped', 'It is stopped: they count from its next start.']);
    const words = new RegExp('Prices given by a call count: sell C at 1\\.15 mUSDC \\(bots\\.json: 1\\.05, given \\S+Z\\)\\.$');
    const dry = (await w.fleet.dryRun('market')).body.lines as string[];
    assert.ok(dry.some((l) => words.test(l)), dry.join('\n'));
    assert.ok(dry.some((l) => /sell 100 C \(5 to 100 per trade\) at 1\.15 mUSDC/.test(l)), dry.join('\n'));
    const started = (await w.fleet.start('market')).body.lines as string[];
    assert.ok(started.some((l) => words.test(l)), started.join('\n'));
    // Its session has begun, and its kit is being built, when the next call comes.
    const make = w.host.makeKit.bind(w.host);
    let open!: () => void;
    const gate = new Promise<void>((done) => { open = done; });
    (w.host as { makeKit: FleetHost['makeKit'] }).makeKit = async (o) => { await gate; return make(o); };
    const alarm = w.fleet.alarm();
    await w.vt.advance(2_000);
    assert.match(String(w.fleet.prices('market', { bids: { C: '1.00' } }).body.note), /^Its session has them now/);
    open();
    await w.vt.advance(10_000);
    const kit = w.kits.get('market')!;
    assert.deepEqual(sends(kit), ['postOffer C 1.15', 'postOffer RA 1.95', 'postOffer C 1.00'], 'listed at them, not repriced to them');
    // A bot that stops: kept for its next start, and nothing more is listed or repriced.
    kit.trades = [{ id: 5, status: 'accepted' } as unknown as LocalTrade];
    await w.fleet.stop('market');
    assert.equal(w.fleet.prices('market', { bids: { C: '0.99' } }).body.note, 'It is stopping: they count from its next start.');
    await w.vt.advance(60_000);
    assert.deepEqual(sends(kit).slice(3), ['cancelOffer 1', 'cancelOffer 2', 'cancelOffer 3']);
    kit.trades = [];
    await w.vt.advance(SESSION_MS);
    await alarm;
    assert.equal(botOf(w).mode, 'stopped');
    assert.deepEqual(pricesOf(w), ['sell C 1.15 call', 'sell RA 1.95 bots.json', 'buy C 0.99 call']);
  });

  test('a later deploy: one that changes a price of the bot puts bots.json\'s prices back, all of them, and the bot\'s lines say so; one that changes no price keeps the given ones', async () => {
    const { w, kit, alarm } = await running();
    w.fleet.prices('market', { offers: { C: '1.15' }, bids: { C: '1.02' } });
    await w.vt.advance(SESSION_MS);
    await alarm;
    const n = kit.calls.length;
    // New amounts, one more entry, and the same price written another way: no other price.
    const more = bot({ offers: [{ ...C_SELL, price: '1.050' }, { ...RA_SELL, total: '8' }, SELL] });
    const w2 = world({ market: more }, {}, w);
    assert.deepEqual(pricesOf(w2), ['sell C 1.15 call', 'sell RA 1.95 bots.json', 'sell TAZ 1.08 bots.json', 'buy C 1.02 call']);
    await session(w2);
    assert.deepEqual(sends(kit, n), ['cancelOffer 2', 'postOffer RA 1.95', 'postOffer TAZ 1.08'], 'C stays as it is');
    // Another price for the entry that came with that deploy: the file's prices count again, for C too.
    const m = kit.calls.length;
    const w3 = world({ market: { ...more, offers: [{ ...C_SELL, price: '1.050' }, { ...RA_SELL, total: '8' }, { ...SELL, price: '1.10' }] } }, {}, w2);
    assert.deepEqual(pricesOf(w3), ['sell C 1.050 bots.json', 'sell RA 1.95 bots.json', 'sell TAZ 1.10 bots.json', 'buy C 0.97 bots.json']);
    assert.deepEqual(said(w3, /counts no longer/).map((l) => l.replace(/^\[market\] \S+ /, '')), [
      '[market] The price a call gave sell C, 1.15, counts no longer: bots.json was deployed with other prices. The price in bots.json counts: 1.050.',
      '[market] The price a call gave buy C, 1.02, counts no longer: bots.json was deployed with other prices. The price in bots.json counts: 0.97.'
    ]);
    await session(w3);
    assert.deepEqual(sends(kit, m), ['repriceOffer 5 1.10', 'repriceOffer 3 0.97', 'repriceOffer 1 1.050'], 'in place, what is better for the bot first');
    // They are forgotten for good: the old bots.json again does not bring them back, and it is not said twice.
    const w4 = world({ market: more }, {}, w3);
    assert.deepEqual(pricesOf(w4), ['sell C 1.050 bots.json', 'sell RA 1.95 bots.json', 'sell TAZ 1.08 bots.json', 'buy C 0.97 bots.json']);
    assert.equal(said(w4, /counts no longer/).length, 0);
  });

  test('a deploy with another range: a given price outside it goes, the others stay; so it goes with its range, its entry, or its bot', async () => {
    const w = world({ market: bot() });
    const given = { offers: { C: '1.15' }, bids: { C: '1.02' } };
    const after = (cfg: Record<string, unknown> | null, from: World = w) => world(cfg ? { market: cfg } : { other: devnetBot() }, {}, from);
    const kept = () => (w.kvMap.get('prices:market') as { given: Array<{ side: string }> } | undefined)?.given.map((g) => g.side) ?? null;
    for (const [cfg, why, left] of [
      [bot({ offers: [{ ...C_SELL, priceRange: { min: '1.00', max: '1.10' } }, RA_SELL] }), /sell C, 1\.15, counts no longer: it is outside its priceRange now \(1\.00 to 1\.10\)\. The price in bots\.json counts: 1\.05\.$/, ['buy']],
      [bot({ bids: [{ ...C_BID, priceRange: undefined }] }), /buy C, 1\.02, counts no longer: bots\.json gives it no priceRange now\./, ['sell']],
      [bot({ bids: [] }), /buy C, 1\.02, counts no longer: bots\.json has no such entry now\.$/, ['sell']],
      [bot({ offers: [{ symbol: 'C', total: '100', min: '5', max: '100', follow: { offsetBps: 200, limitPrice: '1.00' } }] }), /sell C, 1\.15, counts no longer: its price comes from another one now\.$/, ['buy']],
      // One more sell of C, under the bid a call gave: the two would meet, so the prices given for C go.
      [bot({ offers: [C_SELL, { ...C_SELL, price: '1.01', max: '50' }] }), /buy C, 1\.02, counts no longer: with bots\.json as it is now, a bid of the bot would stand at or above its own sell\./, null]
    ] as const) {
      assert.equal(w.fleet.prices('market', given).status, 200);
      const w2 = after(cfg as Record<string, unknown>);
      assert.ok(said(w2, why).length === 1, w2.host.lines.join('\n'));
      assert.deepEqual(kept(), left);
      w.kvMap.delete('prices:market');
    }
    // A bots.json that cannot be read, or in which the bot's config cannot be used, says nothing of its prices: they wait until it is put right.
    w.fleet.prices('market', given);
    const broken = world({ market: { ...bot(), offers: 'x' } }, {}, w);
    assert.equal(broken.fleet.prices('market', given).status, 409, 'and it takes no new ones meanwhile');
    assert.deepEqual(kept(), ['sell', 'buy']);
    assert.deepEqual(pricesOf(after(bot())), ['sell C 1.15 call', 'sell RA 1.95 bots.json', 'buy C 1.02 call']);
    world([] as unknown as Record<string, unknown>, {}, w);
    assert.deepEqual(kept(), ['sell', 'buy']);
    // The bot left bots.json: they go with it.
    after(null);
    assert.equal(kept(), null);
  });

  test('a running bot that leaves bots.json after a call stops with the config it traded with: its offers are its own to the end', async () => {
    const { w, kit } = await running();
    w.fleet.prices('market', { offers: { C: '1.15' } });
    await w.vt.advance(1_000);
    assert.equal(((w.kvMap.get('cfg:market') as { offers: Array<{ price: string }> }).offers[0]!).price, '1.15');
    const n = kit.calls.length;
    w.cut();
    const w2 = world({ other: devnetBot() }, {}, w);
    assert.equal(botOf(w2).prices, undefined, 'an orphan has no prices to give');
    assert.equal(w2.fleet.prices('market', { offers: { C: '1.10' } }).status, 409);
    await w2.vt.advance(w2.host.alarmAt! - w2.vt.now());
    await session(w2);
    assert.deepEqual(sends(kit, n), ['cancelOffer 1', 'cancelOffer 2', 'cancelOffer 3']);
    assert.equal(botOf(w2).mode, 'stopped');
  });

  test('what bots.json does not allow is refused whole, with nothing kept or sent, and said in the bot\'s lines; a body that names no prices is a 400', async () => {
    const { w, kit, alarm } = await running();
    const n = kit.calls.length;
    const kv = JSON.stringify([...w.kvMap.keys()]);
    for (const [body, status, why] of [
      [{ offers: { C: '1.25' } }, 409, /sell C at 1\.25 is outside its priceRange in bots\.json \(1\.00 to 1\.20\)/],
      [{ offers: { C: '0.01' }, bids: { C: '0.90' } }, 409, /outside its priceRange/],
      [{ bids: { C: '0.90' }, offers: { RA: '2.00' } }, 409, /bots\.json gives sell RA no priceRange, so only a deploy changes its price/],
      [{ offers: { KCAL: '0.01' } }, 409, /no entry to sell "KCAL" for this bot/],
      [{ bids: { C: '1.06' } }, 409, /The bot's bid for C at 1\.06 would stand at or above its own sell at 1\.05/],
      [undefined, 400, /body names the new prices, as JSON/],
      [[], 400, /body names the new prices, as JSON/],
      [{}, 400, /names no price/],
      [{ offers: {} }, 400, /names no price/],
      [{ offers: { C: 1.1 } }, 400, /The new price of sell C is text/],
      [{ offers: { C: '1.0500001' } }, 400, /The new price of sell C: .*6 decimal places/],
      [{ offers: { C: ['1.10', '1.11'] } }, 400, /the bot has 1 entry to sell: give one price/],
      [{ offers: 'C' }, 400, /"offers" is an object of tokens/],
      [{ offers: { C: '1.10' }, total: '500' }, 400, /unknown key "total" \(allowed: offers, bids\)/]
    ] as const) {
      const r = w.fleet.prices('market', body);
      assert.equal(r.status, status, JSON.stringify(body));
      assert.match(String(r.body.error), why);
      assert.match(String(r.body.error), / No price was changed\.$/);
    }
    assert.equal(w.fleet.prices('nobody', { offers: { C: '1.10' } }).status, 404);
    await w.vt.advance(60_000);
    assert.deepEqual(sends(kit, n), []);
    assert.equal(JSON.stringify([...w.kvMap.keys()]), kv);
    assert.equal(said(w, /A call for new prices was refused: /).length, 5, 'the five that bots.json does not allow');
    await w.vt.advance(SESSION_MS);
    await alarm;
  });

  test('several entries of a token on one side: a list, in bots.json\'s order; null in it is bots.json\'s own price', async () => {
    const ladder = [C_SELL, { ...C_SELL, price: '1.10', max: '50' }, { ...C_SELL, price: '1.15', max: '20' }];
    const { w, kit, alarm } = await running(bot({ offers: ladder }));
    const n = kit.calls.length;
    assert.match(String(w.fleet.prices('market', { offers: { C: '1.12' } }).body.error), /of which the bot has 3 entries to sell: give a list of 3 prices/);
    const r = w.fleet.prices('market', { offers: { C: ['1.07', null, '1.18'] } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(pricesOf(w), ['sell C (entry 1 of 3) 1.07 call', 'sell C (entry 2 of 3) 1.10 bots.json', 'sell C (entry 3 of 3) 1.18 call', 'buy C 0.97 bots.json']);
    await w.vt.advance(1_000);
    assert.deepEqual(sends(kit, n), ['repriceOffer 1 1.07', 'repriceOffer 3 1.18']);
    // null alone: all of them back.
    w.fleet.prices('market', { offers: { C: null } });
    assert.equal(w.kvMap.has('prices:market'), false);
    await w.vt.advance(SESSION_MS);
    await alarm;
    assert.deepEqual(sends(kit, n).slice(2), ['repriceOffer 1 1.05', 'repriceOffer 3 1.15']);
  });
});

describe('rebuy: a sale\'s USDC kept for chosen bids, on a host', () => {
  const SINCE = '2026-09-21T00:00:00Z';
  const C_BID = { symbol: 'C', total: '50', min: '2', max: '50', price: '0.98' };
  const RA_BID = { symbol: 'RA', total: '100', min: '2', max: '50', price: '0.95' };
  /** The USDC of TAZ sales, all of it, kept to buy RA. */
  const RA_FROM_TAZ = { TAZ: { buy: { RA: 100 }, since: SINCE } };
  /** A TAZ offer and two bids, sized from the balances; rebuy when `o` gives it. */
  const sizedBot = (o: Record<string, unknown> = {}) => devnetBot({ bids: [C_BID, RA_BID], sizeFromBalances: true, sizeEveryS: 3_600, holdBack: { USDC: '20' }, ...o });
  const said = (w: World, re: RegExp) => w.host.lines.filter((l) => re.test(l));
  const botOf = (w: World, name = 'market') => (w.fleet.status().body.bots as Array<Record<string, unknown>>).find((b) => b.name === name)!;
  const TOKEN = 'k'.repeat(TOKEN_MIN);
  /** The control API in front of a world's fleet, as the Worker serves it. */
  const api = (w: World): FleetApi => ({
    status: () => w.fleet.status(), logs: (n, k) => w.fleet.logs(n, k), dryRun: (n) => w.fleet.dryRun(n),
    start: (n, mainnet) => w.fleet.start(n, { mainnet }), prices: (n, body) => w.fleet.prices(n, body), stop: (n) => w.fleet.stop(n), halt: (n) => w.fleet.halt(n)
  });
  const statusText = async (w: World) => (await handle(new Request('https://p2p-bots.example.workers.dev/status?text', { headers: { authorization: `Bearer ${TOKEN}` } }), TOKEN, api(w))).text();
  /**
   * A TAZ sale of the bot's by hand (no offer of its own): 27.5 TAZ for 30.150753 USDC, which is 30 after the board's
   * 0.5% fee. Its secret left at `at`, and it ended 30 s later.
   */
  const tazSale = (kit: FakeKit, id: number, at: number): LocalTrade => ({
    id, network: 'devnet', offerId: 4242, role: 'S', maker: false, symbol: 'TAZ', taz: tokenToRaw('TAZ', '27.5').toString(), usdc: '30150753', price: '1096391',
    myPha: kit.address.pha, myBase: kit.address.base.toLowerCase(), feeShown: 50, secretSentAt: at, txs: {}, status: 'done', createdAt: at - 60_000, updatedAt: at + 30_000, endedAt: at + 30_000
  });

  /** Move a world's clock a second at a time until `cond` holds. */
  async function until(w: World, cond: () => boolean, what: string, max = 120): Promise<void> {
    for (let i = 0; i < max; i++) {
      if (cond()) return;
      await w.vt.advance(1_000);
    }
    assert.fail(`${what} did not happen`);
  }

  test('the kept look: a bot without rebuy keeps the one it had before rebuy came; adding an entry, changing its since or a percent, and removing it look at once', async () => {
    const w = world({ market: sizedBot() });
    await w.fleet.start('market');
    const kit = w.kits.get('market')!;
    await session(w);
    assert.equal(kit.reads.balances, 1);
    // What a Worker from before rebuy kept a look for: the offers and holdBack alone. A bot without rebuy has the same value.
    const cfg = loadBots({ market: sizedBot() }).list[0]!.cfg!;
    const before = JSON.stringify([cfg.offers, cfg.holdBack]);
    assert.equal((w.kvMap.get('size:market') as { of: string }).of, before);
    // Its record as that Worker wrote it (a look 10 minutes ago), and its kept config, which has no rebuy key.
    const lookedAt = w.vt.now() - 600_000;
    const old = { of: before, at: lookedAt, lookedAt, said: 'Sized the offers from the balances: 3 listed. The next look is in 3600 s.' };
    w.kvMap.set('size:market', old);
    const kept = structuredClone(w.kvMap.get('cfg:market')) as Record<string, unknown>;
    delete kept.rebuy;
    w.kvMap.set('cfg:market', kept);
    // A deploy of this code: the look is still the bot's own, and the next session does not look.
    const w2 = world({ market: sizedBot() }, {}, w);
    assert.deepEqual(botOf(w2).sizing, { everyS: 3_600, lastLookAt: new Date(lookedAt).toISOString(), nextLookAt: new Date(lookedAt + 3_600_000).toISOString(), lastLook: old.said });
    await session(w2);
    assert.equal(kit.reads.balances, 1, 'no look across the upgrade');
    // A deploy that adds an entry: the kept look was made without it, so the next session looks at once.
    const w3 = world({ market: sizedBot({ rebuy: RA_FROM_TAZ }) }, {}, w2);
    assert.deepEqual(botOf(w3).sizing, { everyS: 3_600, lastLookAt: null, nextLookAt: null, lastLook: null });
    await session(w3);
    assert.equal(kit.reads.balances, 2);
    // The same deploy again: nothing is read.
    const w4 = world({ market: sizedBot({ rebuy: RA_FROM_TAZ }) }, {}, w3);
    await session(w4);
    assert.equal(kit.reads.balances, 2);
    // Another since, then another percent, then no entry at all: each deploy looks at once.
    const later = '2026-09-21T12:00:00Z';
    let v = w4;
    for (const [n, rebuy] of [{ TAZ: { buy: { RA: 100 }, since: later } }, { TAZ: { buy: { RA: 50 }, since: later } }, undefined].entries()) {
      v = world({ market: sizedBot(rebuy ? { rebuy } : {}) }, {}, v);
      assert.equal((botOf(v).sizing as { lastLookAt: string | null }).lastLookAt, null, JSON.stringify(rebuy));
      await session(v);
      assert.equal(kit.reads.balances, 3 + n, JSON.stringify(rebuy));
    }
    // An empty rebuy names nothing: the look made without an entry stands.
    v = world({ market: sizedBot({ rebuy: {} }) }, {}, v);
    await session(v);
    assert.equal(kit.reads.balances, 5);
    assert.equal(kit.count('postOffer'), 3, 'nothing listed again: every bid was listed at its total from the first look');
  });

  test('with rebuy: the session says the sale; its look says what is kept, and so do status and its ?text; a take on another bid that would spend it waits; the dry run of the stopped bot counts it', async () => {
    const w = world({ market: sizedBot({ sizeEveryS: 300, holdBack: {}, rebuy: RA_FROM_TAZ }) });
    await w.fleet.start('market');
    const kit = w.kits.get('market')!;
    // A sale whose trade ended a minute before the session; the bot holds 12.345 TAZ and 75 mUSDC.
    kit.trades = [tazSale(kit, 812, T0 - 90_000)];
    kit.tokens.set('TAZ', tokenToRaw('TAZ', '12.345'));
    kit.usdc = usdcToRaw('75');
    const a = w.fleet.alarm();
    await until(w, () => w.kvMap.has('size:market'), 'the first look');
    assert.equal(said(w, /\[market\] Trade #812 sold 27\.5 TAZ for 30 mUSDC after the fee: rebuy keeps that mUSDC to buy RA \(30 mUSDC kept from TAZ sales now\)\.$/).length, 1);
    // The C bid comes first, and lists only what is not kept: 45 mUSDC at 0.98. The RA bid lists the 30 kept for it.
    assert.deepEqual(kit.calls.filter((c) => c.fn === 'postOffer').map((c) => [(c.arg as OfferInput).symbol, (c.arg as OfferInput).total]), [['TAZ', '12.34'], ['C', '45.91'], ['RA', '31.58']]);
    const look = (w.kvMap.get('size:market') as { said: string }).said;
    assert.equal(look, 'Sized the offers from the balances: 3 listed. Kept for rebuy: 30 mUSDC from TAZ sales, to buy RA. The next look is in 300 s.');
    assert.equal((botOf(w).sizing as { lastLook: string | null }).lastLook, look);
    const text = await statusText(w);
    assert.ok(text.split('\n').includes(`  last look: ${look}`), text);
    // A withdrawal leaves the bot 40 mUSDC. A take on the C bid that would spend the 30 kept to buy RA waits; one that
    // fits in the other 10 is accepted, and so is one on the RA bid, which may spend them.
    kit.usdc = usdcToRaw('40');
    const bid = (symbol: string) => kit.offers.find((o) => o.symbol === symbol && o.closedAt == null)!;
    const take = (id: number, symbol: string, amount: string, usdc: string) => ({ id, offerId: bid(symbol).id, symbol, taz: tokenToRaw(symbol, amount).toString(), usdc: usdcToRaw(usdc).toString(), status: 'requested' }) as unknown as Trade;
    const reads = kit.reads.readFunds;
    assert.equal(await kit.policy!.accept!(take(900, 'C', '20', '19.6'), { offer: bid('C'), checks: { ok: true } }), false, 'held');
    assert.equal(kit.reads.readFunds, reads + 1, 'the guard read the bot\'s USDC');
    assert.equal(said(w, new RegExp(`\\[market\\] Take #900 on offer #${bid('C').id} waits: rebuy keeps 30 mUSDC of this bot's mUSDC to buy RA\\.$`)).length, 1);
    assert.equal(await kit.policy!.accept!(take(901, 'C', '8', '7.84'), { offer: bid('C'), checks: { ok: true } }), true, 'inside the USDC that is not kept');
    assert.equal(await kit.policy!.accept!(take(902, 'RA', '20', '19'), { offer: bid('RA'), checks: { ok: true } }), true, 'the RA bid may spend what is kept to buy RA');
    await w.vt.advance(SESSION_MS);
    await a;
    // Stopped: its dry run says what is kept, and how it was counted.
    assert.equal((await w.fleet.stop('market')).status, 200);
    await session(w);
    assert.equal(botOf(w).mode, 'stopped');
    const r = await w.fleet.dryRun('market');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const lines = r.body.lines as string[];
    assert.ok(lines.some((l) => l.endsWith('; it keeps the mUSDC of its TAZ sales to buy RA (rebuy).')), lines.join('\n'));
    assert.ok(lines.includes(`[market] Rebuy: 30 mUSDC kept from TAZ sales since ${SINCE}, to buy RA (1 sale counted, no buy charged).`), lines.join('\n'));
  });

  test('K7 and K8: the dry run reads rebuy at the host\'s time, as its sessions do: a sale whose secret left a minute ago is on its way, and 10 minutes later no longer; a since still to come is said, one that has passed is not', async () => {
    const dry = async (x: World): Promise<string[]> => {
      const r = await x.fleet.dryRun('market');
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body.lines as string[];
    };
    const w = world({ market: sizedBot({ rebuy: RA_FROM_TAZ }) });
    const kit = new FakeKit(w.vt.now, 'devnet');
    w.kits.set('market', kit);
    // A TAZ sale whose secret left a minute before the host's time, and whose trade has not ended.
    const open: LocalTrade = { ...tazSale(kit, 813, T0 - 60_000), status: 'pha_locked', updatedAt: T0 - 60_000 };
    delete open.endedAt;
    kit.trades = [open];
    // Until 10 minutes after its secret: T0 + 9 minutes (review R3-4).
    const ON_ITS_WAY = '[market] Rebuy: the mUSDC of trade #813, a TAZ sale, is on its way to this bot; a start lists no bid until it has come in (until 2026-09-21T14:22:20Z at the latest), and leaves a listed bid as it is for 3 minutes at most, then sizes it on the figures of the moment.';
    const first = await dry(w);
    assert.ok(first.includes(ON_ITS_WAY), first.join('\n'));
    assert.ok(!first.some((l) => l.includes('is still to come')), first.join('\n'));
    await w.vt.advance(10 * 60_000);
    const later = await dry(w);
    assert.ok(!later.some((l) => l.includes('on its way')), later.join('\n'));
    assert.ok(later.includes(`[market] Rebuy: 30 mUSDC kept from TAZ sales since ${SINCE}, to buy RA (1 sale counted, no buy charged).`), later.join('\n'));
    // A since after the host's time (and long before this test runs): said, after the sizing words.
    const SOON = '2026-09-22T00:00:00Z';
    const v = world({ market: sizedBot({ rebuy: { TAZ: { buy: { RA: 100 }, since: SOON } } }) });
    v.kits.set('market', new FakeKit(v.vt.now, 'devnet'));
    const lines = await dry(v);
    const sizing = lines.findIndex((l) => l.startsWith('[market] Sizes its offers from the balances'));
    assert.ok(sizing >= 0, lines.join('\n'));
    assert.equal(lines[sizing + 1], `[market] rebuy.TAZ: its since (${SOON}) is still to come: no TAZ sale counts before it.`);
  });

  test('an orphan stops cleanly whether its kept config has rebuy or no such key (as a Worker from before rebuy kept it)', async () => {
    for (const rebuy of [undefined, RA_FROM_TAZ]) {
      const w = world({ market: sizedBot(rebuy ? { rebuy } : {}) });
      await w.fleet.start('market');
      const kit = w.kits.get('market')!;
      if (rebuy) kit.trades = [tazSale(kit, 812, T0 - 90_000)];
      await session(w);
      assert.equal(kit.count('postOffer'), 3);
      if (!rebuy) {
        const kept = structuredClone(w.kvMap.get('cfg:market')) as Record<string, unknown>;
        assert.deepEqual(kept.rebuy, {}, 'this code keeps the key');
        delete kept.rebuy;
        w.kvMap.set('cfg:market', kept);
      }
      // A deploy without it.
      const w2 = world({ other: devnetBot() }, { OTHER_PHA_KEY: '{}', OTHER_BASE_KEY: '{}' }, w);
      assert.equal(botOf(w2).mode, 'stopping');
      assert.equal(botOf(w2).orphan, true);
      await session(w2);
      assert.equal(kit.count('cancelOffer'), 3, 'its offers cancelled');
      assert.equal(kit.count('postOffer'), 3, 'nothing listed');
      const after = botOf(w2);
      assert.equal(after.mode, 'stopped', String(rebuy && 'with rebuy'));
      assert.match(String(after.note), /Stopped cleanly after it left bots\.json/);
      assert.equal(after.lastError, undefined);
      assert.deepEqual(said(w2, /This session could not run|The bot stopped:/), []);
    }
  });
});
