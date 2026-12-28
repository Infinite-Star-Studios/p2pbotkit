/**
 * The runner's offers and bids that track SOUL's price from outside the
 * board (`track`: examples/seller-bot.ts with examples/soul-price.ts). The
 * tests drive the real trade() and runBot() on a fake kit with a virtual
 * clock, and a fake fetch that serves the five price sources at their exact
 * URLs (origin, path and query) and throws on anything else:
 *
 *   - the config: a third pricing mode beside "price" and "follow", its
 *     refusals, check 7 and the take bound at its limitPrice, priceKeyFiles;
 *   - the shared matcher: entries with a price keep their own offers first,
 *     then each tracked entry takes the offer nearest its price now;
 *   - a tracked sell and bid listed at their prices now, once run() has
 *     started; repriced in place after a move of 0.5% or more, not before;
 *   - pulled while the price is stale, while the sources disagree, or after
 *     a swing of more than 10% within an hour, and listed again once the
 *     price is back; a reprice the kit refuses (check 7) pulls too; a cancel
 *     that fails leaves the offer UNCONFIRMED, its takes held;
 *   - the accept guard: a take waits for a read of the exchange made after
 *     it came (a reading timed after now, as after the machine's clock
 *     stepped back, never counts as one), and is held past the slip or past
 *     the limit; it takes the offer by its terms (a closed record by the
 *     entry that listed it, else by the nearest price now), keeps the kit's
 *     own rule for an entry without `track` (a fixed entry's at its price
 *     only), and holds the takes on an offer no entry lists, which is
 *     cancelled before run();
 *   - a reprice the board did not take, a long price history, a restart,
 *     and sizeFromBalances with a tracked bid sized at its limit;
 *   - entries with the same terms (each keeps the offer it had, one that can
 *     list keeps its offer, and an offer the bot repriced is never a fixed
 *     entry's), an entry the kit refuses at its price now, the board's price
 *     known or in doubt (a failed reprice is sent again in the same run
 *     only), CLOSED, a changed limitPrice, a failure of the board as a whole;
 *   - the bot never meets its own other side;
 *   - the dry run's lines (a shared reader's kept sources, a due source the
 *     look had no time for, the key labels and their advice, the closing
 *     line by its cause), a stop's status, priceKeyFiles read from 0600
 *     files, no key in any line, a price held at its limit, and the exact
 *     0.5% edges;
 *   - a config without `track` runs exactly as before.
 *
 * No request leaves this process: every price reader here reads through the
 * fake fetch, or through none, and globalThis.fetch fails the test if called.
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PhantasmaKeys } from 'phantasma-sdk-ts';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { tokenToRaw, usdcToRaw, SafetyError, BoardError, type LocalOffer, type LocalTrade, type OfferInput, type Policy } from '../src/index.js';
import type { Offer, Trade, PendingCreate } from '../src/types.js';
import { P2P_TOKENS } from '../src/pins.js';
import { offerCheck } from '../src/checks.js';
import {
  trade, runBot, dryRunRest, parseBotConfig, parseHostedConfig, describeOffer, matchOffers, offerFits, pricesNow, botPolicy, lowestListed, trackedSources, usdText,
  SESSION_PAUSED, MOVE_BPS, TAKE_SLIP_BPS, RELIST_AFTER,
  type BotKit, type BotOffer, type HostedBotConfig, type TrackedStatus, type TrackedPrice
} from '../examples/seller-bot.js';
import { PriceReader, type TrackSource, type FeedState, type PriceKeys } from '../examples/soul-price.js';
import type { ConfigFeed } from '../examples/live-prices.js';

// ── No real network ──────────────────────────────────────────────────────────

/** Every call of the process's own fetch: none may come (each test reads through a fake, or through no fetch at all). */
const realFetchCalls: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request) => {
  realFetchCalls.push(String(input instanceof Request ? input.url : input));
  throw new Error('a test reached for the network');
}) as typeof fetch;
after(() => {
  globalThis.fetch = realFetch;
  assert.deepEqual(realFetchCalls, [], 'no test reached for the network');
});

const dirs: string[] = [];
after(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});
async function tempDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'kit-track-'));
  dirs.push(d);
  return d;
}

// ── Virtual time ─────────────────────────────────────────────────────────────

/** The time the tests start at (ms): 2026-12-05 13:45:13 UTC. */
const T0 = Date.parse('2026-12-05T13:45:13Z');
/** Real wait for the runner's own promises to settle between virtual ticks. */
const settle = (ms = 8) => new Promise<void>((r) => setTimeout(r, ms));

class VTime {
  ms = T0;
  #timers: Array<{ at: number; done: () => void }> = [];
  now = (): number => this.ms;
  /** A wait that lasts until advance() reaches it, or its signal aborts. A wait of 0 ends at once. */
  sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise<void>((resolve) => {
    if (signal?.aborted || !(ms > 0)) {
      resolve();
      return;
    }
    const t = {
      at: this.ms + ms,
      done: () => {
        signal?.removeEventListener('abort', t.done);
        this.#timers = this.#timers.filter((x) => x !== t);
        resolve();
      }
    };
    this.#timers.push(t);
    signal?.addEventListener('abort', t.done, { once: true });
  });

  async advance(ms: number): Promise<void> {
    const end = this.ms + ms;
    for (let guard = 0; guard < 10_000; guard++) {
      const due = this.#timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.ms = Math.max(this.ms, due.at);
      due.done();
      await settle(2);
    }
    this.ms = end;
    await settle();
  }
}

/** Move virtual time until `cond`, at most `max` steps. */
async function until(vt: VTime, cond: () => boolean | Promise<boolean>, what: string, o: { stepMs?: number; max?: number } = {}): Promise<void> {
  for (let i = 0; i < (o.max ?? 1_000); i++) {
    if (await cond()) return;
    await vt.advance(o.stepMs ?? 5_000);
  }
  assert.fail(`${what} did not happen`);
}

/** Await `p` while virtual time moves on. */
async function drive<T>(vt: VTime, p: Promise<T>): Promise<T> {
  let done = false;
  const q = p.finally(() => { done = true; });
  for (let i = 0; i < 2_000 && !done; i++) await vt.advance(1_000);
  assert.ok(done, 'it did not finish');
  return q;
}

function sink(): { lines: string[]; out: (l: string) => void } {
  const lines: string[] = [];
  return { lines, out: (l: string) => { lines.push(l); } };
}

// ── The price sources ────────────────────────────────────────────────────────

/** Each source's URL, written out here (not taken from the module): the fake answers these and nothing else. */
const URL_OF: Readonly<Record<TrackSource, string>> = {
  coinpaprika: 'https://api.coinpaprika.com/v1/tickers/soul-phantasma',
  coinmarketcap: 'https://pro-api.coinmarketcap.com/public-api/v3/cryptocurrency/quotes/latest?id=2827',
  coingecko: 'https://api.coingecko.com/api/v3/simple/price?ids=phantasma&vs_currencies=usd&include_last_updated_at=true&precision=full',
  kucoin: 'https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=SOUL-USDT',
  gate: 'https://api.gateio.ws/api/v4/spot/tickers?currency_pair=SOUL_USDT'
};
const CMC_KEYED = 'https://pro-api.coinmarketcap.com/v3/cryptocurrency/quotes/latest?id=2827';
const sourceOf = (url: string): TrackSource | null => (url === CMC_KEYED ? 'coinmarketcap' : (Object.keys(URL_OF) as TrackSource[]).find((s) => URL_OF[s] === url) ?? null);

/** USD text as 1e-12 units, and back. */
const units12 = (usd: string): bigint => {
  const [w, f = ''] = usd.split('.');
  return BigInt(w!) * 10n ** 12n + BigInt(f.padEnd(12, '0'));
};
const text12 = (u: bigint): string => {
  const f = (u % 10n ** 12n).toString().padStart(12, '0').replace(/0+$/, '');
  return `${u / 10n ** 12n}${f ? `.${f}` : ''}`;
};

/** A source's answer for a price of `usd` (decimal text) at `at` (ms): an exchange's book is 1% wide around it. */
function bodyOf(s: TrackSource, usd: string, at: number): string {
  const mid = units12(usd);
  const half = mid / 200n;
  const bid = text12(mid - half), ask = text12(mid + half);
  switch (s) {
    case 'coinpaprika': return JSON.stringify({ id: 'soul-phantasma', symbol: 'SOUL', last_updated: new Date(at).toISOString().replace(/\.\d{3}Z$/, 'Z'), quotes: { USD: { price: Number(usd) } } });
    case 'coinmarketcap': return JSON.stringify({ data: [{ id: 2827, symbol: 'SOUL', quote: [{ id: 2781, symbol: 'USD', price: Number(usd), last_updated: new Date(at).toISOString() }] }], status: { error_code: '0' } });
    case 'coingecko': return JSON.stringify({ phantasma: { usd: Number(usd), last_updated_at: Math.floor(at / 1000) } });
    case 'kucoin': return JSON.stringify({ code: '200000', data: { bestBid: bid, bestAsk: ask } });
    case 'gate': return JSON.stringify([{ currency_pair: 'SOUL_USDT', highest_bid: bid, lowest_ask: ask }]);
  }
}

/** What a source answers: its price (USD per SOUL, decimal text), another HTTP status, or no answer at all. */
type Answer = { usd: string } | { status: number } | 'none';

/** The five sources on a fake fetch: each answers what the test set, at the clock's time; any other URL throws. */
class Feed {
  readonly calls: Array<{ url: string; method: string; headers: Record<string, string>; redirect: string | undefined }> = [];
  readonly unknown: string[] = [];
  readonly answers = new Map<TrackSource, Answer>();
  /** While set, every answer waits for it: a test holds a read back. */
  hold: Promise<void> | null = null;
  constructor(readonly now: () => number) {}

  set(o: Partial<Record<TrackSource, Answer | string>>): this {
    for (const [s, a] of Object.entries(o)) this.answers.set(s as TrackSource, typeof a === 'string' ? { usd: a } : a!);
    return this;
  }

  count(s: TrackSource): number {
    return this.calls.filter((c) => sourceOf(c.url) === s).length;
  }

  readonly fetch = (async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => { headers[k] = v; });
    this.calls.push({ url, method: init.method ?? 'GET', headers, redirect: init.redirect });
    const s = sourceOf(url);
    if (!s) {
      this.unknown.push(url);
      throw new TypeError(`no route for ${url}`);
    }
    if (this.hold) await this.hold;
    const a = this.answers.get(s) ?? 'none';
    if (a === 'none') throw new TypeError('fetch failed');
    if ('status' in a) return new Response('{}', { status: a.status, headers: { 'content-type': 'application/json' } });
    return new Response(bodyOf(s, a.usd, this.now()), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

// ── A fake kit ───────────────────────────────────────────────────────────────

const newPha = () => PhantasmaKeys.generate().Address.Text;
const newBase = () => privateKeyToAccount(generatePrivateKey()).address;

/** The part of a Kit the runner uses, recording every call; its board lists the open offers at their prices there. */
class TrackKit {
  readonly network = 'devnet' as const;
  readonly address = { pha: newPha(), base: newBase() };
  offers: LocalOffer[] = [];
  trades: LocalTrade[] = [];
  calls: Array<{ fn: string; arg?: unknown; at: number }> = [];
  running = false;
  policy: Policy | undefined;
  /** Raw units of every token on Phantasma, and raw USDC on Base. */
  tokens = 10n ** 15n;
  usdc = 10n ** 10n;
  /** The price the board lists an offer at, where it is not the record's (a reprice the board never took). */
  boardPrice = new Map<number, string>();
  /** Offers the board's public list leaves out. */
  hidden = new Set<number>();
  /** The trades the board shows on an offer (its heartbeat). */
  takes = new Map<number, Array<{ id: number; status: string }>>();
  /** The calls that fail while named here: 'cancelOffer', 'repriceOffer', 'offers', 'balances' (the Phantasma balances). */
  failing = new Set<string>();
  /** Offers the board has closed: a reprice of one is answered CLOSED (after the kit wrote its record, as the kit does). */
  closed = new Set<number>();
  /** Offers whose reprice the board does not take now (UNAVAILABLE), whatever it answers of the others. */
  stuck = new Set<number>();
  /** While set, the store's list of the offers waits for it: a test holds a step in its store read. `listings` counts the calls. */
  listGate: Promise<void> | null = null;
  listings = 0;
  pending: Array<{ kind: 'offer' | 'take'; sentAt: number | null }> = [];
  #next = 1;

  constructor(readonly clock: () => number) {}

  #call(fn: string, arg?: unknown): void {
    this.calls.push({ fn, arg, at: this.clock() });
  }

  count(fn: string): number {
    return this.calls.filter((c) => c.fn === fn).length;
  }

  args(fn: string): unknown[] {
    return this.calls.filter((c) => c.fn === fn).map((c) => c.arg);
  }

  open(): LocalOffer[] {
    return this.offers.filter((o) => o.closedAt == null);
  }

  /** As the store's patchOffer: a price joins the history, unless it is the last one there already. */
  #record(o: LocalOffer, price: string): void {
    o.price = price;
    if (o.priceHistory.at(-1)?.price !== price) o.priceHistory = [...o.priceHistory, { price, at: this.clock() }];
  }

  readonly board = {
    api: 'https://apiops.saturnx.cc',
    offers: async (q: { symbol?: string } = {}, o: unknown = {}): Promise<Offer[]> => {
      this.#call('board.offers', { q, o });
      if (this.failing.has('offers')) throw new BoardError('UNAVAILABLE', 503, true);
      return this.open().filter((x) => !this.hidden.has(x.id) && (!q.symbol || x.symbol === q.symbol))
        .map((x) => ({ id: x.id, symbol: x.symbol, side: x.side, status: 'open', price: this.boardPrice.get(x.id) ?? x.price, remaining: x.tazTotal }) as unknown as Offer);
    },
    recent: async () => ({ trades: [], next: null }),
    reference: async () => { throw new Error('no reference on the fake kit'); },
    heartbeat: async (id: number) => {
      this.#call('heartbeat', id);
      const o = this.offers.find((x) => x.id === id);
      if (!o || o.closedAt != null) throw new BoardError('CLOSED', 409, false);
      const offer = { id, status: 'open', price: this.boardPrice.get(id) ?? o.price, remaining: o.tazTotal, follow: null } as unknown as Offer;
      return { offer, trades: (this.takes.get(id) ?? []) as unknown as Trade[], waited: false };
    }
  };

  readonly store = {
    listOffers: async () => {
      this.listings++;
      if (this.listGate) await this.listGate;
      return this.offers.map((o) => ({ ...o, priceHistory: [...o.priceHistory] }));
    },
    listTrades: async () => this.trades.map((t) => ({ ...t })),
    /** A new price in the record alone: the board goes on listing the one it had. */
    patchOffer: async (id: number, patch: { price?: string }): Promise<LocalOffer> => {
      const o = this.offers.find((x) => x.id === id)!;
      if (!this.boardPrice.has(id)) this.boardPrice.set(id, o.price);
      this.#record(o, patch.price!);
      return { ...o, priceHistory: [...o.priceHistory] };
    },
    listPending: async () => this.pending.map((p) => ({ ...p })) as unknown as PendingCreate[]
  };

  readonly pha = {
    balances: async () => {
      if (this.failing.has('balances')) throw new Error('the fake Phantasma RPC does not answer');
      return new Map(P2P_TOKENS.map((t) => [t.symbol, { raw: this.tokens, decimals: t.decimals }]));
    }
  };

  readonly base = {
    readFunds: async () => ({ usdc: this.usdc, allowance: 0n, eth: 10n ** 18n })
  };

  async preflight() {
    return { network: this.network, ok: true, address: this.address, items: [{ name: 'pins', ok: true, text: 'pinned' }], balances: { pha: null, base: null }, clockSkewS: 0 };
  }

  /** As the kit: check 7 at its price, then a record with the price as its first price history. */
  async postOffer(o: OfferInput): Promise<LocalOffer> {
    this.#call('postOffer', o);
    const raw = (v: string) => tokenToRaw(o.symbol, v);
    const price = usdcToRaw(o.price ?? o.follow!.limitPrice);
    const p7 = offerCheck('devnet', { symbol: o.symbol, tazTotal: raw(o.total), tazMin: raw(o.min), tazMax: raw(o.max), price });
    if (p7) throw new SafetyError(p7.code, p7.text);
    const rec: LocalOffer = {
      id: this.#next++, network: 'devnet', side: o.side, symbol: o.symbol, makerPha: this.address.pha, makerBase: this.address.base.toLowerCase(),
      tazTotal: raw(o.total).toString(), tazMin: raw(o.min).toString(), tazMax: raw(o.max).toString(), price: price.toString(),
      makerToken: 'ab'.repeat(32), tokenSource: 'client', priceHistory: [{ price: price.toString(), at: this.clock() }],
      follow: o.follow ? { offsetBps: o.follow.offsetBps, limitPrice: usdcToRaw(o.follow.limitPrice).toString(), dailyMax: raw(o.follow.dailyMax ?? o.total).toString() } : null,
      acceptOnTheirOwn: o.acceptOnTheirOwn !== false, mode: o.mode ?? 'standard', createdAt: this.clock(), closedAt: null
    };
    this.offers.push(rec);
    return { ...rec };
  }

  async cancelOffer(id: number): Promise<void> {
    this.#call('cancelOffer', id);
    if (this.failing.has('cancelOffer')) throw new Error('the fake board refused the cancel');
    const o = this.offers.find((x) => x.id === id);
    assert.ok(o, `cancel of an offer the kit does not keep (#${id})`);
    o.closedAt = this.clock();
  }

  /** As the kit: check 7 at the new price (OFFER_INVALID, nothing written); then the record and its history; then the board. */
  async repriceOffer(id: number, change: { price: string }): Promise<void> {
    this.#call('repriceOffer', { id, ...change });
    const o = this.offers.find((x) => x.id === id);
    assert.ok(o, `reprice of an offer the kit does not keep (#${id})`);
    const price = usdcToRaw(change.price);
    const p7 = offerCheck('devnet', { symbol: o.symbol, tazTotal: o.tazTotal, tazMin: o.tazMin, tazMax: o.tazMax, price });
    if (p7) throw new SafetyError(p7.code, p7.text);
    const before = this.boardPrice.get(id) ?? o.price;
    this.#record(o, price.toString());
    if (this.closed.has(id)) throw new BoardError('CLOSED', 409, false);
    if (this.failing.has('repriceOffer') || this.stuck.has(id)) {
      this.boardPrice.set(id, before);
      throw new BoardError('UNAVAILABLE', 503, true);
    }
    this.boardPrice.delete(id);
  }

  async buyUpTo(o: unknown): Promise<LocalTrade[]> {
    this.#call('buyUpTo', o);
    return [];
  }

  async sellDownTo(o: unknown): Promise<LocalTrade[]> {
    this.#call('sellDownTo', o);
    return [];
  }

  async run(policy?: Policy, signal?: AbortSignal): Promise<void> {
    this.#call('run');
    this.policy = policy;
    this.running = true;
    await new Promise<void>((r) => {
      if (!signal || signal.aborted) r();
      else signal.addEventListener('abort', () => r(), { once: true });
    });
    this.running = false;
  }

  async close(): Promise<void> {
    this.#call('close');
  }
}

// ── The configs and a run ────────────────────────────────────────────────────

/** A sell of SOUL that tracks KuCoin, 4% over it, never under 0.0025; a bid 3% under it, never over 0.0032. */
const SELL = { symbol: 'SOUL', total: '200000', min: '1000', max: '50000', track: { source: 'kucoin', marginPct: 4, limitPrice: '0.0025' } };
const BID = { symbol: 'SOUL', total: '200000', min: '1000', max: '50000', track: { source: 'kucoin', marginPct: 3, limitPrice: '0.0032' } };
const SELL_WORDS = 'sell 200000 SOUL (1000 to 50000 per trade) tracking SOUL on kucoin +4%, never below 0.0025 mUSDC';
const BID_WORDS = 'buy 200000 SOUL (1000 to 50000 per trade) tracking SOUL on kucoin -3%, never above 0.0032 mUSDC';

const hosted = (o: Record<string, unknown>, network = 'devnet'): HostedBotConfig => parseHostedConfig({ network, ...o }, { apiKey: false });

/** A config refusal whose sentence matches. */
function refused(fn: () => unknown, re: RegExp): void {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof SafetyError, String(e));
    assert.equal(e.code, 'BAD_CONFIG');
    assert.match(e.detail, re);
    return true;
  });
}

interface Run { vt: VTime; kit: TrackKit; feed: Feed; reader: PriceReader; out: { lines: string[] }; end: AbortController; p: Promise<number>; tracked: TrackedStatus[]; signals: EventEmitter }

/**
 * The real trade() as one session of a host, on the fake kit, reading the fake sources (`at`: what they answer first);
 * each price step's status is kept. `stopping`: a session of a bot told to stop; `sized`: where a sizing keeps its time.
 * `now`: the clock the run, the kit, the sources and the reader read (the virtual clock by default; the naps always
 * run on it, so a test can step the machine's clock apart from them).
 */
function start(cfg: HostedBotConfig, o: { at?: Partial<Record<TrackSource, Answer | string>>; vt?: VTime; now?: () => number; kit?: TrackKit; feed?: Feed; reader?: PriceReader; stopping?: boolean; sized?: { load(): number | null; save(at: number): void }; config?: ConfigFeed } = {}): Run {
  const vt = o.vt ?? new VTime();
  const now = o.now ?? vt.now;
  const kit = o.kit ?? new TrackKit(now);
  const feed = o.feed ?? new Feed(now);
  if (o.at) feed.set(o.at);
  const reader = o.reader ?? new PriceReader({ fetch: feed.fetch, now });
  const out = sink();
  const end = new AbortController();
  const tracked: TrackedStatus[] = [];
  const signals = new EventEmitter();
  const p = trade(kit as unknown as BotKit, cfg, {
    say: out.out, usdc: 'mUSDC', now, sleep: vt.sleep, signals, prices: reader, ...(o.config ? { config: o.config } : {}),
    session: { until: end.signal, tracked: { save: (s) => { tracked.push(s); } }, ...(o.stopping ? { stopping: true } : {}), ...(o.sized ? { sized: o.sized } : {}) }
  });
  return { vt, kit, feed, reader, out, end, p, tracked, signals };
}

/** When the run's reader last tried to read `s` (0 before any try). */
const triedAt = (r: Run, s: TrackSource): number => r.reader.state(s)?.triedAt ?? 0;

/** Until the run's reader has kept a try of each of `sources` that came after `mark` (a time from triedAt): the try itself, not only its request. */
const readSince = (r: Run, sources: readonly TrackSource[], mark: number, what = 'the read'): Promise<void> => until(r.vt, () => sources.every((s) => triedAt(r, s) > mark), what, { stepMs: 1_000 });

/** Move virtual time on by `ms`, a second at a time (the runner's naps end as they would). */
async function walk(vt: VTime, ms: number): Promise<void> {
  for (let t = 0; t < ms; t += 1_000) await vt.advance(Math.min(1_000, ms - t));
}

/** A time as the dry run's lines print it (whole seconds). */
const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** A kept open offer of the bot's, as an earlier run or session left it (the fake kit's record, with its calls cleared). */
async function keptOffer(kit: TrackKit, o: Partial<OfferInput> & { price: string }): Promise<LocalOffer> {
  const rec = await kit.postOffer({ side: 'sell', symbol: 'SOUL', total: '200000', min: '1000', max: '50000', acceptOnTheirOwn: true, ...o } as OfferInput);
  kit.calls = [];
  return rec;
}

/** Wait (real time) until the runner has done `cond`, without moving virtual time. */
async function settleUntil(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400 && !cond(); i++) await settle(2);
  assert.ok(cond(), `${what} did not happen`);
}

async function stop(r: Run): Promise<void> {
  r.end.abort();
  assert.equal(await drive(r.vt, r.p), SESSION_PAUSED);
}

/** Until the run says this line. */
const says = (r: Run, line: string) => until(r.vt, () => r.out.lines.includes(line), `"${line}"`);

/** A take on `offer` at `price` (USDC text), as the kit hands it to the policy. */
const takeOf = (id: number, offer: LocalOffer, price: string): Trade => ({ id, offerId: offer.id, side: offer.side, symbol: offer.symbol, price: usdcToRaw(price).toString(), status: 'requested' }) as unknown as Trade;
const accept = (r: Run, t: Trade, offer: LocalOffer, ok = true) => r.kit.policy!.accept!(t, { offer, checks: ok ? { ok: true } : { ok: false, problem: { check: 17, code: 'ACCEPT_REFUSED', text: 'no', retry: true } } });

/** The kit's record of offer `id` now, as it hands it to the policy (a copy). */
const recordOf = (r: Run, id: number): LocalOffer => {
  const o = r.kit.offers.find((x) => x.id === id)!;
  return { ...o, priceHistory: [...o.priceHistory] };
};

/** Ask the guard about `t` every 5 s (as the kit asks again after a hold) for at most `ms`, until it says yes; `offer`: the record at each ask. Its answers. */
async function askEvery(r: Run, t: Trade, offer: LocalOffer | (() => LocalOffer), ms: number): Promise<boolean[]> {
  const out: boolean[] = [];
  for (let s = 0; s < ms; s += 5_000) {
    const yes = await accept(r, t, typeof offer === 'function' ? offer() : offer);
    out.push(yes);
    if (yes) break;
    await walk(r.vt, 5_000);
  }
  return out;
}

/** A fixed SOUL sell with the same terms as SELL, at 0.0030. */
const FIXED_30 = { symbol: 'SOUL', total: '200000', min: '1000', max: '50000', price: '0.0030' };
/** SELL at another margin: a rung of a sell ladder. */
const sellRung = (pct: number) => ({ ...SELL, track: { ...SELL.track, marginPct: pct } });
/** BID at another margin and min: a rung of a bid ladder. */
const bidRung = (pct: number, min = '1000') => ({ ...BID, min, track: { ...BID.track, marginPct: pct } });

// ── 1. The config ────────────────────────────────────────────────────────────

describe('track: the config', () => {
  test('a third pricing mode, exactly one of "price", "follow" and "track"; SOUL only, standard only; check 7 and the take bound at its limitPrice', () => {
    const cfg = hosted({ offers: [SELL], bids: [BID] });
    assert.deepEqual(cfg.offers, [
      { side: 'sell', symbol: 'SOUL', total: '200000', min: '1000', max: '50000', track: { source: 'kucoin', sources: ['kucoin'], marginPct: 4, marginBps: 400, limitPrice: '0.0025' } },
      { side: 'buy', symbol: 'SOUL', total: '200000', min: '1000', max: '50000', track: { source: 'kucoin', sources: ['kucoin'], marginPct: 3, marginBps: 300, limitPrice: '0.0032' } }
    ]);
    // "average" reads all five; a list reads those it names, in its order.
    const avg = hosted({ offers: [{ ...SELL, track: { source: 'average', marginPct: 4, limitPrice: '0.0025' } }], bids: [{ ...BID, track: { source: ['kucoin', 'gate', 'coingecko'], marginPct: 3, limitPrice: '0.0032' } }] });
    assert.deepEqual(avg.offers[0]!.track!.sources, ['coinpaprika', 'coinmarketcap', 'coingecko', 'kucoin', 'gate']);
    assert.deepEqual(avg.offers[1]!.track!.sources, ['kucoin', 'gate', 'coingecko']);
    // Its words: the settings, never the price now (a notes key and a status string).
    assert.equal(describeOffer(cfg.offers[0]!), 'sell 200000 SOUL (1000 to 50000 per trade) tracking SOUL on kucoin +4%, never below 0.0025 USDC');
    assert.equal(describeOffer(cfg.offers[1]!, 'mUSDC'), BID_WORDS);
    assert.equal(describeOffer(avg.offers[0]!), 'sell 200000 SOUL (1000 to 50000 per trade) tracking the average of SOUL on coinpaprika, coinmarketcap, coingecko, kucoin and gate +4%, never below 0.0025 USDC');
    assert.equal(describeOffer(avg.offers[1]!), 'buy 200000 SOUL (1000 to 50000 per trade) tracking the average of SOUL on kucoin, gate and coingecko -3%, never above 0.0032 USDC');
    // Exactly one of the three.
    refused(() => hosted({ offers: [{ ...SELL, price: '0.003' }] }), /^offers\[0\] has a "price", a "follow" or a "track", exactly one\.$/);
    refused(() => hosted({ bids: [{ ...BID, follow: { offsetBps: 0, limitPrice: '0.0032' } }] }), /^bids\[0\] has a "price", a "follow" or a "track", exactly one\.$/);
    refused(() => hosted({ offers: [{ symbol: 'SOUL', total: '200000', min: '1000', max: '50000' }] }), /^offers\[0\] has a "price", a "follow" or a "track", exactly one\.$/);
    // SOUL only; a standard offer only; the source's canonical name; a margin without a sign.
    refused(() => hosted({ offers: [{ ...SELL, symbol: 'TAZ', total: '30', min: '1', max: '5' }] }), /^offers\[0\]\.track reads outside prices of SOUL only; list TAZ with a "price" or a "follow"\.$/);
    refused(() => parseHostedConfig({ network: 'devnet', offers: [{ ...SELL, mode: 'instant' }] }, { apiKey: true }), /^offers\[0\]\.mode "instant" is not for an offer that tracks a price: list it as a standard offer \(leave "mode" out\)\.$/);
    refused(() => hosted({ offers: [{ ...SELL, track: { ...SELL.track, source: 'cmc' } }] }), /^offers\[0\]\.track\.source "cmc" is written "coinmarketcap"\.$/);
    refused(() => hosted({ bids: [{ ...BID, track: { ...BID.track, marginPct: -3 } }] }), /^bids\[0\]\.track\.marginPct has no sign: write 3 \(a buy lists 3% under the price\)\.$/);
    refused(() => hosted({ offers: [{ ...SELL, track: { ...SELL.track, extra: 1 } }] }), /^offers\[0\]\.track has an unknown key "extra"/);
    // Check 7 at limitPrice: 100 SOUL at 0.0032 is under 1 USDC.
    refused(() => hosted({ bids: [{ ...BID, min: '100' }] }), /^bids\[0\]: At this price the smallest trade is under 1 USDC\. Raise the minimum or the price\.$/);
    // One take at max and limitPrice: at most 1,000 USDC on mainnet (500000 SOUL at 0.0032 is 1,600), 10,000 on devnet.
    const big = { ...BID, total: '1000000', max: '500000' };
    refused(() => hosted({ bids: [big] }, 'mainnet'), /^bids\[0\]: at its limitPrice the largest trade costs over 1,000 USDC, the most one take of an offer that tracks a price may cost on mainnet \(as for one that follows the reference price\)\. Lower its max\.$/);
    assert.equal(hosted({ bids: [big] }).offers.length, 1, 'within devnet\'s 10,000 USDC');
    assert.equal(hosted({ bids: [{ ...big, max: '300000' }] }, 'mainnet').offers.length, 1, '960 USDC: within mainnet\'s bound');
  });

  test('priceKeyFiles: a config of files names the 0600 key files of coinmarketcap and coingecko; a hosted config refuses it; a config without it has no such key', () => {
    const files = { network: 'devnet', keys: { pha: 'a.json', base: 'b.json' }, dataDir: 'd' };
    assert.deepEqual(parseBotConfig({ ...files, priceKeyFiles: { coinmarketcap: './keys/cmc.txt', coingecko: './keys/cg.txt' } }).priceKeyFiles, { coinmarketcap: './keys/cmc.txt', coingecko: './keys/cg.txt' });
    assert.deepEqual(parseBotConfig({ ...files, priceKeyFiles: { coingecko: './keys/cg.txt', coinmarketcap: null } }).priceKeyFiles, { coingecko: './keys/cg.txt' });
    assert.equal('priceKeyFiles' in parseBotConfig(files), false, 'a config without it is unchanged');
    assert.equal('priceKeyFiles' in parseBotConfig({ ...files, priceKeyFiles: null }), false);
    refused(() => parseBotConfig({ ...files, priceKeyFiles: { kucoin: 'k.txt' } }), /^priceKeyFiles has an unknown key "kucoin" \(allowed: coinmarketcap, coingecko\)\.$/);
    refused(() => parseBotConfig({ ...files, priceKeyFiles: 'k.txt' }), /^priceKeyFiles is an object such as/);
    refused(() => parseBotConfig({ ...files, priceKeyFiles: { coingecko: 7 } }), /^priceKeyFiles\.coingecko is text, or null\.$/);
    refused(() => hosted({ priceKeyFiles: { coingecko: 'k.txt' } }), /^The config has "priceKeyFiles", which names a file on a machine\./);
    assert.equal('priceKeyFiles' in hosted({ offers: [SELL] }), false);
    // One that names no file at all is left out, as a config without it.
    assert.equal('priceKeyFiles' in parseBotConfig({ ...files, priceKeyFiles: {} }), false);
    assert.equal('priceKeyFiles' in parseBotConfig({ ...files, priceKeyFiles: { coinmarketcap: null } }), false);
    assert.equal('priceKeyFiles' in parseBotConfig({ ...files, priceKeyFiles: { coinmarketcap: null, coingecko: null } }), false);
  });

  test('the helpers the Cloudflare code shares: the sources a config tracks (in the order "average" reads them), the lowest price a bid lists at, and a reference in USD as the lines print it', () => {
    const cfg = hosted({ offers: [{ ...SELL, track: { ...SELL.track, source: ['gate', 'coingecko'] } }, { symbol: 'TAZ', total: '30', min: '1', max: '5', price: '1.08' }], bids: [BID] });
    assert.deepEqual(trackedSources(cfg.offers), ['coingecko', 'kucoin', 'gate']);
    assert.deepEqual(trackedSources(hosted({ offers: [{ symbol: 'TAZ', total: '30', min: '1', max: '5', price: '1.08' }] }).offers), []);
    // A min of 1000 SOUL lists down to 0.001 (1 USDC for the smallest trade); one of 350 SOUL down to 0.002858 (rounded up).
    assert.equal(lowestListed('devnet', cfg.offers[2]!), 1000n);
    assert.equal(lowestListed('devnet', { ...cfg.offers[2]!, min: '350' }), 2858n);
    assert.equal(lowestListed('mainnet', cfg.offers[2]!), 1000n);
    // 1e-12 USD units to 8 decimals, rounded half up.
    assert.equal(usdText(2_860_000_000n), '0.00286');
    assert.equal(usdText(2_886_824_999n), '0.00288682');
    assert.equal(usdText(2_886_825_000n), '0.00288683');
    assert.equal(usdText(0n), '0');
  });

  test('matchOffers: entries with a price keep their own offers first; each tracked entry then takes one on its terms at any price, the nearest its price now (else the lowest id; with sizing, the largest total first)', () => {
    const cfg = hosted({ offers: [SELL, { ...SELL, track: undefined, price: '0.0029' }] });
    const [tracked, fixed] = cfg.offers as [BotOffer, BotOffer];
    const kept = (id: number, price: string, total = '200000', max = '50000', o: Partial<LocalOffer> = {}): LocalOffer => ({
      id, network: 'devnet', side: 'sell', symbol: 'SOUL', makerPha: 'P', makerBase: '0xb', tazTotal: tokenToRaw('SOUL', total).toString(), tazMin: tokenToRaw('SOUL', '1000').toString(),
      tazMax: tokenToRaw('SOUL', max).toString(), price: usdcToRaw(price).toString(), makerToken: 'ab'.repeat(32), tokenSource: 'client', priceHistory: [], follow: null,
      acceptOnTheirOwn: true, mode: 'standard', createdAt: 0, closedAt: null, ...o
    });
    const open = [kept(1, '0.0029'), kept(2, '0.00297'), kept(3, '0.0031')];
    // The fixed entry keeps offer #1 at its own price, though the tracked entry comes first in the config.
    const r = matchOffers(open, cfg.offers, { acceptOnTheirOwn: true, target: [2975n, null] });
    assert.deepEqual(r.mine.map((k) => k?.id ?? null), [2, 1]);
    assert.deepEqual(r.others.map((k) => k.id), [3]);
    assert.deepEqual(matchOffers(open, [tracked], { acceptOnTheirOwn: true, target: [3100n] }).mine.map((k) => k?.id), [3], 'the nearest its price now');
    assert.deepEqual(matchOffers([open[2]!, open[1]!], [tracked], { acceptOnTheirOwn: true }).mine.map((k) => k?.id), [2], 'no price now: the lowest id');
    assert.deepEqual(matchOffers(open, [fixed], { acceptOnTheirOwn: true }).mine.map((k) => k?.id), [1], 'an entry with a price: only its price');
    // Never a following offer, another accept setting, other amounts or a bid.
    const unlike = [kept(4, '0.003', '200000', '50000', { follow: { offsetBps: 0, limitPrice: '2500', dailyMax: tokenToRaw('SOUL', '200000').toString() } }), kept(5, '0.003', '200000', '50000', { acceptOnTheirOwn: false }), kept(6, '0.003', '100000'), kept(7, '0.003', '200000', '50000', { side: 'buy' })];
    assert.deepEqual(matchOffers(unlike, [tracked], { acceptOnTheirOwn: true }).mine, [null]);
    // With sizing: an offer listed at less than the entry's total is still its own, and the largest wins over the nearest.
    const sized = matchOffers([kept(8, '0.00297', '100000'), kept(9, '0.0031', '150000')], [tracked], { acceptOnTheirOwn: true, sized: true, target: [2975n] });
    assert.deepEqual(sized.mine.map((k) => k?.id), [9]);
  });
});

// ── 2. Listing and repricing ─────────────────────────────────────────────────

describe('track: listing and repricing', () => {
  test('a tracked sell and bid are listed at their prices now (rounded for the bot) once run() has started, without "track"; the host gets each step\'s status', async () => {
    const r = start(hosted({ offers: [SELL], bids: [BID] }), { at: { kucoin: '0.00286' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 2, 'both listed');
    // run() first: the first price step and sync follow at once, and the accept guard covers the moment between.
    assert.deepEqual(r.kit.calls.map((c) => c.fn).slice(0, 3), ['run', 'postOffer', 'postOffer']);
    // 0.00286 x 1.04 = 0.0029744, rounded up; x 0.97 = 0.0027742, rounded down.
    assert.deepEqual(r.kit.args('postOffer'), [
      { side: 'sell', symbol: 'SOUL', total: '200000', min: '1000', max: '50000', price: '0.002975', acceptOnTheirOwn: true },
      { side: 'buy', symbol: 'SOUL', total: '200000', min: '1000', max: '50000', price: '0.002774', acceptOnTheirOwn: true }
    ]);
    assert.ok(r.out.lines.includes(`Listed offer #1: ${SELL_WORDS}, at 0.002975 mUSDC now.`), r.out.lines.join('\n'));
    assert.ok(r.out.lines.includes(`Listed offer #2: ${BID_WORDS}, at 0.002774 mUSDC now.`), r.out.lines.join('\n'));
    assert.deepEqual(r.feed.calls.map((c) => c.url), [URL_OF.kucoin], 'one read of the one source both entries track');
    assert.deepEqual(r.feed.calls[0]!.headers, { accept: 'application/json', 'user-agent': 'saturn-p2p-bot-kit' });
    assert.equal(r.feed.calls[0]!.redirect, 'error');
    assert.equal(r.kit.count('board.offers'), 0, 'nothing kept yet: the board is not asked for its prices');
    // The status the first step left: the prices now, nothing listed yet (the sync lists right after it).
    assert.deepEqual(r.tracked[0]!.entries, [
      { offer: SELL_WORDS, price: '0.002975', listed: null, why: null },
      { offer: BID_WORDS, price: '0.002774', listed: null, why: null }
    ]);
    assert.ok(r.tracked[0]!.at >= T0 && r.tracked[0]!.at <= T0 + 5_000, 'saved as the first step ends');
    // A minute later: the board's prices are asked with the bounded options, and both offers are listed as they were.
    await until(r.vt, () => r.tracked.length >= 2, 'the next price step');
    const [ask] = r.kit.args('board.offers') as Array<{ q: unknown; o: Record<string, unknown> }>;
    assert.deepEqual(ask!.q, { symbol: 'SOUL' });
    assert.deepEqual({ ...ask!.o, signal: ask!.o.signal instanceof AbortSignal }, { retries: 1, maxRetryAfter: 10, timeoutMs: 8_000, signal: true });
    assert.deepEqual(r.tracked[1]!.entries.map((e) => e.listed), [{ id: 1, price: '0.002975' }, { id: 2, price: '0.002774' }]);
    assert.equal(r.kit.count('repriceOffer') + r.kit.count('cancelOffer'), 0);
    await stop(r);
    assert.deepEqual(r.feed.unknown, []);
  });

  test('repriced in place once the price has moved 0.5% from the listed one, not after 0.4%: the same offer, its price history longer, nothing cancelled or listed again', async () => {
    const r = start(hosted({ offers: [SELL], bids: [BID] }), { at: { kucoin: '0.00286' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 2, 'both listed');
    // +0.4%: the sell would be 0.002987 (0.40% from 0.002975), the bid 0.002785 (0.40% from 0.002774).
    r.feed.set({ kucoin: '0.0028714' });
    await until(r.vt, () => r.feed.count('kucoin') >= 2, 'the next read');
    await r.vt.advance(1_000);
    assert.equal(r.kit.count('repriceOffer'), 0, 'under 0.5%: left as listed');
    // +0.6%: the sell 0.002993, the bid 0.00279.
    r.feed.set({ kucoin: '0.0028772' });
    await until(r.vt, () => r.kit.count('repriceOffer') >= 2, 'both repriced');
    assert.deepEqual(r.kit.args('repriceOffer'), [{ id: 1, price: '0.002993' }, { id: 2, price: '0.00279' }]);
    assert.ok(r.out.lines.includes('Offer #1 repriced from 0.002975 to 0.002993 mUSDC (SOUL at 0.0028772 USD on kucoin, +4%).'), r.out.lines.join('\n'));
    assert.ok(r.out.lines.includes('Offer #2 repriced from 0.002774 to 0.00279 mUSDC (SOUL at 0.0028772 USD on kucoin, -3%).'), r.out.lines.join('\n'));
    assert.deepEqual(r.kit.offers.map((o) => o.priceHistory.map((h) => h.price)), [['2975', '2993'], ['2774', '2790']]);
    await r.vt.advance(180_000);
    assert.equal(r.kit.count('repriceOffer'), 2, 'not again while the price stays');
    assert.equal(r.kit.count('postOffer'), 2);
    assert.equal(r.kit.count('cancelOffer'), 0);
    assert.equal(MOVE_BPS, 50);
    await stop(r);
  });

  test('a reprice the board did not take: the record is ahead, the board still lists the old price; the next step reprices from the board\'s price', async () => {
    const r = start(hosted({ offers: [SELL] }), { at: { kucoin: '0.00286' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 1, 'listed');
    r.kit.failing.add('repriceOffer');
    r.feed.set({ kucoin: '0.0028772' });
    await says(r, 'Offer #1 could not be repriced yet (UNAVAILABLE); the bot tries again at its next price step.');
    assert.equal(r.kit.offers[0]!.price, '2993', 'the record took the new price before the board was asked');
    assert.equal(r.kit.boardPrice.get(1), '2975');
    r.kit.failing.delete('repriceOffer');
    await says(r, 'Offer #1 repriced from 0.002975 to 0.002993 mUSDC (SOUL at 0.0028772 USD on kucoin, +4%).');
    assert.deepEqual(r.kit.args('repriceOffer'), [{ id: 1, price: '0.002993' }, { id: 1, price: '0.002993' }]);
    assert.equal(r.kit.boardPrice.has(1), false);
    assert.equal(r.kit.count('cancelOffer'), 0);
    await stop(r);
  });
});

// ── 3. Pulled, and listed again ──────────────────────────────────────────────

describe('track: pulled while there is no price, and listed again', () => {
  test('a stale price (KuCoin stops answering): the offer is cancelled once its last reading is too old, nothing is listed meanwhile, and it is listed again once KuCoin answers', async () => {
    const r = start(hosted({ offers: [SELL] }), { at: { kucoin: '0.00286' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 1, 'listed');
    r.feed.set({ kucoin: 'none' });
    await says(r, 'No SOUL price from kucoin now: it does not answer, or not in time (network).');
    assert.equal(r.kit.count('cancelOffer'), 0, 'its reading of a minute ago still counts');
    const pulled = 'Offer #1 cancelled: no fresh SOUL price from kucoin (no answer); the bot lists it again once it has a price.';
    await says(r, pulled);
    assert.ok(r.vt.now() - T0 >= 120_000, 'only once the reading is more than 120 s old');
    // The reason is said once: the sync does not say it again while it stays so.
    for (let i = 0; i < 3; i++) await r.vt.advance(60_000);
    assert.equal(r.out.lines.filter((l) => l.startsWith('Not listing ')).length, 0, r.out.lines.join('\n'));
    assert.equal(r.kit.count('postOffer'), 1, 'nothing listed without a price');
    assert.deepEqual(r.tracked.at(-1)!.entries, [{ offer: SELL_WORDS, price: null, listed: null, why: 'no fresh SOUL price from kucoin (no answer)' }]);
    // KuCoin answers again (after its back-off): read, priced and listed in the same step.
    r.feed.set({ kucoin: '0.00286' });
    await until(r.vt, () => r.kit.count('postOffer') >= 2, 'listed again');
    assert.ok(r.out.lines.includes('The SOUL price from kucoin is read again.'), r.out.lines.join('\n'));
    assert.ok(r.out.lines.includes(`Listed offer #2: ${SELL_WORDS}, at 0.002975 mUSDC now.`), r.out.lines.join('\n'));
    assert.equal(r.out.lines.filter((l) => l === pulled).length, 1);
    await stop(r);
  });

  test('sources more than 5% apart: cancelled, and listed again once they agree', async () => {
    const r = start(hosted({ offers: [{ ...SELL, track: { ...SELL.track, source: ['kucoin', 'gate'] } }] }), { at: { kucoin: '0.00286', gate: '0.00286' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 1, 'listed');
    r.feed.set({ gate: '0.0032' });
    await says(r, 'Offer #1 cancelled: its sources disagree: kucoin and gate are more than 5% apart; the bot lists it again once it has a price.');
    r.feed.set({ gate: '0.00287' });
    await until(r.vt, () => r.kit.count('postOffer') >= 2, 'listed again');
    // Their mean: 0.002865 x 1.04 = 0.0029796, rounded up.
    assert.ok(r.out.lines.includes('Listed offer #2: sell 200000 SOUL (1000 to 50000 per trade) tracking the average of SOUL on kucoin and gate +4%, never below 0.0025 mUSDC, at 0.00298 mUSDC now.'), r.out.lines.join('\n'));
    await stop(r);
  });

  test('a swing of more than 10% within an hour: cancelled, and listed again at the new price once the hour has passed', async () => {
    const r = start(hosted({ offers: [SELL] }), { at: { kucoin: '0.00286' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 1, 'listed');
    r.feed.set({ kucoin: '0.0032' });
    await says(r, 'Offer #1 cancelled: SOUL moved more than 10% within the last hour on kucoin; the bot lists it again once it has a price.');
    assert.equal(r.kit.count('repriceOffer'), 0, 'never repriced into the swing');
    await r.vt.advance(55 * 60_000);
    assert.equal(r.kit.count('postOffer'), 1, 'still within the hour');
    await until(r.vt, () => r.kit.count('postOffer') >= 2, 'listed again', { stepMs: 60_000 });
    assert.ok(r.vt.now() - T0 > 3_600_000);
    // 0.0032 x 1.04 = 0.003328.
    assert.ok(r.out.lines.includes(`Listed offer #2: ${SELL_WORDS}, at 0.003328 mUSDC now.`), r.out.lines.join('\n'));
    await stop(r);
  });

  test('a reprice the kit refuses (check 7 at the new price: a bid\'s smallest trade under 1 USDC) pulls the offer, with the min that would list it; it is not listed again while the kit would refuse it', async () => {
    const r = start(hosted({ bids: [{ ...BID, min: '350' }] }), { at: { kucoin: '0.003' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 1, 'listed');
    assert.equal((r.kit.args('postOffer')[0] as OfferInput).price, '0.00291');
    // 0.00286 x 0.97 = 0.002774: 350 SOUL are 0.9709 USDC there.
    r.feed.set({ kucoin: '0.00286' });
    await says(r, 'Offer #1 cancelled: at 0.002774 mUSDC its smallest trade (350 SOUL) is under 1 mUSDC; a min of 361 SOUL lists it; the bot lists it again once the kit takes it at its price.');
    assert.deepEqual(r.kit.args('repriceOffer'), [{ id: 1, price: '0.002774' }]);
    assert.deepEqual(r.kit.offers[0]!.priceHistory.map((h) => h.price), ['2910'], 'refused before anything was written');
    await says(r, 'Not listing buy 200000 SOUL (350 to 50000 per trade) tracking SOUL on kucoin -3%, never above 0.0032 mUSDC now: at its price now the kit would refuse it (At this price the smallest trade is under 1 USDC. Raise the minimum or the price.).');
    await r.vt.advance(180_000);
    assert.equal(r.kit.count('postOffer'), 1);
    // The price rises again (0.00298 x 0.97 = 0.0028906, down; 350 SOUL are 1.0115 USDC there): listed at once.
    r.feed.set({ kucoin: '0.00298' });
    await until(r.vt, () => r.kit.count('postOffer') >= 2, 'listed again');
    assert.equal((r.kit.args('postOffer')[1] as OfferInput).price, '0.00289');
    await stop(r);
  });

  test('a cancel that fails: the offer stays matched and UNCONFIRMED, its takes are held, its entry is not listed twice, and the cancel is tried again at each step', async () => {
    const r = start(hosted({ offers: [SELL] }), { at: { kucoin: '0.00286' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 1, 'listed');
    r.kit.failing.add('cancelOffer');
    r.feed.set({ kucoin: 'none' });
    await says(r, 'Offer #1 could not be cancelled yet (the fake board refused the cancel): its takes are not accepted until it is.');
    const offer = r.kit.offers[0]!;
    assert.equal(await accept(r, takeOf(5, offer, '0.002975'), offer), false);
    assert.ok(r.out.lines.includes('Take #5 on offer #1 waits: the offer could not be cancelled yet, and its takes are not accepted until it is.'), r.out.lines.join('\n'));
    const tries = r.kit.count('cancelOffer');
    // KuCoin answers again: the offer still waits for its cancel; nothing is listed beside it, and the sync does not cancel it with another reason.
    r.feed.set({ kucoin: '0.00286' });
    await r.vt.advance(300_000);
    assert.ok(r.kit.count('cancelOffer') >= tries + 4, `tried at each step (${r.kit.count('cancelOffer')})`);
    assert.equal(r.kit.count('postOffer'), 1, 'not listed twice');
    assert.ok(!r.out.lines.some((l) => l.includes('the config no longer lists it')), r.out.lines.join('\n'));
    assert.equal(r.out.lines.filter((l) => l.startsWith('Offer #1 could not be cancelled yet')).length, 1, 'said once');
    assert.equal(await accept(r, takeOf(6, offer, '0.002975'), offer), false, 'still held');
    r.kit.failing.delete('cancelOffer');
    // Its entry has a price again: the bot names the reason the cancel was asked for, and what comes now.
    await says(r, 'Offer #1 cancelled: its cancel was asked for when no fresh SOUL price from kucoin (no answer); the bot lists its entry again at its price now.');
    await until(r.vt, () => r.kit.count('postOffer') >= 2, 'listed afresh');
    assert.equal(r.kit.open().length, 1);
    await stop(r);
  });
});

// ── 4. The accept guard ──────────────────────────────────────────────────────

describe('track: the accept guard', () => {
  test('a take waits for a read of the exchange made after it came (the loop reads it at once); then it is accepted within 0.5% of the price now and the limit, and held past either', async () => {
    const r = start(hosted({ offers: [SELL], bids: [BID] }), { at: { kucoin: '0.00286' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 2, 'both listed');
    await r.vt.advance(30_000);
    const [ask, bid] = r.kit.offers as [LocalOffer, LocalOffer];
    const takes = {
      at: takeOf(1, ask, '0.002975'), edge: takeOf(2, ask, '0.002961'), slip: takeOf(3, ask, '0.00296'), limit: takeOf(4, ask, '0.0024'),
      bidAt: takeOf(5, bid, '0.002787'), bidSlip: takeOf(6, bid, '0.00279')
    };
    const offerOf = (t: Trade) => (t.offerId === ask.id ? ask : bid);
    const reads = r.feed.count('kucoin');
    // All six come in together: none is accepted on KuCoin's reading of half a minute ago.
    assert.deepEqual(await Promise.all(Object.values(takes).map((t) => accept(r, t, offerOf(t)))), [false, false, false, false, false, false]);
    assert.ok(r.out.lines.includes('Take #1 on offer #1 waits: a price from kucoin read after it came (the bot reads it now).'), r.out.lines.join('\n'));
    // The loop wakes and reads KuCoin now, well before its pace of a minute would.
    await until(r.vt, () => r.feed.count('kucoin') > reads, 'the read for the takes', { stepMs: 1 });
    assert.equal(r.feed.count('kucoin'), reads + 1, 'one read for all of them');
    assert.ok(r.vt.now() < T0 + 60_000);
    assert.equal(await accept(r, takes.at, ask), true);
    assert.equal(await accept(r, takes.edge, ask), true, '0.47% under: within the slip');
    assert.equal(await accept(r, takes.slip, ask), false, '0.504% under');
    assert.ok(r.out.lines.includes('Take #3 on offer #1 waits: its price 0.00296 mUSDC is more than 0.5% under the offer\'s price now.'), r.out.lines.join('\n'));
    assert.equal(await accept(r, takes.limit, ask), false);
    assert.ok(r.out.lines.includes('Take #4 on offer #1 waits: its price 0.0024 mUSDC is under the entry\'s limitPrice 0.0025 mUSDC.'), r.out.lines.join('\n'));
    assert.equal(await accept(r, takes.bidAt, bid), true, '0.47% over the bid: within the slip');
    assert.equal(await accept(r, takes.bidSlip, bid), false);
    assert.ok(r.out.lines.includes('Take #6 on offer #2 waits: its price 0.00279 mUSDC is more than 0.5% over the offer\'s price now.'), r.out.lines.join('\n'));
    assert.equal(TAKE_SLIP_BPS, 50);
    // The checks still decide first; an offer no entry of the config lists (other amounts) is held, as the bot cancels it; a stop says no.
    assert.equal(await accept(r, takes.at, ask, false), false);
    const other = { ...ask, id: 99, tazTotal: tokenToRaw('SOUL', '100000').toString() };
    assert.equal(await accept(r, takeOf(7, other, '9'), other), false);
    assert.ok(r.out.lines.includes('Take #7 on offer #99 waits: no entry of the config lists this offer as it is listed now: the bot cancels it.'), r.out.lines.join('\n'));
    r.signals.emit('SIGTERM');
    assert.equal(await accept(r, takes.at, ask), false, 'stopping');
    assert.equal(await drive(r.vt, r.p), 0);
  });

  test('before the first price step of a restart (run() starts first), a take on a kept offer of a tracked entry is held; the step reprices the offer, and a take at its price now is then accepted', async () => {
    const vt = new VTime();
    const kit = new TrackKit(vt.now);
    const kept = await kit.postOffer({ side: 'sell', symbol: 'SOUL', total: '200000', min: '1000', max: '50000', price: '0.0029', acceptOnTheirOwn: true });
    kit.calls = [];
    const feed = new Feed(vt.now).set({ kucoin: '0.00286' });
    // The read of the first step is held back until the takes have been asked about.
    let release!: () => void;
    feed.hold = new Promise<void>((done) => { release = done; });
    const r = start(hosted({ offers: [SELL] }), { vt, kit, feed });
    // run() starts once the bot has looked for offers no entry lists (a read of its store; this one is the entry's).
    await settle();
    assert.equal(kit.count('run'), 1, 'run() has started');
    assert.equal(kit.count('cancelOffer'), 0);
    const old = takeOf(1, kept, '0.0029'), fits = takeOf(2, kept, '0.002975');
    assert.deepEqual(await Promise.all([accept(r, old, kept), accept(r, fits, kept)]), [false, false]);
    assert.ok(r.out.lines.includes('Take #1 on offer #1 waits: no fresh SOUL price from kucoin (not read yet).'), r.out.lines.join('\n'));
    feed.hold = null;
    release();
    await says(r, 'Offer #1 repriced from 0.0029 to 0.002975 mUSDC (SOUL at 0.00286 USD on kucoin, +4%).');
    assert.equal(await accept(r, fits, kept), true);
    assert.equal(await accept(r, old, kept), false, 'the old price, 2.5% under the price now');
    assert.equal(kit.count('postOffer') + kit.count('cancelOffer'), 0);
    await stop(r);
  });

  test('a clock that steps back (the machine\'s clock was fast, and is set right) as KuCoin rises 3%: a take at the old price, asked every 5 s for two minutes, is never accepted; a reading timed after now never counts as read after it, even once the clock has passed it; the read after that judges the take (held for slip here); a forward step changes nothing', async () => {
    const READ_AFTER = 'Take #7 on offer #1 waits: a price from kucoin read after it came (the bot reads it now).';
    const SLIP = 'Take #7 on offer #1 waits: its price 0.002975 mUSDC is more than 0.5% under the offer\'s price now.';
    const REPRICED = 'Offer #1 repriced from 0.002975 to 0.003064 mUSDC (SOUL at 0.0029458 USD on kucoin, +4%).';
    /**
     * The machine's clock `fastMs` ahead of the naps' time (behind it when negative), set right 30 s in; KuCoin rises 3%
     * just then (0.0029458 x 1.04 = 0.003064). A take at the offer's old price comes 5 s later and is asked every 5 s
     * for two minutes, as the kit asks until the board cancels it: at each ask, the answer, and KuCoin's kept reading
     * with the clock, each from the read made before the step.
     */
    const stepped = async (fastMs: number) => {
      const vt = new VTime();
      let offset = fastMs;
      const clock = () => vt.ms + offset;
      const r = start(hosted({ offers: [SELL] }), { vt, now: clock, at: { kucoin: '0.00286' } });
      await walk(vt, 30_000);
      assert.equal(r.kit.offers.length, 1);
      const offer = r.kit.offers[0]!;
      assert.equal(offer.price, '2975');
      const oldRead = r.reader.state('kucoin')!.readAt!;
      offset = 0;
      r.feed.set({ kucoin: '0.0029458' });
      await walk(vt, 5_000);
      const t = takeOf(7, offer, '0.002975');
      const asks: Array<{ yes: boolean; usd: string; readS: number; clockS: number }> = [];
      for (let s = 0; s < 120_000; s += 5_000) {
        const yes = await accept(r, t, recordOf(r, offer.id));
        const k = r.reader.state('kucoin')!;
        asks.push({ yes, usd: k.usd!, readS: (k.readAt! - oldRead) / 1000, clockS: (clock() - oldRead) / 1000 });
        await walk(vt, 5_000);
      }
      const lines = r.out.lines.filter((l) => l.includes('#7') || l.includes('repriced'));
      const seen = { asks, lines, reads: r.feed.count('kucoin'), record: r.kit.offers[0]!.price };
      await stop(r);
      return seen;
    };
    // The clock right all along: held for a read of KuCoin after the take, which reprices the offer; then held for slip.
    const control = await stepped(0);
    assert.ok(control.asks.every((a) => !a.yes));
    assert.deepEqual(control.lines, [READ_AFTER, REPRICED, SLIP]);
    // 240 s back: KuCoin's reading, made before the step, is timed ahead of the clock for all two minutes. It never
    // counts as read after the take, and its source is not read again before its time (its pace is unchanged): held.
    const back240 = await stepped(240_000);
    assert.ok(back240.asks.every((a) => !a.yes && a.usd === '2860000000' && a.clockS < 0), JSON.stringify(back240.asks));
    assert.deepEqual([back240.lines, back240.reads, back240.record], [[READ_AFTER], 1, '2975']);
    // 60 s back: the clock passes the old read time 30 s after the step. Read again only 10 s after that (the forced
    // read's gap), the old reading is still not read after the take: held, at the asks between as at those before.
    const back60 = await stepped(60_000);
    assert.ok(back60.asks.every((a) => !a.yes), JSON.stringify(back60.asks));
    const between = back60.asks.filter((a) => a.usd === '2860000000' && a.clockS >= 0);
    assert.ok(between.length >= 1, JSON.stringify(back60.asks));
    // Then the read after it, made once the clock passed the old one: the take is judged on that price, held for slip.
    const after = back60.asks.filter((a) => a.usd === '2945800000');
    assert.ok(after.length >= 1 && after.every((a) => a.readS > 0), JSON.stringify(back60.asks));
    assert.deepEqual([back60.lines, back60.reads, back60.record], [[READ_AFTER, REPRICED, SLIP], 2, '3064']);
    // A forward step (the clock was 240 s slow): the old reading is too old at once, KuCoin is read again before the
    // take comes, and the take waits for a read after it, then for slip, as with the clock right.
    const forward = await stepped(-240_000);
    assert.ok(forward.asks.every((a) => !a.yes));
    assert.deepEqual([forward.lines, forward.record], [[REPRICED, READ_AFTER, SLIP], '3064']);
  });
});

// ── 5. Restarts, long histories, sizing ──────────────────────────────────────

describe('track: restarts, long price histories and sizeFromBalances', () => {
  test('a restart matches its repriced offer again whatever its price (the nearest one when there are two): never cancelled for its price, never listed twice', async () => {
    const vt = new VTime();
    const kit = new TrackKit(vt.now);
    const at = { side: 'sell' as const, symbol: 'SOUL', total: '200000', min: '1000', max: '50000', acceptOnTheirOwn: true };
    await kit.postOffer({ ...at, price: '0.0029' });
    await kit.postOffer({ ...at, price: '0.00296' });
    await kit.repriceOffer(2, { price: '0.00297' });
    kit.calls = [];
    const r = start(hosted({ offers: [SELL] }), { vt, kit, feed: new Feed(vt.now).set({ kucoin: '0.00286' }) });
    await until(vt, () => kit.count('cancelOffer') >= 1, 'the sync');
    // #2 at 0.00297 is the nearest to 0.002975 and within 0.5% of it: kept as it is. #1 is no entry's.
    assert.deepEqual(kit.args('cancelOffer'), [1]);
    assert.ok(r.out.lines.includes('Offer #1 cancelled: the config no longer lists it.'), r.out.lines.join('\n'));
    assert.equal(kit.count('repriceOffer'), 0);
    assert.equal(kit.count('postOffer'), 0);
    await vt.advance(120_000);
    assert.deepEqual(kit.open().map((o) => o.id), [2]);
    await stop(r);
    // The next session: the same offer, not listed again.
    const r2 = start(hosted({ offers: [SELL] }), { vt, kit, reader: r.reader });
    await until(vt, () => kit.count('run') >= 2, 'run() again');
    await vt.advance(120_000);
    assert.equal(kit.count('postOffer') + kit.count('cancelOffer'), 1);
    await stop(r2);
  });

  test(`a price history of ${RELIST_AFTER} prices: listed afresh once no take waits on the offer (until then repriced as before)`, async () => {
    const vt = new VTime();
    const kit = new TrackKit(vt.now);
    const rec = await kit.postOffer({ side: 'sell', symbol: 'SOUL', total: '200000', min: '1000', max: '50000', price: '0.0029', acceptOnTheirOwn: true });
    kit.offers[0]!.priceHistory = Array.from({ length: RELIST_AFTER }, (_, i) => ({ price: String(2900 + (i % 2)), at: T0 - 1_000_000 + i }));
    kit.calls = [];
    kit.takes.set(rec.id, [{ id: 7, status: 'requested' }]);
    const r = start(hosted({ offers: [SELL] }), { vt, kit, feed: new Feed(vt.now).set({ kucoin: '0.00286' }) });
    await until(vt, () => kit.count('repriceOffer') >= 1, 'the reprice');
    assert.equal(kit.count('cancelOffer'), 0, 'a take waits: a cancel would cancel it');
    assert.equal(kit.count('heartbeat'), 1);
    kit.takes.delete(rec.id);
    await says(r, `Offer #1 cancelled: its price history holds ${RELIST_AFTER + 1} prices, and a new listing starts it again; the bot lists it again at its price now.`);
    await until(vt, () => kit.count('postOffer') >= 1, 'listed afresh');
    assert.deepEqual(kit.open().map((o) => [o.id, o.priceHistory.length]), [[2, 1]]);
    await stop(r);
  });

  test('sizeFromBalances: a tracked bid draws its USDC at its limitPrice (sizes that stay as the price moves), is listed at its price now, repriced in place, and listed again in the same step its price comes back', async () => {
    const vt = new VTime();
    const kit = new TrackKit(vt.now);
    kit.usdc = usdcToRaw('100');
    const saved: number[] = [];
    const feed = new Feed(vt.now).set({ kucoin: '0.00286' });
    const reader = new PriceReader({ fetch: feed.fetch, now: vt.now });
    const out = sink();
    const end = new AbortController();
    const p = trade(kit as unknown as BotKit, hosted({ bids: [BID], sizeFromBalances: true }), {
      say: out.out, usdc: 'mUSDC', now: vt.now, sleep: vt.sleep, signals: new EventEmitter(), prices: reader,
      session: { until: end.signal, sized: { load: () => saved.at(-1) ?? null, save: (at) => { saved.push(at); } } }
    });
    await until(vt, () => kit.count('postOffer') >= 1, 'listed');
    // 100 USDC at the limit 0.0032: 31250 SOUL.
    assert.deepEqual(kit.args('postOffer'), [{ side: 'buy', symbol: 'SOUL', total: '31250', min: '1000', max: '31250', price: '0.002774', acceptOnTheirOwn: true }]);
    assert.ok(out.lines.includes('Listed offer #1: buy 31250 SOUL (1000 to 31250 per trade) tracking SOUL on kucoin -3%, never above 0.0032 mUSDC (what its mUSDC covers; the config allows up to 200000 SOUL), at 0.002774 mUSDC now.'), out.lines.join('\n'));
    assert.ok(out.lines.includes('Sized the offers from the balances: 1 listed. The next look is in 3600 s.'), out.lines.join('\n'));
    feed.set({ kucoin: '0.0028772' });
    await until(vt, () => kit.count('repriceOffer') >= 1, 'repriced');
    assert.deepEqual(kit.args('repriceOffer'), [{ id: 1, price: '0.00279' }]);
    await walk(vt, 130_000);
    assert.equal(kit.count('cancelOffer'), 0, 'repriced in place, not listed again');
    assert.equal(kit.count('heartbeat'), 0, 'its size stays as its price rises: no look at it for that');
    // No price: pulled; no look is held back for it; listed again in the step its price comes back.
    feed.set({ kucoin: 'none' });
    await until(vt, () => kit.count('cancelOffer') >= 1, 'pulled');
    feed.set({ kucoin: '0.00286' });
    await until(vt, () => out.lines.includes('The SOUL price from kucoin is read again.'), 'read again');
    const back = vt.now();
    await until(vt, () => kit.count('postOffer') >= 2, 'listed again');
    assert.ok(vt.now() - back < 5_000, 'in the same step');
    assert.deepEqual(kit.args('postOffer')[1], { side: 'buy', symbol: 'SOUL', total: '31250', min: '1000', max: '31250', price: '0.002774', acceptOnTheirOwn: true });
    end.abort();
    assert.equal(await drive(vt, p), SESSION_PAUSED);
  });
});

// ── 6. runBot: the dry run, the key files, no fetch ──────────────────────────

describe('track: runBot, the dry run and the price keys', () => {
  /** A config file of a bot that tracks SOUL, with the CoinGecko key in a key file of `mode`. */
  async function botFiles(o: { mode?: number; sellSource?: unknown; key?: string } = {}) {
    const dir = await tempDir();
    await mkdir(join(dir, 'keys'));
    const keyFile = join(dir, 'keys', 'coingecko-key.txt');
    await writeFile(keyFile, `${o.key ?? 'CG-dRyRuNkEy4321zyx'}\n`);
    await chmod(keyFile, o.mode ?? 0o600);
    const config = join(dir, 'track.json');
    await writeFile(config, JSON.stringify({
      network: 'devnet', keys: { pha: './keys/p.json', base: './keys/b.json' }, dataDir: './data', priceKeyFiles: { coingecko: './keys/coingecko-key.txt' },
      offers: [{ ...SELL, track: { ...SELL.track, source: o.sellSource ?? ['kucoin', 'gate', 'coingecko'] } }], bids: [BID]
    }));
    return { dir, config, keyFile };
  }

  test('--dry-run: one read of each source (GETs only, the key in its header alone), each source\'s price, each entry\'s price now and its limit, and what a start would list or reprice; nothing sent', async () => {
    const vt = new VTime();
    const kit = new TrackKit(vt.now);
    await kit.postOffer({ side: 'buy', symbol: 'SOUL', total: '200000', min: '1000', max: '50000', price: '0.0027', acceptOnTheirOwn: true });
    kit.calls = [];
    const feed = new Feed(vt.now).set({ kucoin: '0.00286', gate: '0.00288', coingecko: '0.00287' });
    const f = await botFiles();
    const out = sink();
    const code = await runBot({ role: 'seller', argv: ['--config', f.config, '--dry-run'], cwd: f.dir, env: {}, out: out.out, signals: new EventEmitter(), now: vt.now, sleep: vt.sleep, makeKit: async () => kit as unknown as BotKit, priceFetch: feed.fetch });
    const lines = out.lines.map((l) => l.replace(/^\S+ \[seller\] /, ''));
    const text = lines.join('\n');
    assert.equal(code, 0, text);
    const at = new Date(T0).toISOString().replace(/\.\d{3}Z$/, 'Z');
    for (const l of [
      `SOUL price from coingecko (with its key): 0.00287 USD as of ${at}.`,
      `SOUL price from kucoin: 0.00286 USD as of ${at}.`,
      `SOUL price from gate: 0.00288 USD as of ${at}.`,
      // The mean of three within 5% of each other: 0.00287 x 1.04 = 0.0029848, up.
      'Tracked: sell 200000 SOUL (1000 to 50000 per trade) tracking the average of SOUL on kucoin, gate and coingecko +4%, never below 0.0025 mUSDC: SOUL at 0.00287 USD on kucoin, gate and coingecko (0.7% apart), so 0.002985 mUSDC now; its limitPrice is 12.9% under SOUL\'s price.',
      `Tracked: ${BID_WORDS}: SOUL at 0.00286 USD on kucoin, so 0.002774 mUSDC now; its limitPrice is 11.9% over SOUL's price; as a bid it lists down to 0.001 mUSDC, where its smallest trade is worth 1 mUSDC.`,
      'Would list: sell 200000 SOUL (1000 to 50000 per trade) tracking the average of SOUL on kucoin, gate and coingecko +4%, never below 0.0025 mUSDC, at 0.002985 mUSDC.',
      'Would reprice offer #1 from 0.0027 to 0.002774 mUSDC.',
      'Dry run done: nothing was sent (board writes refused: 0, chain sends refused: 0).'
    ]) assert.ok(lines.includes(l), `${l}\n---\n${text}`);
    assert.doesNotMatch(text, /No entry that tracks a price could be priced/);
    assert.deepEqual(feed.calls.map((c) => [sourceOf(c.url), c.method]), [['coingecko', 'GET'], ['kucoin', 'GET'], ['gate', 'GET']]);
    assert.equal(feed.calls[0]!.headers['x-cg-demo-api-key'], 'CG-dRyRuNkEy4321zyx', 'the key, in its header');
    assert.ok(!text.includes('dRyRuNkEy'), 'never in a line');
    assert.deepEqual(kit.calls.map((c) => c.fn).filter((fn) => !['close', 'board.offers'].includes(fn)), [], 'no reprice, no cancel, no listing, no heartbeat');
  });

  test('--dry-run with no source answering: each source\'s failure and what to do, and a closing line; without priceFetch nothing is read at all', async () => {
    const vt = new VTime();
    const kit = new TrackKit(vt.now);
    const feed = new Feed(vt.now).set({ kucoin: { status: 429 }, gate: 'none', coingecko: { status: 401 } });
    const f = await botFiles();
    const out = sink();
    assert.equal(await runBot({ role: 'seller', argv: ['--config', f.config, '--dry-run'], cwd: f.dir, env: {}, out: out.out, signals: new EventEmitter(), now: vt.now, sleep: vt.sleep, makeKit: async () => kit as unknown as BotKit, priceFetch: feed.fetch }), 0);
    const lines = out.lines.map((l) => l.replace(/^\S+ \[seller\] /, ''));
    for (const l of [
      'SOUL price from coingecko (with its key): none now, it refuses the bot\'s reads (the key, or reads from this address) (refused): check its key, or leave coingecko out of track.source.',
      'SOUL price from kucoin: none now, it allows no more reads for now, and the bot waits as long as it asks (rate_limited): if it stays so, leave kucoin out of track.source.',
      'SOUL price from gate: none now, it does not answer, or not in time (network): if it stays so, leave gate out of track.source.',
      `Tracked: ${BID_WORDS}: no price now: no fresh SOUL price from kucoin (rate limited).`,
      `Would not list ${BID_WORDS} now: no fresh SOUL price from kucoin (rate limited).`,
      'No entry that tracks a price could be priced now: a start would list none of them until their sources give a fresh SOUL price.'
    ]) assert.ok(lines.includes(l), `${l}\n---\n${lines.join('\n')}`);
    // A keyless CoinMarketCap that is rate limited: set a key, or leave it out.
    const g = await botFiles({ sellSource: ['kucoin', 'coinmarketcap'] });
    const feed2 = new Feed(vt.now).set({ kucoin: '0.00286', coinmarketcap: { status: 429 } });
    const out2 = sink();
    assert.equal(await runBot({ role: 'seller', argv: ['--config', g.config, '--dry-run'], cwd: g.dir, env: {}, out: out2.out, signals: new EventEmitter(), now: vt.now, sleep: vt.sleep, makeKit: async () => new TrackKit(vt.now) as unknown as BotKit, priceFetch: feed2.fetch }), 0);
    assert.ok(out2.lines.some((l) => l.endsWith('SOUL price from coinmarketcap (no key): none now, it allows no more reads for now, and the bot waits as long as it asks (rate_limited): set a key for it (keyless reads from an address that many share, such as a cloud\'s, run out soon), or leave coinmarketcap out of track.source.')), out2.lines.join('\n'));
    // No priceFetch (only mainOf passes one): nothing is read, and nothing can be listed.
    const out3 = sink();
    assert.equal(await runBot({ role: 'seller', argv: ['--config', f.config, '--dry-run'], cwd: f.dir, env: {}, out: out3.out, signals: new EventEmitter(), now: vt.now, sleep: vt.sleep, makeKit: async () => new TrackKit(vt.now) as unknown as BotKit }), 0);
    assert.ok(out3.lines.some((l) => l.endsWith('SOUL price from kucoin: none now, this bot was given no fetch to read prices with (no_fetch).')), out3.lines.join('\n'));
    assert.ok(out3.lines.some((l) => l.endsWith('No entry that tracks a price could be priced now: a start would list none of them until their sources give a fresh SOUL price.')));
  });

  test('runBot reads priceKeyFiles as the bot\'s own key files (0600, never printed): a key file others can read stops the start before the kit is built; a run reads through priceFetch alone', async () => {
    const vt = new VTime();
    const open = await botFiles({ mode: 0o644 });
    const out = sink();
    let built = 0;
    assert.equal(await runBot({ role: 'seller', argv: ['--config', open.config], cwd: open.dir, env: {}, out: out.out, signals: new EventEmitter(), now: vt.now, sleep: vt.sleep, makeKit: async () => { built++; return new TrackKit(vt.now) as unknown as BotKit; } }), 1);
    assert.equal(built, 0);
    assert.ok(out.lines.some((l) => l.includes(`The bot did not start: KEY_FILE_MODE: The coingecko key file ${open.keyFile} can be read or changed by other users (mode 644). Run: chmod 600 ${open.keyFile}`)), out.lines.join('\n'));
    const empty = await botFiles({ key: '  ' });
    const out2 = sink();
    assert.equal(await runBot({ role: 'seller', argv: ['--config', empty.config], cwd: empty.dir, env: {}, out: out2.out, signals: new EventEmitter(), now: vt.now, sleep: vt.sleep, makeKit: async () => new TrackKit(vt.now) as unknown as BotKit }), 1);
    assert.ok(out2.lines.some((l) => l.includes(`The bot did not start: KEY_FILE: The coingecko key file ${empty.keyFile} is empty.`)), out2.lines.join('\n'));
    // A live run: the key goes in its header only; a refused key is named by its source, never shown.
    const f = await botFiles({ key: 'CG-liveKey9876', sellSource: ['kucoin', 'coingecko'] });
    const kit = new TrackKit(vt.now);
    const feed = new Feed(vt.now).set({ kucoin: '0.00286', coingecko: { status: 401 } });
    const signals = new EventEmitter();
    const out3 = sink();
    const p = runBot({ role: 'seller', argv: ['--config', f.config], cwd: f.dir, env: {}, out: out3.out, signals, now: vt.now, sleep: vt.sleep, makeKit: async () => kit as unknown as BotKit, priceFetch: feed.fetch });
    await until(vt, () => kit.count('postOffer') >= 1, 'the bid listed');
    assert.ok(out3.lines.some((l) => l.endsWith('No SOUL price from coingecko now: it refuses the bot\'s reads (the key, or reads from this address) (refused).')), out3.lines.join('\n'));
    assert.ok(out3.lines.some((l) => l.endsWith(`Not listing sell 200000 SOUL (1000 to 50000 per trade) tracking the average of SOUL on kucoin and coingecko +4%, never below 0.0025 mUSDC now: fewer than two of its sources give a fresh SOUL price: coingecko (refused).`)), out3.lines.join('\n'));
    assert.equal(feed.calls.find((c) => sourceOf(c.url) === 'coingecko')!.headers['x-cg-demo-api-key'], 'CG-liveKey9876');
    signals.emit('SIGINT');
    assert.equal(await drive(vt, p), 0);
    assert.ok(!out3.lines.join('\n').includes('liveKey'), 'no key in any line');
  });
});

// ── 8. Offers no entry lists; the guard takes an offer by its terms ──────────

/** What the guard says of a take on an offer no entry lists. */
const NO_ENTRY = 'no entry of the config lists this offer as it is listed now: the bot cancels it';

describe('track: offers no entry lists, and the guard by the offer\'s terms', () => {
  test('an offer no entry lists (a tracked offer whose entry\'s max changed) is cancelled before run() starts; a take on it is held, before the first price step and after', async () => {
    const vt = new VTime();
    const kit = new TrackKit(vt.now);
    const old = await keptOffer(kit, { max: '40000', price: '0.0029' });
    const feed = new Feed(vt.now).set({ kucoin: '0.00286' });
    let release!: () => void;
    feed.hold = new Promise<void>((done) => { release = done; });
    const r = start(hosted({ offers: [SELL] }), { vt, kit, feed });
    await settleUntil(() => kit.count('run') === 1, 'run()');
    assert.deepEqual(kit.calls.map((c) => c.fn), ['cancelOffer', 'run'], 'cancelled first, as a sync before run() would');
    assert.deepEqual(kit.args('cancelOffer'), [old.id]);
    assert.ok(r.out.lines.includes('Offer #1 cancelled: the config no longer lists it.'), r.out.lines.join('\n'));
    // A take the board had on it, which run() adopts: held, though its price was a market price once.
    const take = takeOf(1, old, '0.0029');
    assert.equal(await accept(r, take, old), false);
    assert.ok(r.out.lines.includes(`Take #1 on offer #1 waits: ${NO_ENTRY}.`), r.out.lines.join('\n'));
    feed.hold = null;
    release();
    await until(vt, () => kit.count('postOffer') >= 1, 'the entry listed');
    assert.equal(await accept(r, take, { ...old, closedAt: vt.now() }), false, 'and after the first step, its record closed');
    assert.equal(await accept(r, takeOf(2, old, '0.002975'), old), false, 'even at the entry\'s price now');
    assert.equal(kit.count('cancelOffer'), 1);
    await stop(r);
  });

  test('an offer no entry lists whose cancel fails: the syncs try it again (said once), and every take on it is held across the steps', async () => {
    const vt = new VTime();
    const kit = new TrackKit(vt.now);
    const old = await keptOffer(kit, { max: '40000', price: '0.0029' });
    kit.failing.add('cancelOffer');
    const r = start(hosted({ offers: [SELL] }), { vt, kit, feed: new Feed(vt.now).set({ kucoin: '0.00286' }) });
    await until(vt, () => kit.count('postOffer') >= 1, 'the entry listed beside it');
    assert.equal(kit.calls[0]!.fn, 'cancelOffer', 'tried before run()');
    const failed = 'Offer #1, which the config no longer lists, could not be cancelled yet (the fake board refused the cancel).';
    for (let n = 0; n < 3; n++) {
      assert.equal(await accept(r, takeOf(10 + n, old, '0.002975'), old), false);
      await walk(vt, 60_000);
    }
    assert.ok(kit.count('cancelOffer') >= 4, `tried again at each sync (${kit.count('cancelOffer')})`);
    assert.equal(r.out.lines.filter((l) => l === failed).length, 1, 'said once');
    assert.ok(r.out.lines.includes(`Take #12 on offer #1 waits: ${NO_ENTRY}.`), r.out.lines.join('\n'));
    kit.failing.delete('cancelOffer');
    await says(r, 'Offer #1 cancelled: the config no longer lists it.');
    await stop(r);
  });

  test('a fixed entry whose price changed in the config, beside an entry that tracks a price: its offer waits for its new price and is repriced in place; a take made before that is served at its price, one made after is not', async () => {
    const vt = new VTime();
    const kit = new TrackKit(vt.now);
    const old = await keptOffer(kit, { symbol: 'TAZ', total: '30', min: '1', max: '5', price: '1.08' });
    const feed = new Feed(vt.now).set({ kucoin: '0.00286' });
    let release!: () => void;
    feed.hold = new Promise<void>((done) => { release = done; });
    const r = start(hosted({ offers: [{ symbol: 'TAZ', total: '30', min: '1', max: '5', price: '1.20' }, SELL] }), { vt, kit, feed });
    await settleUntil(() => kit.count('run') === 1, 'run()');
    assert.deepEqual(kit.calls.map((c) => c.fn), ['run'], 'not cancelled: it is the entry\'s offer but for its price');
    const s = (ms: number) => Math.floor(ms / 1000);
    const made = (id: number, price: string, at: number) => ({ ...takeOf(id, old, price), createdAt: s(at) }) as Trade;
    assert.equal(await accept(r, made(1, '1.08', vt.now()), kit.offers[0]!), true, 'the board still lists it at 1.08: the price the taker saw is kept to');
    assert.equal(await accept(r, made(2, '1.07', vt.now()), kit.offers[0]!), false, 'a price it never had');
    assert.ok(r.out.lines.includes('Take #2 on offer #1 waits: its price 1.07 mUSDC is not the entry\'s price 1.20 mUSDC.'), r.out.lines.join('\n'));
    feed.hold = null;
    release();
    await until(vt, () => kit.count('repriceOffer') >= 1 && kit.count('postOffer') >= 1, 'the new price, and the tracked entry listed');
    assert.deepEqual(kit.args('repriceOffer'), [{ id: old.id, price: '1.20' }]);
    assert.deepEqual((kit.args('postOffer') as OfferInput[]).map((o) => o.symbol), ['SOUL']);
    assert.equal(kit.count('cancelOffer'), 0, r.out.lines.join('\n'));
    assert.ok(r.out.lines.includes('Offer #1 repriced from 1.08 to 1.2 mUSDC.'), r.out.lines.join('\n'));
    const taz = kit.open().find((o) => o.symbol === 'TAZ')!;
    const at = taz.priceHistory.at(-1)!.at;
    assert.equal(taz.price, usdcToRaw('1.20').toString());
    assert.equal(await accept(r, made(3, '1.20', at + 5_000), taz), true, 'an entry without track: the kit\'s own rule, whatever SOUL\'s price');
    assert.equal(await accept(r, made(4, '1.08', at - 5_000), taz), true, 'made just before the change');
    await walk(vt, 120_000);
    assert.equal(await accept(r, made(5, '1.08', at + 60_000), taz), false, 'made after it: 1.08 is a price the offer had, and no more than that');
    assert.ok(r.out.lines.some((l) => l.startsWith('Take #5 on offer #1 waits: its price 1.08 mUSDC is one the offer had before, which the bot replaced at ')), r.out.lines.join('\n'));
    await stop(r);
  });

  test('a take while the first price step of a restart waits on the store (run() started first): held before the step, during its read of the store, and after; with no price at all as well', async () => {
    for (const kucoin of ['0.00286', 'none'] as const) {
      const vt = new VTime();
      const kit = new TrackKit(vt.now);
      const kept = await keptOffer(kit, { price: '0.0029' });
      const feed = new Feed(vt.now).set({ kucoin });
      let release!: () => void;
      feed.hold = new Promise<void>((done) => { release = done; });
      const r = start(hosted({ offers: [SELL] }), { vt, kit, feed });
      await settleUntil(() => kit.count('run') === 1, 'run()');
      const stale = takeOf(1, kept, '0.0029');
      assert.equal(await accept(r, stale, kept), false, 'no price yet');
      // The step's read of the store is held open; then the look may finish.
      let open!: () => void;
      kit.listGate = new Promise<void>((done) => { open = done; });
      const before = kit.listings;
      feed.hold = null;
      release();
      await settleUntil(() => kit.listings > before, 'the first step\'s read of the store');
      assert.equal(await accept(r, stale, kept), false, `${kucoin}: held while the step waits on the store`);
      assert.equal(await accept(r, takeOf(2, kept, '0.0029'), kept), false);
      assert.equal(kit.listings, before + 1, 'the guard reads no store');
      kit.listGate = null;
      open();
      if (kucoin === 'none') {
        await says(r, 'Offer #1 cancelled: no fresh SOUL price from kucoin (no answer); the bot lists it again once it has a price.');
        assert.ok(r.out.lines.includes('Take #1 on offer #1 waits: no fresh SOUL price from kucoin (no answer).'), r.out.lines.join('\n'));
      } else {
        await says(r, 'Offer #1 repriced from 0.0029 to 0.002975 mUSDC (SOUL at 0.00286 USD on kucoin, +4%).');
        assert.ok(r.out.lines.includes('Take #1 on offer #1 waits: its price 0.0029 mUSDC is more than 0.5% under the offer\'s price now.'), r.out.lines.join('\n'));
      }
      assert.equal(await accept(r, stale, kept), false, 'and after the step');
      await stop(r);
    }
  });

  test('a take on an offer whose record is closed (the board closed it fully taken while its last take waits for the bot\'s answer) is judged by its terms: accepted at the price now, held at a stale one', async () => {
    const r = start(hosted({ offers: [SELL] }), { at: { kucoin: '0.00286' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 1, 'listed');
    const rec = r.kit.offers[0]!;
    rec.closedAt = r.vt.now();
    await until(r.vt, () => r.kit.count('postOffer') >= 2, 'its entry listed afresh');
    await walk(r.vt, 10_000);
    const closed = { ...rec, priceHistory: [...rec.priceHistory] };
    const good = takeOf(1, closed, '0.002975'), stale = takeOf(2, closed, '0.0029');
    const mark = triedAt(r, 'kucoin');
    assert.deepEqual([await accept(r, good, closed), await accept(r, stale, closed)], [false, false]);
    assert.ok(r.out.lines.includes('Take #1 on offer #1 waits: a price from kucoin read after it came (the bot reads it now).'), r.out.lines.join('\n'));
    await readSince(r, ['kucoin'], mark, 'the read for the takes');
    assert.equal(await accept(r, good, closed), true);
    assert.equal(await accept(r, stale, closed), false);
    assert.ok(r.out.lines.includes('Take #2 on offer #1 waits: its price 0.0029 mUSDC is more than 0.5% under the offer\'s price now.'), r.out.lines.join('\n'));
    await stop(r);
  });

  test('a closed record of a ladder\'s later rung is judged by the rung that listed it: its closing take at that rung\'s price is accepted once KuCoin is read after it (sells [+10%, +4%], bids [-20%, -3%] and [-5%, -3%])', async () => {
    for (const c of [
      { cfg: { offers: [sellRung(10), SELL] }, prices: ['0.003146', '0.002975'] },
      { cfg: { bids: [bidRung(20), BID] }, prices: ['0.002288', '0.002774'] },
      { cfg: { bids: [bidRung(5, '400'), bidRung(3, '400')] }, prices: ['0.002717', '0.002774'] }
    ]) {
      const r = start(hosted(c.cfg), { at: { kucoin: '0.00286' } });
      await until(r.vt, () => r.kit.count('postOffer') >= 2, 'both listed');
      assert.deepEqual(r.kit.args('postOffer').map((o) => (o as OfferInput).price), c.prices);
      await walk(r.vt, 20_000);
      // The board closes #2 fully taken; the kit records it closed; its last take waits for the bot's answer.
      r.kit.offers[1]!.closedAt = r.vt.now();
      const closed = recordOf(r, 2);
      const t = takeOf(1, closed, c.prices[1]!);
      // The first ask holds it for a read of KuCoin, and that read's step no longer finds #2 open.
      assert.deepEqual(await askEvery(r, t, closed, 120_000), [false, true], r.out.lines.join('\n'));
      assert.ok(r.out.lines.includes('Take #1 on offer #2 waits: a price from kucoin read after it came (the bot reads it now).'), r.out.lines.join('\n'));
      assert.ok(!r.out.lines.some((l) => l.startsWith('Take #1 on offer #2 waits: its price')), r.out.lines.join('\n'));
      await stop(r);
    }
  });

  test('a closed record of the +10% rung of [+4%, +10%], its closing take at the price it was taken at, after KuCoin rose 5%: held by that rung\'s price now (not accepted by the +4% rung\'s, which is nearer it)', async () => {
    const r = start(hosted({ offers: [SELL, sellRung(10)] }), { at: { kucoin: '0.00286' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 2, 'both listed');
    await walk(r.vt, 30_000);
    r.kit.offers[1]!.closedAt = r.vt.now();
    const closed = recordOf(r, 2);
    const t = takeOf(1, closed, '0.003146');
    // KuCoin at 0.003003: the +10% rung is at 0.003304 now, the +4% rung at 0.003124.
    r.feed.set({ kucoin: '0.003003' });
    const answers = await askEvery(r, t, closed, 90_000);
    assert.ok(answers.length >= 18 && answers.every((a) => a === false), JSON.stringify(answers));
    assert.ok(r.out.lines.includes('Take #1 on offer #2 waits: its price 0.003146 mUSDC is more than 0.5% under the offer\'s price now.'), r.out.lines.join('\n'));
    await stop(r);
  });

  test('a new session (each is a new run on a host) with a ladder rung\'s closed record that no map of it holds: the guard takes the rung whose price now is nearest the offer\'s price, one that can be listed first', async () => {
    const vt = new VTime();
    const kit = new TrackKit(vt.now);
    const feed = new Feed(vt.now).set({ kucoin: '0.00286' });
    const reader = new PriceReader({ fetch: feed.fetch, now: vt.now });
    const cfg = hosted({ offers: [sellRung(10), SELL] });
    const r1 = start(cfg, { vt, kit, feed, reader });
    await until(vt, () => kit.count('postOffer') >= 2, 'both listed');
    await stop(r1);
    // Between the sessions the board closed #2 (the +4% rung's) fully taken; its last take waits.
    kit.offers[1]!.closedAt = vt.now();
    const r2 = start(cfg, { vt, kit, feed, reader });
    await until(vt, () => kit.count('run') >= 2, 'run() again');
    await walk(vt, 20_000);
    const closed = recordOf(r2, 2);
    assert.deepEqual(await askEvery(r2, takeOf(1, closed, '0.002975'), closed, 120_000), [false, true], r2.out.lines.join('\n'));
    assert.ok(!r2.out.lines.some((l) => l.startsWith('Take #1 on offer #2 waits: its price')), r2.out.lines.join('\n'));
    await stop(r2);
  });

  test('a reprice answered CLOSED: a take on that closed record is judged by the entry that listed it (here one whose source went stale), not by another entry with the same terms that can list', async () => {
    const GATE10 = { ...SELL, track: { ...SELL.track, source: 'gate', marginPct: 10 } };
    const r = start(hosted({ offers: [SELL, GATE10] }), { at: { kucoin: '0.00286', gate: '0.00286' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 2, 'both listed');
    assert.deepEqual(r.kit.args('postOffer').map((o) => (o as OfferInput).price), ['0.002975', '0.003146']);
    r.kit.closed.add(2);
    r.feed.set({ gate: '0.0029' });
    await says(r, 'Offer #2 is closed on the board: the bot lists its entry afresh.');
    // Gate stops answering: its entry has no price once its last reading is two minutes old.
    r.feed.set({ gate: 'none' });
    await says(r, 'Offer #3 cancelled: no fresh SOUL price from gate (no answer); the bot lists it again once it has a price.');
    const closed = recordOf(r, 2);
    assert.equal(await accept(r, takeOf(1, closed, '0.003146'), closed), false);
    assert.ok(r.out.lines.includes('Take #1 on offer #2 waits: no fresh SOUL price from gate (no answer).'), r.out.lines.join('\n'));
    await stop(r);
  });

  test('an entry without `track` keeps the kit\'s own rule: a fixed entry\'s offer at its price only (a take at another price is held), a following entry\'s by its follow settings', async () => {
    const FOLLOW_RA = { symbol: 'RA', total: '6', min: '1', max: '2', follow: { offsetBps: 200, limitPrice: '1.90' } };
    const r = start(hosted({ offers: [{ symbol: 'SOUL', total: '200000', min: '1000', max: '50000', price: '0.003' }, FOLLOW_RA], bids: [BID] }), { at: { kucoin: '0.00286' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 3, 'all three listed');
    const fixed = recordOf(r, 1), follow = recordOf(r, 2);
    assert.equal(await accept(r, takeOf(1, fixed, '0.003'), fixed), true);
    assert.equal(await accept(r, takeOf(2, fixed, '0.0029'), fixed), false);
    assert.ok(r.out.lines.includes('Take #2 on offer #1 waits: its price 0.0029 mUSDC is not the entry\'s price 0.003 mUSDC.'), r.out.lines.join('\n'));
    assert.equal(await accept(r, takeOf(3, follow, '2.05'), follow), true);
    await stop(r);
  });
});

// ── 9. Entries with the same terms; entries the kit refuses at their price now

describe('track: entries with the same terms, and entries the kit refuses at their price now', () => {
  test('matchOffers: the tracked entries that can be listed now take their offers first; the others take only what is left', () => {
    const cfg = hosted({ offers: [{ ...SELL, track: { ...SELL.track, source: ['coingecko', 'gate'] } }, SELL] });
    const kept = (id: number, price: string): LocalOffer => ({
      id, network: 'devnet', side: 'sell', symbol: 'SOUL', makerPha: 'P', makerBase: '0xb', tazTotal: tokenToRaw('SOUL', '200000').toString(), tazMin: tokenToRaw('SOUL', '1000').toString(),
      tazMax: tokenToRaw('SOUL', '50000').toString(), price: usdcToRaw(price).toString(), makerToken: 'ab'.repeat(32), tokenSource: 'client', priceHistory: [], follow: null,
      acceptOnTheirOwn: true, mode: 'standard', createdAt: 0, closedAt: null
    });
    const ids = (r: { mine: Array<LocalOffer | null> }) => r.mine.map((k) => k?.id ?? null);
    assert.deepEqual(ids(matchOffers([kept(1, '0.002975')], cfg.offers, { acceptOnTheirOwn: true })), [1, null], 'no word on readiness: the config\'s order');
    assert.deepEqual(ids(matchOffers([kept(1, '0.002975')], cfg.offers, { acceptOnTheirOwn: true, ready: [false, true] })), [null, 1], 'the second can be listed now: it keeps the offer');
    const two = [kept(1, '0.0029'), kept(2, '0.002975')];
    assert.deepEqual(ids(matchOffers(two, cfg.offers, { acceptOnTheirOwn: true, target: [null, 2975n], ready: [false, true] })), [1, 2], 'the ready one takes the nearest its price now; the other what is left');
    assert.deepEqual(ids(matchOffers(two, cfg.offers, { acceptOnTheirOwn: true, target: [2900n, 2975n], ready: [true, true] })), [1, 2]);
    assert.deepEqual(ids(matchOffers(two, cfg.offers, { acceptOnTheirOwn: true, target: [2975n, 2900n], ready: [false, true] })), [2, 1]);
  });

  test('offerFits and matchOffers: while an entry tracks a price, an offer the bot repriced is never a fixed entry\'s, even at its price (it goes to the tracked entry with the same terms); without one, a fixed entry keeps its offer whatever its history', () => {
    const kept = (id: number, price: string, history: string[] = [price]): LocalOffer => ({
      id, network: 'devnet', side: 'sell', symbol: 'SOUL', makerPha: 'P', makerBase: '0xb', tazTotal: tokenToRaw('SOUL', '200000').toString(), tazMin: tokenToRaw('SOUL', '1000').toString(),
      tazMax: tokenToRaw('SOUL', '50000').toString(), price: usdcToRaw(price).toString(), makerToken: 'ab'.repeat(32), tokenSource: 'client',
      priceHistory: history.map((p, i) => ({ price: usdcToRaw(p).toString(), at: i })), follow: null, acceptOnTheirOwn: true, mode: 'standard', createdAt: 0, closedAt: null
    });
    const ids = (r: { mine: Array<LocalOffer | null> }) => r.mine.map((k) => k?.id ?? null);
    const cfg = hosted({ offers: [SELL, FIXED_30] });
    const [tracked, fixed] = cfg.offers as [BotOffer, BotOffer];
    // #1: the tracked entry's, repriced from 0.002975 onto 0.003; #2: the fixed entry's own, listed at 0.003.
    const repriced = kept(1, '0.003', ['0.002975', '0.003']);
    const own = kept(2, '0.003');
    assert.equal(offerFits(repriced, fixed, { acceptOnTheirOwn: true }), true, 'no entry tracks a price: as sameOffer');
    assert.equal(offerFits(repriced, fixed, { acceptOnTheirOwn: true, tracking: true }), false);
    assert.equal(offerFits(repriced, fixed, { acceptOnTheirOwn: true, sized: true, tracking: true }), false, 'with sizing too');
    assert.equal(offerFits(own, fixed, { acceptOnTheirOwn: true, tracking: true }), true, 'one price in its history');
    assert.equal(offerFits(repriced, tracked, { acceptOnTheirOwn: true, tracking: true }), true, 'a tracked entry\'s at any price');
    assert.equal(offerFits(own, fixed, { acceptOnTheirOwn: false, tracking: true }), false, 'still its terms first');
    assert.deepEqual(ids(matchOffers([repriced, own], cfg.offers, { acceptOnTheirOwn: true, target: [3000n, null] })), [1, 2]);
    assert.deepEqual(ids(matchOffers([repriced], cfg.offers, { acceptOnTheirOwn: true, target: [3000n, null] })), [1, null], 'the fixed entry lists one of its own');
    // A config without `track`: a fixed offer with a history of several prices is its fixed entry's, as before.
    assert.deepEqual(ids(matchOffers([repriced], [fixed], { acceptOnTheirOwn: true })), [1]);
    assert.deepEqual(ids(matchOffers([repriced, own], [fixed], { acceptOnTheirOwn: true })), [1]);
  });

  test('matchOffers with `prefer` (the previous match): each tracked entry first keeps the offer it had, while it is open, unused and still fits it; the rounds decide the rest', () => {
    const cfg = hosted({ offers: [{ ...SELL, track: { ...SELL.track, source: ['coingecko', 'gate'] } }, SELL] });
    const kept = (id: number, price: string, total = '200000'): LocalOffer => ({
      id, network: 'devnet', side: 'sell', symbol: 'SOUL', makerPha: 'P', makerBase: '0xb', tazTotal: tokenToRaw('SOUL', total).toString(), tazMin: tokenToRaw('SOUL', '1000').toString(),
      tazMax: tokenToRaw('SOUL', '50000').toString(), price: usdcToRaw(price).toString(), makerToken: 'ab'.repeat(32), tokenSource: 'client', priceHistory: [], follow: null,
      acceptOnTheirOwn: true, mode: 'standard', createdAt: 0, closedAt: null
    });
    const ids = (r: { mine: Array<LocalOffer | null> }) => r.mine.map((k) => k?.id ?? null);
    // #1 the first entry's, #2 the second's; the second can list, at 0.002985 now, #1's price; the first cannot.
    const two = [kept(1, '0.002985'), kept(2, '0.002975')];
    const at = { acceptOnTheirOwn: true, target: [null, 2985n], ready: [false, true] };
    assert.deepEqual(ids(matchOffers(two, cfg.offers, at)), [2, 1], 'without it: the nearest its price now');
    assert.deepEqual(ids(matchOffers(two, cfg.offers, { ...at, prefer: new Map([[1, 0], [2, 1]]) })), [1, 2], 'each keeps the offer it had');
    assert.deepEqual(ids(matchOffers(two, cfg.offers, { ...at, prefer: new Map([[2, 1]]) })), [1, 2], 'the second keeps #2; the first takes what is left');
    // A preferred offer that is not open, or that no longer fits its entry (other amounts), is not kept: the rounds decide.
    assert.deepEqual(ids(matchOffers([two[0]!], cfg.offers, { ...at, prefer: new Map([[2, 1]]) })), [null, 1]);
    assert.deepEqual(ids(matchOffers([kept(3, '0.002985', '100000'), ...two], cfg.offers, { ...at, prefer: new Map([[3, 1]]) })), [2, 1]);
  });

  test('a tracked offer repriced onto the price of a fixed entry with the same terms stays the tracked entry\'s: a reprice the board did not take is sent again at the next step, the fixed entry keeps its own offer (never repriced), and takes at the old price are held', async () => {
    const r = start(hosted({ offers: [SELL, FIXED_30] }), { at: { kucoin: '0.00286' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 2, 'both listed');
    assert.deepEqual(r.kit.offers.map((o) => o.price), ['2975', '3000']);
    // KuCoin at 0.0028846: the tracked entry's price now is exactly 0.003 (0.002999984, up), the fixed entry's price.
    r.kit.failing.add('repriceOffer');
    r.feed.set({ kucoin: '0.0028846' });
    await says(r, 'Offer #1 could not be repriced yet (UNAVAILABLE); the bot tries again at its next price step.');
    r.kit.failing.delete('repriceOffer');
    assert.deepEqual([r.kit.offers[0]!.price, r.kit.boardPrice.get(1)], ['3000', '2975'], 'the record took 0.003; the board still lists 0.002975');
    await says(r, 'Offer #1 repriced from 0.002975 to 0.003 mUSDC (SOUL at 0.0028846 USD on kucoin, +4%).');
    assert.equal(r.kit.boardPrice.has(1), false);
    // A take at the board's old price: judged by the tracked entry's price now, and held.
    const t = takeOf(1, recordOf(r, 1), '0.002975');
    const mark = triedAt(r, 'kucoin');
    assert.equal(await accept(r, t, recordOf(r, 1)), false);
    await readSince(r, ['kucoin'], mark, 'the read for the take');
    await walk(r.vt, 1_000);
    assert.equal(await accept(r, t, recordOf(r, 1)), false);
    assert.ok(r.out.lines.includes('Take #1 on offer #1 waits: its price 0.002975 mUSDC is more than 0.5% under the offer\'s price now.'), r.out.lines.join('\n'));
    // SOUL up 8%: the tracked offer follows it; the fixed entry's offer is never repriced.
    r.feed.set({ kucoin: '0.0031' });
    await says(r, 'Offer #1 repriced from 0.003 to 0.003224 mUSDC (SOUL at 0.0031 USD on kucoin, +4%).');
    assert.deepEqual(r.kit.args('repriceOffer'), [{ id: 1, price: '0.003' }, { id: 1, price: '0.003' }, { id: 1, price: '0.003224' }]);
    assert.deepEqual(r.kit.offers[1]!.priceHistory.map((h) => h.price), ['3000']);
    assert.deepEqual(await askEvery(r, takeOf(2, recordOf(r, 1), '0.002975'), () => recordOf(r, 1), 30_000), [false, false, false, false, false, false]);
    assert.equal(r.kit.count('postOffer') + r.kit.count('cancelOffer'), 2);
    await stop(r);
  });

  test('a take that waits from before the tracked offer was repriced onto the fixed entry\'s price (no failure at all) is held at every ask; with the fixed entry first in the config ([fixed, tracked]) a failed reprice is sent again and the take held, as before', async () => {
    const r = start(hosted({ offers: [SELL, FIXED_30] }), { at: { kucoin: '0.00286' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 2, 'both listed');
    await walk(r.vt, 30_000);
    const t = takeOf(1, recordOf(r, 1), '0.002975');
    r.feed.set({ kucoin: '0.0028846' });
    const answers = await askEvery(r, t, () => recordOf(r, 1), 120_000);
    assert.ok(answers.length >= 24 && answers.every((a) => a === false), JSON.stringify(answers));
    assert.deepEqual(r.kit.args('repriceOffer'), [{ id: 1, price: '0.003' }]);
    assert.ok(r.out.lines.includes('Take #1 on offer #1 waits: its price 0.002975 mUSDC is more than 0.5% under the offer\'s price now.'), r.out.lines.join('\n'));
    await stop(r);
    const f = start(hosted({ offers: [FIXED_30, SELL] }), { at: { kucoin: '0.00286' } });
    await until(f.vt, () => f.kit.count('postOffer') >= 2, 'both listed');
    f.kit.failing.add('repriceOffer');
    f.feed.set({ kucoin: '0.0028846' });
    await says(f, 'Offer #2 could not be repriced yet (UNAVAILABLE); the bot tries again at its next price step.');
    f.kit.failing.delete('repriceOffer');
    await says(f, 'Offer #2 repriced from 0.002975 to 0.003 mUSDC (SOUL at 0.0028846 USD on kucoin, +4%).');
    const t2 = takeOf(1, recordOf(f, 2), '0.002975');
    assert.deepEqual(await askEvery(f, t2, () => recordOf(f, 2), 30_000), [false, false, false, false, false, false]);
    assert.deepEqual(f.kit.args('repriceOffer').map((a) => (a as { id: number }).id), [2, 2]);
    await stop(f);
  });

  test('each tracked entry keeps the offer it had: [coingecko and gate +4%, kucoin +4%], the kucoin entry\'s price now at the other\'s offer, and Gate going stale while a take waits on the kucoin offer: the other offer is pulled with its own entry\'s reason, and the take is accepted', async () => {
    const cfg = hosted({ offers: [{ ...SELL, track: { ...SELL.track, source: ['coingecko', 'gate'] } }, SELL] });
    const r = start(cfg, { at: { kucoin: '0.00286', coingecko: '0.00287', gate: '0.00287' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 2, 'both listed');
    assert.deepEqual(r.kit.offers.map((o) => o.price), ['2985', '2975']);
    // KuCoin at 0.00287: the kucoin entry's price now is 0.002985 (0.0029848, up), #1's; #2 is 0.34% from it, and stays.
    r.feed.set({ kucoin: '0.00287' });
    await walk(r.vt, 65_000);
    r.feed.set({ gate: 'none' });
    await until(r.vt, () => {
      const p = pricesNow(cfg.offers, r.reader)[0];
      return !!p && !('raw' in p);
    }, 'Gate\'s last reading too old', { stepMs: 1_000, max: 400 });
    assert.equal(r.kit.count('cancelOffer') + r.kit.count('repriceOffer'), 0, r.out.lines.join('\n'));
    const t = takeOf(1, recordOf(r, 2), '0.002975');
    const mark = triedAt(r, 'kucoin');
    assert.equal(await accept(r, t, recordOf(r, 2)), false);
    await readSince(r, ['kucoin'], mark, 'the read for the take');
    await walk(r.vt, 5_000);
    assert.deepEqual(r.kit.args('cancelOffer'), [1]);
    assert.ok(r.out.lines.includes('Offer #1 cancelled: fewer than two of its sources give a fresh SOUL price: gate (no answer); the bot lists it again once it has a price.'), r.out.lines.join('\n'));
    assert.equal(await accept(r, t, recordOf(r, 2)), true);
    assert.deepEqual(r.kit.open().map((o) => o.id), [2]);
    await stop(r);
  });

  test('a tracked entry that cannot be listed now never takes the offer of a later one with the same terms (unpriced, or refused at its price now): the later keeps it, unmoved', async () => {
    // Two sells with the same amounts: the first reads CoinGecko and Gate (neither answers), the second KuCoin.
    const r = start(hosted({ offers: [{ ...SELL, track: { ...SELL.track, source: ['coingecko', 'gate'] } }, SELL] }), { at: { kucoin: '0.00286', coingecko: 'none', gate: 'none' } });
    await walk(r.vt, 10 * 60_000);
    assert.equal(r.kit.count('postOffer'), 1, r.out.lines.join('\n'));
    assert.equal(r.kit.count('cancelOffer') + r.kit.count('repriceOffer'), 0, r.out.lines.join('\n'));
    assert.ok(r.out.lines.includes(`Listed offer #1: ${SELL_WORDS}, at 0.002975 mUSDC now.`), r.out.lines.join('\n'));
    assert.deepEqual(r.out.lines.filter((l) => l.startsWith('Not listing ')), [
      'Not listing sell 200000 SOUL (1000 to 50000 per trade) tracking the average of SOUL on coingecko and gate +4%, never below 0.0025 mUSDC now: fewer than two of its sources give a fresh SOUL price: coingecko (no answer), gate (no answer).'
    ], 'the first entry\'s reason, said once');
    // A take on the second entry's offer goes by the second entry's price, and is accepted once KuCoin is read after it.
    const offer = r.kit.offers[0]!;
    const t = takeOf(1, offer, '0.002975');
    const mark = triedAt(r, 'kucoin');
    assert.equal(await accept(r, t, offer), false);
    await readSince(r, ['kucoin'], mark, 'the read for the take');
    assert.equal(await accept(r, t, offer), true);
    assert.deepEqual(r.kit.open().map((o) => o.id), [1], 'never cancelled under the take');
    // A closed record with the same terms, outside the latest match: both entries are it, and the guard goes by the one
    // that can be listed now (the first has no price).
    await walk(r.vt, 5_000);
    const gone = { ...offer, id: 50, closedAt: r.vt.now() };
    const t2 = takeOf(2, gone, '0.002975');
    const mark2 = triedAt(r, 'kucoin');
    assert.equal(await accept(r, t2, gone), false);
    assert.ok(r.out.lines.includes('Take #2 on offer #50 waits: a price from kucoin read after it came (the bot reads it now).'), r.out.lines.join('\n'));
    await readSince(r, ['kucoin'], mark2, 'the read for the second take');
    assert.equal(await accept(r, t2, gone), true);
    await stop(r);
    // A bid ladder with the same amounts: the -20% entry, which the kit refuses at its price now, never takes the -3% bid.
    const b = start(hosted({ bids: [{ ...BID, min: '400', track: { ...BID.track, marginPct: 20 } }, { ...BID, min: '400' }] }), { at: { kucoin: '0.00286' } });
    await walk(b.vt, 5 * 60_000);
    assert.deepEqual(b.kit.args('postOffer').map((o) => (o as OfferInput).price), ['0.002774']);
    assert.equal(b.kit.count('cancelOffer') + b.kit.count('repriceOffer'), 0, b.out.lines.join('\n'));
    assert.deepEqual(b.out.lines.filter((l) => l.startsWith('Not listing ')), [
      'Not listing buy 200000 SOUL (400 to 50000 per trade) tracking SOUL on kucoin -20%, never above 0.0032 mUSDC now: at its price now the kit would refuse it (At this price the smallest trade is under 1 USDC. Raise the minimum or the price.).'
    ]);
    await stop(b);
    // Both can be listed (-5% and -3%): each keeps its own, and nothing moves.
    const c = start(hosted({ bids: [{ ...BID, min: '400', track: { ...BID.track, marginPct: 5 } }, { ...BID, min: '400' }] }), { at: { kucoin: '0.00286' } });
    await walk(c.vt, 5 * 60_000);
    assert.deepEqual(c.kit.args('postOffer').map((o) => (o as OfferInput).price), ['0.002717', '0.002774']);
    assert.equal(c.kit.count('cancelOffer') + c.kit.count('repriceOffer'), 0, c.out.lines.join('\n'));
    await stop(c);
  });

  test('sizeFromBalances: a tracked bid the kit refuses at its price now holds no look back; it is listed at the first sync once its price allows it', async () => {
    const vt = new VTime();
    const kit = new TrackKit(vt.now);
    kit.usdc = usdcToRaw('100');
    const saved: number[] = [];
    const r = start(hosted({ bids: [{ ...BID, min: '350' }], sizeFromBalances: true }), { vt, kit, at: { kucoin: '0.003' }, sized: { load: () => saved.at(-1) ?? null, save: (at) => { saved.push(at); } } });
    await until(vt, () => kit.count('postOffer') >= 1, 'listed');
    r.feed.set({ kucoin: '0.00286' });
    await until(vt, () => kit.count('cancelOffer') >= 1, 'pulled', { stepMs: 1_000 });
    assert.ok(r.out.lines.includes('Offer #1 cancelled: at 0.002774 mUSDC its smallest trade (350 SOUL) is under 1 mUSDC; a min of 361 SOUL lists it; the bot lists it again once the kit takes it at its price.'), r.out.lines.join('\n'));
    // Its price allows it again at once: 0.00298 x 0.97 = 0.0028906, down; 350 SOUL are 1.0115 USDC there.
    const pulledAt = vt.now();
    r.feed.set({ kucoin: '0.00298' });
    await until(vt, () => kit.count('postOffer') >= 2, 'listed again', { stepMs: 1_000 });
    assert.ok(vt.now() - pulledAt <= 61_000, `listed again ${(vt.now() - pulledAt) / 1000} s after the pull`);
    assert.equal((kit.args('postOffer')[1] as OfferInput).price, '0.00289');
    // Said once, as the reason it was not listed in between; no look at the balances was held back for it.
    assert.deepEqual(r.out.lines.filter((l) => l.startsWith('Not listing ')), [
      'Not listing buy 200000 SOUL (350 to 50000 per trade) tracking SOUL on kucoin -3%, never above 0.0032 mUSDC now: at its price now the kit would refuse it (At this price the smallest trade is under 1 USDC. Raise the minimum or the price.).'
    ]);
    await stop(r);
  });

  test('the sized dry run names the missing price of a tracked entry, as a start does, when the balances cannot be read either', async () => {
    const vt = new VTime();
    const kit = new TrackKit(vt.now);
    kit.failing.add('balances');
    const feed = new Feed(vt.now).set({ kucoin: 'none' });
    const out = sink();
    await dryRunRest(kit as unknown as BotKit, hosted({ offers: [SELL], sizeFromBalances: true, holdBack: { SOUL: '0' } }), { say: out.out, usdc: 'mUSDC', blocking: [], refused: () => ({ boardWrites: 0, chainSends: 0 }), prices: new PriceReader({ fetch: feed.fetch, now: vt.now }) });
    assert.ok(out.lines.includes(`Would not list ${SELL_WORDS} now: no fresh SOUL price from kucoin (no answer).`), out.lines.join('\n'));
    assert.ok(!out.lines.some((l) => l.includes('balances could not be read')), out.lines.join('\n'));
  });
});

// ── 10. The board's price of an offer: known, or in doubt ────────────────────

describe('track: the board\'s price of an offer, known or in doubt', () => {
  test('an offer the board\'s list does not show is compared with the price the bot last set for it: four sessions, hidden or with the list failing at each first step, and no reprice; a move of 0.5% is repriced all the same', async () => {
    for (const why of ['hidden', 'the list fails'] as const) {
      const vt = new VTime();
      const kit = new TrackKit(vt.now);
      const feed = new Feed(vt.now).set({ kucoin: '0.00286' });
      const reader = new PriceReader({ fetch: feed.fetch, now: vt.now });
      for (let s = 0; s < 4; s++) {
        const r = start(hosted({ offers: [SELL] }), { vt, kit, feed, reader });
        if (s === 0) {
          await walk(vt, 2_000);
          if (why === 'hidden') kit.hidden.add(1);
        }
        // A list that fails at a session's first step only, then answers.
        if (why === 'the list fails' && s > 0) kit.failing.add('offers');
        await walk(vt, 2_000);
        kit.failing.delete('offers');
        await walk(vt, 6 * 60_000 - 4_000);
        await stop(r);
      }
      assert.equal(kit.count('postOffer'), 1, why);
      assert.equal(kit.count('repriceOffer'), 0, `${why}: never repriced to the price it already has`);
      assert.deepEqual(kit.offers[0]!.priceHistory.map((h) => h.price), ['2975']);
      // A move of 0.5% or more is repriced all the same, from the price the bot last set.
      feed.set({ kucoin: '0.0028772' });
      if (why === 'the list fails') kit.failing.add('offers');
      const r = start(hosted({ offers: [SELL] }), { vt, kit, feed, reader });
      await says(r, 'Offer #1 repriced from 0.002975 to 0.002993 mUSDC (SOUL at 0.0028772 USD on kucoin, +4%).');
      await stop(r);
    }
  });

  test('a reprice the board did not take, then the board\'s list no longer shows the offer: it is repriced to its price now, and the bot says its price on the board was not known', async () => {
    const r = start(hosted({ offers: [SELL] }), { at: { kucoin: '0.00286' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 1, 'listed');
    r.kit.failing.add('repriceOffer');
    r.feed.set({ kucoin: '0.0028772' });
    await says(r, 'Offer #1 could not be repriced yet (UNAVAILABLE); the bot tries again at its next price step.');
    r.kit.failing.delete('repriceOffer');
    r.kit.hidden.add(1);
    await says(r, 'Offer #1 repriced to 0.002993 mUSDC (its price on the board was not known; SOUL at 0.0028772 USD on kucoin, +4%).');
    assert.deepEqual(r.kit.args('repriceOffer'), [{ id: 1, price: '0.002993' }, { id: 1, price: '0.002993' }], 'the price its record already has: sent again, as the board may not have it');
    // Taken now: the next steps compare with it, and leave it.
    await walk(r.vt, 180_000);
    assert.equal(r.kit.count('repriceOffer'), 2);
    await stop(r);
  });

  test('a restart\'s offer at another price, with the board\'s list failing or leaving it out: repriced from the price the bot last set, once; the list\'s failure is said once', async () => {
    for (const how of ['the list fails', 'hidden'] as const) {
      const vt = new VTime();
      const kit = new TrackKit(vt.now);
      await keptOffer(kit, { price: '0.0029' });
      if (how === 'hidden') kit.hidden.add(1);
      else kit.failing.add('offers');
      const r = start(hosted({ offers: [SELL] }), { vt, kit, feed: new Feed(vt.now).set({ kucoin: '0.00286' }) });
      await says(r, 'Offer #1 repriced from 0.0029 to 0.002975 mUSDC (SOUL at 0.00286 USD on kucoin, +4%).');
      await walk(vt, 180_000);
      assert.equal(kit.count('repriceOffer'), 1, `${how}: once`);
      assert.deepEqual(r.out.lines.filter((l) => l.startsWith('The board\'s list of SOUL offers')), how === 'hidden' ? [] : [
        'The board\'s list of SOUL offers could not be read now (UNAVAILABLE): each tracked offer is compared with the price the bot last set for it, and one whose reprice failed in this run is repriced to its price now.'
      ]);
      await stop(r);
    }
  });

  test('a reprice that failed at the end of one session is not known to the next (on a host each session is a new run): while the board\'s list fails there, the offer is compared with the price the bot last set and left; once the list shows the old price, it is repriced', async () => {
    const vt = new VTime();
    const kit = new TrackKit(vt.now);
    const feed = new Feed(vt.now).set({ kucoin: '0.00286' });
    const reader = new PriceReader({ fetch: feed.fetch, now: vt.now });
    const r1 = start(hosted({ offers: [SELL] }), { vt, kit, feed, reader });
    await until(vt, () => kit.count('postOffer') >= 1, 'listed');
    kit.failing.add('repriceOffer');
    feed.set({ kucoin: '0.0028772' });
    await says(r1, 'Offer #1 could not be repriced yet (UNAVAILABLE); the bot tries again at its next price step.');
    // The session ends before its next price step: the reprice failed through its end.
    await stop(r1);
    assert.equal(kit.count('repriceOffer'), 1);
    assert.deepEqual([kit.offers[0]!.price, kit.boardPrice.get(1)], ['2993', '2975']);
    kit.failing.delete('repriceOffer');
    kit.failing.add('offers');
    const r2 = start(hosted({ offers: [SELL] }), { vt, kit, feed, reader });
    await walk(vt, 3 * 60_000);
    assert.equal(kit.count('repriceOffer'), 1, 'not sent again: this run does not know that it failed');
    assert.deepEqual(r2.out.lines.filter((l) => l.startsWith('The board\'s list of SOUL offers')), [
      'The board\'s list of SOUL offers could not be read now (UNAVAILABLE): each tracked offer is compared with the price the bot last set for it, and one whose reprice failed in this run is repriced to its price now.'
    ]);
    assert.deepEqual(r2.tracked.at(-1)!.entries[0]!.listed, { id: 1, price: '0.002993' }, 'the price the bot last set');
    // The list answers, and shows the offer at its old price: repriced at the next step.
    kit.failing.delete('offers');
    await says(r2, 'Offer #1 repriced from 0.002975 to 0.002993 mUSDC (SOUL at 0.0028772 USD on kucoin, +4%).');
    assert.equal(kit.boardPrice.has(1), false);
    await stop(r2);
  });

  test('a reprice the board answers CLOSED: recorded closed, and its entry listed afresh at its price now; a record that cannot be closed yet is said once', async () => {
    const r = start(hosted({ offers: [SELL] }), { at: { kucoin: '0.00286' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 1, 'listed');
    r.kit.closed.add(1);
    r.feed.set({ kucoin: '0.0028772' });
    await says(r, 'Offer #1 is closed on the board: the bot lists its entry afresh.');
    await until(r.vt, () => r.kit.count('postOffer') >= 2, 'listed afresh');
    assert.ok(r.out.lines.includes(`Listed offer #2: ${SELL_WORDS}, at 0.002993 mUSDC now.`), r.out.lines.join('\n'));
    assert.deepEqual(r.kit.open().map((o) => o.id), [2]);
    // The cancel that records it closed fails: said once, and its entry is not listed twice meanwhile.
    r.kit.closed.add(2);
    r.kit.failing.add('cancelOffer');
    r.feed.set({ kucoin: '0.00286' });
    const note = 'Offer #2, which the board has closed, could not be recorded as closed yet (the fake board refused the cancel).';
    await says(r, note);
    await walk(r.vt, 180_000);
    assert.equal(r.out.lines.filter((l) => l === note).length, 1);
    assert.equal(r.kit.count('postOffer'), 2);
    await stop(r);
  });

  test('a restart after the limitPrice was raised past the price the board lists the offer at: pulled, and listed again at its price now, held at its new limit', async () => {
    const vt = new VTime();
    const kit = new TrackKit(vt.now);
    await keptOffer(kit, { price: '0.002975' });
    const r = start(hosted({ offers: [{ ...SELL, track: { ...SELL.track, limitPrice: '0.0031' } }] }), { vt, kit, feed: new Feed(vt.now).set({ kucoin: '0.00286' }) });
    await says(r, 'Offer #1 cancelled: its listed price 0.002975 mUSDC is past its limitPrice 0.0031 mUSDC; the bot lists it again at its price now.');
    await until(vt, () => kit.count('postOffer') >= 1, 'listed again');
    assert.equal((kit.args('postOffer')[0] as OfferInput).price, '0.0031');
    assert.ok(r.out.lines.includes('Listed offer #2: sell 200000 SOUL (1000 to 50000 per trade) tracking SOUL on kucoin +4%, never below 0.0031 mUSDC, at 0.0031 mUSDC now.'), r.out.lines.join('\n'));
    await stop(r);
  });

  test('a reprice that fails for the board as a whole ends the step: the next entry is repriced at the next step, not in this one', async () => {
    const r = start(hosted({ offers: [SELL], bids: [BID] }), { at: { kucoin: '0.00286' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 2, 'both listed');
    r.kit.failing.add('repriceOffer');
    r.feed.set({ kucoin: '0.0028772' });
    await says(r, 'Offer #1 could not be repriced yet (UNAVAILABLE); the bot tries again at its next price step.');
    await r.vt.advance(1_000);
    assert.deepEqual(r.kit.args('repriceOffer'), [{ id: 1, price: '0.002993' }], 'the bid waits for the next step');
    r.kit.failing.delete('repriceOffer');
    await until(r.vt, () => r.kit.count('repriceOffer') >= 3, 'both repriced at the next step');
    assert.deepEqual(r.kit.args('repriceOffer').slice(1), [{ id: 1, price: '0.002993' }, { id: 2, price: '0.00279' }]);
    assert.ok(r.out.lines.includes('Offer #1 repriced from 0.002975 to 0.002993 mUSDC (SOUL at 0.0028772 USD on kucoin, +4%).'), r.out.lines.join('\n'));
    await stop(r);
  });
});

// ── 11. The bot never meets its own other side ───────────────────────────────

/** Each entry's price now as raw text, its kind of no price, or null (an entry that tracks none). */
const kinds = (ps: ReadonlyArray<TrackedPrice | null>): Array<string | null> => ps.map((p) => (p === null ? null : 'raw' in p ? String(p.raw) : p.kind));

describe('track: the bot never meets its own other side', () => {
  test('a tracked sell on KuCoin and a tracked bid on CoinGecko whose sources drift apart until the bid would reach the sell: both pulled (their takes held), and both listed again once apart', async () => {
    const r = start(hosted({ offers: [SELL], bids: [{ ...BID, track: { ...BID.track, source: 'coingecko' } }] }), { at: { kucoin: '0.00286', coingecko: '0.00286' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 2, 'both listed');
    // CoinGecko at 0.0031: the bid would be 0.003007, over the sell's 0.002975.
    r.feed.set({ coingecko: '0.0031' });
    await says(r, 'Offer #2 cancelled: its price now would meet this bot\'s own SOUL sell; the bot lists it again once it has a price.');
    await r.vt.advance(1_000);
    assert.ok(r.out.lines.includes('Offer #1 cancelled: its price now would meet this bot\'s own SOUL bid; the bot lists it again once it has a price.'), r.out.lines.join('\n'));
    assert.equal(r.kit.count('repriceOffer'), 0, 'never repriced into its own other side');
    assert.deepEqual(r.tracked.at(-1)!.entries.map((e) => [e.price, e.listed, e.why]), [
      [null, null, 'its price now would meet this bot\'s own SOUL bid'], [null, null, 'its price now would meet this bot\'s own SOUL sell']
    ]);
    const bid = r.kit.offers[1]!;
    assert.equal(await accept(r, takeOf(1, bid, '0.002774'), bid), false);
    assert.ok(r.out.lines.includes('Take #1 on offer #2 waits: its price now would meet this bot\'s own SOUL sell.'), r.out.lines.join('\n'));
    await walk(r.vt, 120_000);
    assert.equal(r.kit.count('postOffer'), 2, 'not listed while they would meet');
    assert.equal(r.out.lines.filter((l) => l.startsWith('Not listing ')).length, 0, 'the reason said once, with the pull');
    r.feed.set({ coingecko: '0.00286' });
    await until(r.vt, () => r.kit.count('postOffer') >= 4, 'both listed again', { stepMs: 10_000 });
    assert.deepEqual(r.kit.args('postOffer').slice(2).map((o) => (o as OfferInput).price), ['0.002975', '0.002774']);
    await stop(r);
  });

  test('a fixed SOUL sell at 0.003 and a tracked bid that rises to it: the bid is pulled, the sell left as it is', async () => {
    const fixed = { symbol: 'SOUL', total: '200000', min: '1000', max: '50000', price: '0.003' };
    const r = start(hosted({ offers: [fixed], bids: [BID] }), { at: { kucoin: '0.00286' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 2, 'both listed');
    // KuCoin at 0.0031: the bid would be 0.003007, over the sell's 0.003.
    r.feed.set({ kucoin: '0.0031' });
    await says(r, 'Offer #2 cancelled: its price now would meet this bot\'s own SOUL sell; the bot lists it again once it has a price.');
    assert.deepEqual(r.kit.args('cancelOffer'), [2]);
    assert.deepEqual(r.kit.open().map((o) => [o.id, o.price]), [[1, '3000']]);
    await walk(r.vt, 120_000);
    assert.equal(r.kit.count('postOffer') + r.kit.count('repriceOffer'), 2);
    await stop(r);
  });

  test('pricesNow: a bid meets a sell at its price or over it (and a sell a bid at its price or under it); the same source on both sides never meets; a following entry and another token are left out', async () => {
    const vt = new VTime();
    const at = async (usd: string, cfg: HostedBotConfig): Promise<Array<string | null>> => {
      const feed = new Feed(vt.now).set({ kucoin: usd });
      const reader = new PriceReader({ fetch: feed.fetch, now: vt.now });
      await reader.look(['kucoin']);
      return kinds(pricesNow(cfg.offers, reader));
    };
    const both = hosted({ offers: [SELL], bids: [BID] });
    for (const usd of ['0.0001', '0.0023', '0.00286', '0.0031', '0.0034', '0.01']) {
      assert.ok((await at(usd, both)).every((k) => k !== 'cross'), usd);
    }
    // A fixed sell at 0.003: a bid at 0.003 meets it (0.0030928 x 0.97 = 0.003000016, down); at 0.002999 it does not.
    const fixedSell = hosted({ offers: [{ symbol: 'SOUL', total: '200000', min: '1000', max: '50000', price: '0.003' }], bids: [BID] });
    assert.deepEqual(await at('0.0030928', fixedSell), [null, 'cross']);
    assert.deepEqual(await at('0.0030927', fixedSell), [null, '2999']);
    // A fixed bid at 0.003: a tracked sell at 0.002975 is under it.
    const fixedBid = hosted({ offers: [SELL], bids: [{ symbol: 'SOUL', total: '200000', min: '1000', max: '50000', price: '0.003' }] });
    assert.deepEqual(await at('0.00286', fixedBid), ['cross', null]);
    assert.deepEqual(await at('0.0029', fixedBid), ['3016', null]);
    // A following sell has no price the bot knows; a TAZ sell at 0.002 is another token.
    const follow = hosted({ offers: [{ symbol: 'SOUL', total: '200000', min: '1000', max: '50000', follow: { offsetBps: 0, limitPrice: '0.002' } }, { symbol: 'TAZ', total: '1000', min: '500', max: '500', price: '0.002' }], bids: [BID] });
    assert.deepEqual(await at('0.00286', follow), [null, null, '2774']);
    // The why of each side.
    const vt2 = new VTime();
    const feed = new Feed(vt2.now).set({ kucoin: '0.00286' });
    const reader = new PriceReader({ fetch: feed.fetch, now: vt2.now });
    await reader.look(['kucoin']);
    assert.deepEqual(pricesNow(fixedBid.offers, reader)[0], { why: 'its price now would meet this bot\'s own SOUL bid', kind: 'cross' });
  });
});

// ── 12. A stop's status, the dry run's sources, a price held at its limit, the guard's reads, the exact edges ──

describe('track: a stop\'s status, the dry run\'s sources and lines, a price held at its limit, the guard\'s reads, the exact 0.5% edges', () => {
  const STOPPED = { offer: SELL_WORDS, price: null, listed: null, why: 'the bot stops: its offers are cancelled' };

  test('a stop: once every offer is cancelled, the host\'s status names no entry as listed or priced; in the session a stop was asked in, and in a session of a bot told to stop', async () => {
    const r = start(hosted({ offers: [SELL] }), { at: { kucoin: '0.00286' } });
    await until(r.vt, () => r.tracked.length >= 2, 'a step with the offer listed');
    assert.deepEqual(r.tracked.at(-1)!.entries[0]!.listed, { id: 1, price: '0.002975' });
    r.kit.failing.add('cancelOffer');
    r.signals.emit('SIGTERM');
    await walk(r.vt, 10_000);
    assert.notDeepEqual(r.tracked.at(-1)!.entries, [STOPPED], 'not while an offer is still open');
    r.kit.failing.delete('cancelOffer');
    assert.equal(await drive(r.vt, r.p), 0);
    assert.deepEqual(r.tracked.at(-1)!.entries, [STOPPED]);
    assert.equal(r.tracked.filter((s) => s.entries[0]!.why === STOPPED.why).length, 1, 'saved once');
    // The session of a bot told to stop before it: no price is read, its offer is cancelled, and the status says so.
    const vt = new VTime();
    const kit = new TrackKit(vt.now);
    await keptOffer(kit, { price: '0.002975' });
    const s = start(hosted({ offers: [SELL] }), { vt, kit, stopping: true, at: { kucoin: '0.00286' } });
    assert.equal(await drive(vt, s.p), 0);
    assert.deepEqual(kit.args('cancelOffer'), [1]);
    assert.deepEqual(s.tracked.map((x) => x.entries), [[STOPPED]]);
    assert.equal(s.feed.calls.length, 0);
  });

  test('a dry run on a reader that read its sources a moment ago (a host\'s shared reader) reads none again: each is shown as kept, with its times; a keyed source says whether the attempt shown was made with its key', async () => {
    const vt = new VTime();
    const feed = new Feed(vt.now).set({ kucoin: '0.00286', coingecko: '0.00287', gate: 'none' });
    let kept: FeedState | null = null;
    const store = { load: () => kept, save: (s: FeedState) => { kept = s; } };
    await new PriceReader({ fetch: feed.fetch, now: vt.now, store }).look(['coingecko', 'kucoin', 'gate']);
    await vt.advance(30_000);
    // The same feed with a CoinGecko key now (on a host: an instance after the key was set).
    const reader = new PriceReader({ fetch: feed.fetch, now: vt.now, store, keys: { coingecko: 'CG-sharedKey123' } });
    const cfg = hosted({ offers: [{ ...SELL, track: { ...SELL.track, source: ['kucoin', 'gate', 'coingecko'] } }] });
    const dry = async (prices: PriceReader): Promise<string[]> => {
      const out = sink();
      await dryRunRest(new TrackKit(vt.now) as unknown as BotKit, cfg, { say: out.out, usdc: 'mUSDC', blocking: [], refused: () => ({ boardWrites: 0, chainSends: 0 }), prices });
      return out.lines;
    };
    const reads = feed.calls.length;
    let lines = await dry(reader);
    assert.equal(feed.calls.length, reads, 'nothing read now: each source is within its pace, or waits after a failure');
    for (const l of [
      `SOUL price from coingecko (key set, not yet read with it): not read now (its next read is due at ${iso(T0 + 300_000)}); kept: 0.00287 USD as of ${iso(T0)}.`,
      `SOUL price from kucoin: not read now (its next read is due at ${iso(T0 + 60_000)}); kept: 0.00286 USD as of ${iso(T0)}.`,
      `SOUL price from gate: not read now (its next read is due at ${iso(T0 + 120_000)}); kept: none since ${iso(T0)}, it does not answer, or not in time (network): if it stays so, leave gate out of track.source.`,
      // Priced from what is kept, as a start would be: the mean of KuCoin and CoinGecko, 0.002865 x 1.04 = 0.0029796, up.
      'Would list: sell 200000 SOUL (1000 to 50000 per trade) tracking the average of SOUL on kucoin, gate and coingecko +4%, never below 0.0025 mUSDC, at 0.00298 mUSDC.'
    ]) assert.ok(lines.includes(l), `${l}\n---\n${lines.join('\n')}`);
    // KuCoin is due a minute after its read: read now, and said as today; the others are still kept.
    await vt.advance(31_000);
    lines = await dry(reader);
    assert.ok(lines.includes(`SOUL price from kucoin: 0.00286 USD as of ${iso(T0 + 61_000)}.`), lines.join('\n'));
    assert.deepEqual([feed.count('kucoin'), feed.count('gate'), feed.count('coingecko')], [2, 1, 1]);
    // Five minutes on: CoinGecko is read, with its key, and says so; Gate's failure is read now.
    await vt.advance(240_000);
    lines = await dry(reader);
    for (const l of [
      `SOUL price from coingecko (with its key): 0.00287 USD as of ${iso(T0 + 301_000)}.`,
      'SOUL price from gate: none now, it does not answer, or not in time (network): if it stays so, leave gate out of track.source.'
    ]) assert.ok(lines.includes(l), `${l}\n---\n${lines.join('\n')}`);
    assert.equal(feed.calls.filter((c) => sourceOf(c.url) === 'coingecko').at(-1)!.headers['x-cg-demo-api-key'], 'CG-sharedKey123');
    // A reader with no key, a second on: "(no key)", and that the kept attempt sent one.
    await vt.advance(1_000);
    lines = await dry(new PriceReader({ fetch: feed.fetch, now: vt.now, store }));
    assert.ok(lines.includes(`SOUL price from coingecko (no key; its last read sent one): not read now (its next read is due at ${iso(T0 + 601_000)}); kept: 0.00287 USD as of ${iso(T0 + 301_000)}.`), lines.join('\n'));
    assert.ok(!lines.join('\n').includes('sharedKey'), 'no key in any line');
  });

  test('a dry run on a shared reader whose look ran out of time before a due source says so, never a time before the look; a keyless 429 kept from before a key was set is not blamed on the key: its next read is made with it', async () => {
    const vt = new VTime();
    const feed = new Feed(vt.now).set({ kucoin: '0.00286', gate: '0.00287', coingecko: '0.00287' });
    let kept: FeedState | null = null;
    const store = { load: () => kept, save: (s: FeedState) => { kept = s; } };
    /** The feed, with each read of `slow` sources taking that long on the clock: a look's 20 s run out. */
    const slowFetch = (slow: Partial<Record<TrackSource, number>>): typeof fetch => (async (input: string | URL | Request, init?: RequestInit) => {
      const s = sourceOf(input instanceof Request ? input.url : String(input));
      if (s && slow[s]) vt.ms += slow[s]!;
      return feed.fetch(input, init);
    }) as typeof fetch;
    const cfg = hosted({ offers: [{ ...SELL, track: { ...SELL.track, source: ['kucoin', 'gate', 'coingecko'] } }] });
    const dry = async (prices: PriceReader): Promise<string[]> => {
      const out = sink();
      await dryRunRest(new TrackKit(vt.now) as unknown as BotKit, cfg, { say: out.out, usdc: 'mUSDC', blocking: [], refused: () => ({ boardWrites: 0, chainSends: 0 }), prices });
      return out.lines.filter((l) => l.startsWith('SOUL price from'));
    };
    await dry(new PriceReader({ fetch: feed.fetch, now: vt.now, store }));
    // Ten minutes on, a new instance: KuCoin and Gate answer in 10 s each, and CoinGecko, due since T0 + 300 s, is not reached.
    await vt.advance(600_000);
    let lines = await dry(new PriceReader({ fetch: slowFetch({ kucoin: 10_000, gate: 10_000 }), now: vt.now, store }));
    assert.deepEqual(lines, [
      `SOUL price from coingecko (no key): not read now (due, but this look had no time left for it); kept: 0.00287 USD as of ${iso(T0)}.`,
      `SOUL price from kucoin: 0.00286 USD as of ${iso(T0 + 610_000)}.`,
      `SOUL price from gate: 0.00287 USD as of ${iso(T0 + 620_000)}.`
    ]);
    assert.equal(feed.count('coingecko'), 1);
    // CoinGecko answers 429 to a keyless read; a new instance has its key now (set after that).
    await vt.advance(60_000);
    feed.set({ coingecko: { status: 429 } });
    await dry(new PriceReader({ fetch: feed.fetch, now: vt.now, store }));
    const failedAt = vt.now();
    await vt.advance(60_000);
    const keyed = (fetch: typeof globalThis.fetch) => new PriceReader({ fetch, now: vt.now, store, keys: { coingecko: 'CG-laterKey456' } });
    feed.set({ coingecko: '0.00288' });
    const limited = `kept: none since ${iso(failedAt)}, it allows no more reads for now, and the bot waits as long as it asks (rate_limited): its next read is made with its key.`;
    lines = await dry(keyed(feed.fetch));
    assert.ok(lines.includes(`SOUL price from coingecko (key set, not yet read with it): not read now (its next read is due at ${iso(failedAt + 600_000)}); ${limited}`), lines.join('\n'));
    // Its wait over, and the look out of time before it: due, with the same words.
    await vt.advance(600_000);
    lines = await dry(keyed(slowFetch({ kucoin: 10_000, gate: 10_000 })));
    assert.ok(lines.includes(`SOUL price from coingecko (key set, not yet read with it): not read now (due, but this look had no time left for it); ${limited}`), lines.join('\n'));
    assert.ok(!lines.join('\n').includes('its key allows no more reads'), lines.join('\n'));
    // A look with the time for it reads it with its key.
    lines = await dry(keyed(feed.fetch));
    assert.ok(lines.includes(`SOUL price from coingecko (with its key): 0.00288 USD as of ${iso(vt.now())}.`), lines.join('\n'));
    assert.equal(feed.calls.filter((c) => sourceOf(c.url) === 'coingecko').at(-1)!.headers['x-cg-demo-api-key'], 'CG-laterKey456');
    assert.ok(!lines.join('\n').includes('laterKey'), 'no key in any line');
  });

  test('the dry run\'s words for a source that takes a key, by whether a key is set now, whether the attempt shown sent one and whether a header can carry the key set now, and what a refusal or a 429 then asks for', async () => {
    const vt = new VTime();
    const cfg = hosted({ offers: [{ ...SELL, track: { ...SELL.track, source: ['kucoin', 'coinmarketcap', 'coingecko'] } }] });
    /** A kept failure of a minute ago, its next read due in ten minutes: a dry run reads neither again. */
    const failed = (kind: 'refused' | 'rate_limited', sent: boolean) => ({ usd: null, at: null, readAt: null, triedAt: T0 - 60_000, nextAt: T0 + 600_000, failures: 1, failing: { kind, since: T0 - 60_000, saidAt: T0 - 60_000 }, keyed: sent });
    /** Keys a header can carry, and keys it cannot (a space in each): those are set, but never sent. */
    const SENDABLE: PriceKeys = { coinmarketcap: 'cmc-key-0123', coingecko: 'CG-key0123' };
    const UNSENDABLE: PriceKeys = { coinmarketcap: 'cmc key 0123', coingecko: 'CG key 0123' };
    const lines = async (keys: PriceKeys | null, sent: boolean): Promise<string[]> => {
      const state: FeedState = { v: 1, sources: { coinmarketcap: failed('refused', sent), coingecko: failed('rate_limited', sent) }, series: {} };
      const reader = new PriceReader({ now: vt.now, store: { load: () => state, save: () => {} }, ...(keys ? { keys } : {}) });
      assert.deepEqual([reader.keySendable('coinmarketcap'), reader.keySendable('coingecko')], keys === SENDABLE ? [true, true] : [false, false]);
      const out = sink();
      await dryRunRest(new TrackKit(vt.now) as unknown as BotKit, cfg, { say: out.out, usdc: 'mUSDC', blocking: [], refused: () => ({ boardWrites: 0, chainSends: 0 }), prices: reader });
      return out.lines.filter((l) => /^SOUL price from coin(marketcap|gecko)/.test(l));
    };
    const kept = `not read now (its next read is due at ${iso(T0 + 600_000)}); kept: none since ${iso(T0 - 60_000)}`;
    const refused = (s: string, words: string) => `SOUL price from coinmarketcap${s}: ${kept}, it refuses the bot's reads (the key, or reads from this address) (refused)${words}.`;
    const limited = (s: string, words: string) => `SOUL price from coingecko${s}: ${kept}, it allows no more reads for now, and the bot waits as long as it asks (rate_limited)${words}.`;
    assert.deepEqual(await lines(SENDABLE, true), [
      refused(' (with its key)', ': check its key, or leave coinmarketcap out of track.source'),
      limited(' (with its key)', ': its key allows no more reads for now; if it stays so, leave coingecko out of track.source')
    ]);
    // A key set since the attempt shown, which sent none (a refusal or a 429 of a read without a key, from before the key
    // was set): no read has sent it yet, so neither is blamed on it; its next read is made with it.
    assert.deepEqual(await lines(SENDABLE, false), [
      refused(' (key set, not yet read with it)', ': its next read is made with its key'),
      limited(' (key set, not yet read with it)', ': its next read is made with its key')
    ]);
    // A key set now that a header cannot carry is never sent (its next read is refused at once, with no request): check it.
    assert.deepEqual(await lines(UNSENDABLE, false), [
      refused(' (key set, not yet read with it)', ': check its key, or leave coinmarketcap out of track.source'),
      limited(' (key set, not yet read with it)', ': check its key, or leave coingecko out of track.source')
    ]);
    // The key was taken away since the attempt shown.
    assert.deepEqual(await lines(null, true), [
      refused(' (no key; its last read sent one)', ': its next read is made without a key'),
      limited(' (no key; its last read sent one)', ': its next read is made without a key')
    ]);
    const setKey = (s: string) => `: set a key for it (keyless reads from an address that many share, such as a cloud's, run out soon), or leave ${s} out of track.source`;
    assert.deepEqual(await lines(null, false), [refused(' (no key)', setKey('coinmarketcap')), limited(' (no key)', setKey('coingecko'))]);
  });

  test('a refusal of a read without a key, kept from before a key was set, is not blamed on the key: with the look out of time before that source, its next read is made with the key; the next look reads it with the key', async () => {
    const vt = new VTime();
    const feed = new Feed(vt.now).set({ kucoin: '0.00286', gate: '0.00287', coinmarketcap: { status: 403 } });
    let kept: FeedState | null = null;
    const store = { load: () => kept, save: (s: FeedState) => { kept = s; } };
    /** The feed, with each read of KuCoin and Gate taking 10 s on the clock: a look's 20 s run out before CoinMarketCap. */
    const slowFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const s = sourceOf(input instanceof Request ? input.url : String(input));
      if (s === 'kucoin' || s === 'gate') vt.ms += 10_000;
      return feed.fetch(input, init);
    }) as typeof fetch;
    const cfg = hosted({ offers: [{ ...SELL, track: { ...SELL.track, source: ['kucoin', 'gate', 'coinmarketcap'] } }] });
    const dry = async (prices: PriceReader): Promise<string[]> => {
      const out = sink();
      await dryRunRest(new TrackKit(vt.now) as unknown as BotKit, cfg, { say: out.out, usdc: 'mUSDC', blocking: [], refused: () => ({ boardWrites: 0, chainSends: 0 }), prices });
      return out.lines.filter((l) => l.startsWith('SOUL price from coinmarketcap'));
    };
    const refusal = 'it refuses the bot\'s reads (the key, or reads from this address) (refused)';
    // CoinMarketCap refuses a read without a key.
    assert.deepEqual(await dry(new PriceReader({ fetch: feed.fetch, now: vt.now, store })), [
      `SOUL price from coinmarketcap (no key): none now, ${refusal}: set a key for it (keyless reads from an address that many share, such as a cloud's, run out soon), or leave coinmarketcap out of track.source.`
    ]);
    const refusedAt = vt.now();
    // Its key is set (on a host: a new instance), and its wait after the refusal is over; the look has no time left for it.
    const keyed = (fetch: typeof globalThis.fetch) => new PriceReader({ fetch, now: vt.now, store, keys: { coinmarketcap: 'cmc-laterKey789' } });
    feed.set({ coinmarketcap: '0.00288' });
    await vt.advance(600_000);
    assert.deepEqual(await dry(keyed(slowFetch)), [
      `SOUL price from coinmarketcap (key set, not yet read with it): not read now (due, but this look had no time left for it); kept: none since ${iso(refusedAt)}, ${refusal}: its next read is made with its key.`
    ]);
    assert.equal(feed.count('coinmarketcap'), 1, 'one read in all, without a key');
    // A look with the time for it reads it with its key.
    const lines = await dry(keyed(feed.fetch));
    assert.deepEqual(lines, [`SOUL price from coinmarketcap (with its key): 0.00288 USD as of ${iso(vt.now())}.`]);
    const last = feed.calls.filter((c) => sourceOf(c.url) === 'coinmarketcap').at(-1)!;
    assert.deepEqual([last.url, last.headers['x-cmc_pro_api_key']], [CMC_KEYED, 'cmc-laterKey789']);
    assert.ok(!lines.join('\n').includes('laterKey'), 'no key in any line');
  });

  test('the dry run\'s closing line, when no entry that tracks a price has one now, names the cause: their sources; the rule that the bot never meets its own other side; or else the reasons said above', async () => {
    const vt = new VTime();
    const closing = async (cfg: HostedBotConfig, at: Partial<Record<TrackSource, Answer | string>>): Promise<string[]> => {
      const feed = new Feed(vt.now).set(at);
      const out = sink();
      await dryRunRest(new TrackKit(vt.now) as unknown as BotKit, cfg, { say: out.out, usdc: 'mUSDC', blocking: [], refused: () => ({ boardWrites: 0, chainSends: 0 }), prices: new PriceReader({ fetch: feed.fetch, now: vt.now }) });
      return out.lines.filter((l) => l.startsWith('No entry that tracks a price'));
    };
    const head = 'No entry that tracks a price could be priced now: a start would list none of them';
    const fixedSell = { symbol: 'SOUL', total: '200000', min: '1000', max: '50000', price: '0.003' };
    // KuCoin gives a fresh 0.0031, and the bid would meet the fixed sell at 0.003.
    assert.deepEqual(await closing(hosted({ offers: [fixedSell], bids: [BID] }), { kucoin: '0.0031' }), [`${head} while their prices now would meet this bot's own other side of SOUL.`]);
    // A tracked sell and a tracked bid that meet each other.
    assert.deepEqual(await closing(hosted({ offers: [SELL], bids: [{ ...BID, track: { ...BID.track, source: 'coingecko' } }] }), { kucoin: '0.00286', coingecko: '0.0031' }), [`${head} while their prices now would meet this bot's own other side of SOUL.`]);
    // Sources more than 5% apart; or one entry that meets the other side beside one whose source does not answer: the reasons above.
    assert.deepEqual(await closing(hosted({ offers: [{ ...SELL, track: { ...SELL.track, source: ['kucoin', 'gate'] } }] }), { kucoin: '0.00286', gate: '0.0031' }), [`${head} until each has a price now (the reasons are above).`]);
    assert.deepEqual(await closing(hosted({ offers: [fixedSell, { ...SELL, track: { ...SELL.track, source: 'gate' } }], bids: [BID] }), { kucoin: '0.0031', gate: 'none' }), [`${head} until each has a price now (the reasons are above).`]);
    // The sources alone (a fresh exchange missing): as before.
    assert.deepEqual(await closing(hosted({ offers: [{ ...SELL, track: { ...SELL.track, source: ['coinpaprika', 'coingecko', 'kucoin'] } }] }), { coinpaprika: '0.00286', coingecko: '0.00287', kucoin: 'none' }), [`${head} until their sources give a fresh SOUL price.`]);
    assert.deepEqual(await closing(hosted({ offers: [SELL] }), { kucoin: '0.00286' }), [], 'priced: no closing line');
  });

  test('the dry run\'s lines for a kept offer of a tracked entry: kept within 0.5%, cancelled past its limit or with a long price history (and the entry listed afresh), and with sizeFromBalances', async () => {
    const vt = new VTime();
    const run = async (o: { price: string; history?: number; bid?: string; cfg?: HostedBotConfig }): Promise<string[]> => {
      const kit = new TrackKit(vt.now);
      await keptOffer(kit, { price: o.price });
      if (o.history) kit.offers[0]!.priceHistory = Array.from({ length: o.history }, (_, i) => ({ price: '2975', at: T0 - 1_000_000 + i }));
      if (o.bid) await keptOffer(kit, { side: 'buy', price: o.bid });
      const out = sink();
      const feed = new Feed(vt.now).set({ kucoin: '0.00286' });
      assert.equal(await dryRunRest(kit as unknown as BotKit, o.cfg ?? hosted({ offers: [SELL] }), { say: out.out, usdc: 'mUSDC', blocking: [], refused: () => ({ boardWrites: 0, chainSends: 0 }), prices: new PriceReader({ fetch: feed.fetch, now: vt.now }) }), 0);
      assert.deepEqual(kit.calls.map((c) => c.fn).filter((fn) => fn !== 'board.offers'), [], 'nothing sent');
      return out.lines;
    };
    const has = (lines: string[], l: string) => assert.ok(lines.includes(l), `${l}\n---\n${lines.join('\n')}`);
    has(await run({ price: '0.00297' }), `Would keep offer #1 listed at 0.00297 mUSDC: ${SELL_WORDS}.`);
    const past = await run({ price: '0.0024' });
    has(past, 'Would cancel offer #1: its listed price 0.0024 mUSDC is past its limitPrice 0.0025 mUSDC.');
    has(past, `Would list: ${SELL_WORDS}, at 0.002975 mUSDC.`);
    const long = await run({ price: '0.002975', history: RELIST_AFTER });
    has(long, `Would cancel offer #1 to list it afresh: its price history holds ${RELIST_AFTER} prices (a start does so once no take waits on it).`);
    has(long, `Would list: ${SELL_WORDS}, at 0.002975 mUSDC.`);
    // With sizeFromBalances: the kept sell stays, the kept bid is repriced in place (its sizes are its entry's).
    const sized = await run({ price: '0.002975', bid: '0.0027', cfg: hosted({ offers: [SELL], bids: [BID], sizeFromBalances: true, holdBack: { SOUL: '0' } }) });
    for (const l of [
      'Sizes its offers from the balances, looking every 3600 s: each offer lists what the bot holds (a buy offer: what its mUSDC covers), at most its total.',
      `Tracked: ${SELL_WORDS}: SOUL at 0.00286 USD on kucoin, so 0.002975 mUSDC now; its limitPrice is 12.6% under SOUL's price.`,
      `Would keep offer #1 listed at 0.002975 mUSDC: ${SELL_WORDS}.`,
      'Would reprice offer #2 from 0.0027 to 0.002774 mUSDC.'
    ]) has(sized, l);
    assert.ok(!sized.some((l) => l.startsWith('Would list') || l.startsWith('Would cancel')), sized.join('\n'));
  });

  test('a dry run whose board gets no answer: one sentence, the board reads after it not sent; the price sources are still read, and a kept offer is compared with the price the bot last set', async () => {
    const vt = new VTime();
    const run = async (down: boolean): Promise<{ lines: string[]; asked: string[] }> => {
      const kit = new TrackKit(vt.now);
      await keptOffer(kit, { price: '0.00297' });
      // The board lists it past its limitPrice: a dry run that reads the board's list cancels it.
      kit.boardPrice.set(1, '2400');
      const asked: string[] = [];
      const offers = kit.board.offers;
      kit.board.offers = async (q, o) => {
        asked.push('offers');
        if (down) throw new BoardError('NETWORK', 0, true, null, null, 'Could not reach the board (ENOTFOUND: getaddrinfo ENOTFOUND apiops.saturnx.cc)', 'ENOTFOUND: getaddrinfo ENOTFOUND apiops.saturnx.cc', 'connect');
        return offers(q, o);
      };
      kit.board.recent = async () => { asked.push('recent'); return { trades: [], next: null }; };
      kit.board.reference = async () => { asked.push('reference'); throw new Error('no reference on the fake kit'); };
      const feed = new Feed(vt.now).set({ kucoin: '0.00286' });
      const out = sink();
      assert.equal(await dryRunRest(kit as unknown as BotKit, hosted({ offers: [SELL] }), { say: out.out, usdc: 'mUSDC', blocking: [], refused: () => ({ boardWrites: 0, chainSends: 0 }), prices: new PriceReader({ fetch: feed.fetch, now: vt.now }) }), 0);
      assert.deepEqual(kit.calls.map((c) => c.fn).filter((fn) => fn !== 'board.offers'), [], 'nothing sent');
      return { lines: out.lines, asked };
    };
    const has = (lines: string[], l: string) => assert.ok(lines.includes(l), `${l}\n---\n${lines.join('\n')}`);
    const tracked = `Tracked: ${SELL_WORDS}: SOUL at 0.00286 USD on kucoin, so 0.002975 mUSDC now; its limitPrice is 12.6% under SOUL's price.`;
    // The board answers: every board read is sent, and the kept offer is judged by the board's price for it.
    const up = await run(false);
    assert.deepEqual(up.asked, ['offers', 'recent', 'reference']);
    has(up.lines, tracked);
    has(up.lines, 'Would cancel offer #1: its listed price 0.0024 mUSDC is past its limitPrice 0.0025 mUSDC.');
    // The board gets no answer: one sentence with its address and why, no feed or reference price asked; the sources still read.
    const gone = await run(true);
    assert.deepEqual(gone.asked, ['offers'], 'the board reads after the one that got no answer are not sent');
    assert.deepEqual(gone.lines.filter((l) => l.startsWith('Board:')), [
      'Board: This machine cannot reach the board at https://apiops.saturnx.cc (ENOTFOUND: getaddrinfo ENOTFOUND apiops.saturnx.cc): check its internet connection, and if it reaches the internet only through a proxy, see "Behind a proxy" in README.md.'
    ]);
    has(gone.lines, tracked);
    has(gone.lines, `Would keep offer #1 listed at 0.00297 mUSDC: ${SELL_WORDS}.`);
    assert.ok(!gone.lines.some((l) => l.startsWith('Would cancel')), gone.lines.join('\n'));
  });

  test('a price held at its limitPrice: a sell whose price now is under its limit is listed at the limit, the dry run says so, and a take at the limit is accepted', async () => {
    const r = start(hosted({ offers: [SELL] }), { at: { kucoin: '0.0023' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 1, 'listed');
    assert.equal((r.kit.args('postOffer')[0] as OfferInput).price, '0.0025');
    assert.ok(r.out.lines.includes(`Listed offer #1: ${SELL_WORDS}, at 0.0025 mUSDC now.`), r.out.lines.join('\n'));
    await walk(r.vt, 10_000);
    const offer = r.kit.offers[0]!;
    const t = takeOf(1, offer, '0.0025');
    const mark = triedAt(r, 'kucoin');
    assert.equal(await accept(r, t, offer), false);
    await readSince(r, ['kucoin'], mark, 'the read for the take');
    assert.equal(await accept(r, t, offer), true, 'at its limit, its price now');
    assert.equal(await accept(r, takeOf(2, offer, '0.0024'), offer), false, 'under its limit');
    await stop(r);
    const vt = new VTime();
    const feed = new Feed(vt.now).set({ kucoin: '0.0023' });
    const out = sink();
    await dryRunRest(new TrackKit(vt.now) as unknown as BotKit, hosted({ offers: [SELL] }), { say: out.out, usdc: 'mUSDC', blocking: [], refused: () => ({ boardWrites: 0, chainSends: 0 }), prices: new PriceReader({ fetch: feed.fetch, now: vt.now }) });
    for (const l of [
      `Tracked: ${SELL_WORDS}: SOUL at 0.0023 USD on kucoin, so 0.0025 mUSDC now (held at its limitPrice); its limitPrice is 8.7% over SOUL's price.`,
      `Would list: ${SELL_WORDS}, at 0.0025 mUSDC.`
    ]) assert.ok(out.lines.includes(l), `${l}\n---\n${out.lines.join('\n')}`);
  });

  test('the guard\'s read after a take: when it fails the take stays held, and it is read again; with two exchanges the guard asks for both, and accepts once they are read', async () => {
    const r = start(hosted({ offers: [SELL] }), { at: { kucoin: '0.00286' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 1, 'listed');
    await walk(r.vt, 20_000);
    const offer = r.kit.offers[0]!;
    const t = takeOf(1, offer, '0.002975');
    r.feed.set({ kucoin: 'none' });
    const mark = triedAt(r, 'kucoin');
    assert.equal(await accept(r, t, offer), false);
    await readSince(r, ['kucoin'], mark, 'the read for the take');
    assert.ok(r.out.lines.includes('No SOUL price from kucoin now: it does not answer, or not in time (network).'), r.out.lines.join('\n'));
    assert.equal(await accept(r, t, offer), false, 'the read after it failed: still held');
    assert.ok(r.out.lines.includes('Take #1 on offer #1 waits: a price from kucoin read after it came (the bot reads it now).'), r.out.lines.join('\n'));
    r.feed.set({ kucoin: '0.00286' });
    await readSince(r, ['kucoin'], triedAt(r, 'kucoin'), 'read again for it');
    assert.equal(await accept(r, t, offer), true);
    assert.equal(r.kit.count('cancelOffer'), 0);
    await stop(r);
    const two = start(hosted({ offers: [{ ...SELL, track: { ...SELL.track, source: ['kucoin', 'gate'] } }] }), { at: { kucoin: '0.00286', gate: '0.00286' } });
    await until(two.vt, () => two.kit.count('postOffer') >= 1, 'listed');
    await walk(two.vt, 20_000);
    const o2 = two.kit.offers[0]!;
    const t2 = takeOf(1, o2, '0.002975');
    const mark2 = Math.max(triedAt(two, 'kucoin'), triedAt(two, 'gate'));
    assert.equal(await accept(two, t2, o2), false);
    assert.ok(two.out.lines.includes('Take #1 on offer #1 waits: a price from kucoin and gate read after it came (the bot reads them now).'), two.out.lines.join('\n'));
    await readSince(two, ['kucoin', 'gate'], mark2, 'both read for it');
    assert.equal(await accept(two, t2, o2), true);
    await stop(two);
  });

  test('the exact 0.5% edges: a take exactly 0.5% worse than the price now is accepted, one unit more is held; a move of exactly 0.5% is repriced, one unit less is not', async () => {
    const flat = (w: typeof SELL | typeof BID) => ({ ...w, track: { ...w.track, marginPct: 0 } });
    const r = start(hosted({ offers: [flat(SELL)] }), { at: { kucoin: '0.003' } });
    await until(r.vt, () => r.kit.count('postOffer') >= 1, 'listed');
    assert.equal((r.kit.args('postOffer')[0] as OfferInput).price, '0.003');
    await walk(r.vt, 20_000);
    const offer = r.kit.offers[0]!;
    const edge = takeOf(1, offer, '0.002985'), past = takeOf(2, offer, '0.002984');
    const mark = triedAt(r, 'kucoin');
    assert.deepEqual([await accept(r, edge, offer), await accept(r, past, offer)], [false, false]);
    await readSince(r, ['kucoin'], mark, 'the read for the takes');
    assert.equal(await accept(r, edge, offer), true, '0.002985: exactly 0.5% under 0.003');
    assert.equal(await accept(r, past, offer), false);
    assert.ok(r.out.lines.includes('Take #2 on offer #1 waits: its price 0.002984 mUSDC is more than 0.5% under the offer\'s price now.'), r.out.lines.join('\n'));
    // 0.003014 is 0.467% from 0.003: left as listed. 0.003015 is exactly 0.5%: repriced.
    r.feed.set({ kucoin: '0.003014' });
    await readSince(r, ['kucoin'], triedAt(r, 'kucoin'), 'a read at 0.003014');
    await r.vt.advance(1_000);
    assert.equal(r.reader.state('kucoin')!.usd, '3014000000');
    assert.equal(r.kit.count('repriceOffer'), 0);
    r.feed.set({ kucoin: '0.003015' });
    await says(r, 'Offer #1 repriced from 0.003 to 0.003015 mUSDC (SOUL at 0.003015 USD on kucoin, +0%).');
    await stop(r);
    // A bid, on its own (a bid and a sell at the same price would meet): a take exactly 0.5% over is accepted.
    const b = start(hosted({ bids: [flat(BID)] }), { at: { kucoin: '0.003' } });
    await until(b.vt, () => b.kit.count('postOffer') >= 1, 'listed');
    await walk(b.vt, 20_000);
    const bid = b.kit.offers[0]!;
    const over = takeOf(1, bid, '0.003015'), beyond = takeOf(2, bid, '0.003016');
    const bidMark = triedAt(b, 'kucoin');
    assert.deepEqual([await accept(b, over, bid), await accept(b, beyond, bid)], [false, false]);
    await readSince(b, ['kucoin'], bidMark, 'the read for the takes');
    assert.equal(await accept(b, over, bid), true, '0.003015: exactly 0.5% over 0.003');
    assert.equal(await accept(b, beyond, bid), false);
    await stop(b);
  });
});

// ── 7. Configs without `track` ───────────────────────────────────────────────

describe('track: a config that changes while the bot runs', () => {
  /** A feed the test hands newer configs to: the run takes each at once. */
  function liveFeed(vt: VTime) {
    let next: HostedBotConfig | null = null;
    let wake: () => void = () => assert.fail('the run has not asked to be woken');
    const config: ConfigFeed = { woken: (w) => { wake = w; }, next: () => { const c = next; next = null; return c; } };
    return { config, give: async (c: HostedBotConfig) => { next = c; wake(); await vt.advance(0); } };
  }
  const TAZ = { symbol: 'TAZ', total: '30', min: '1', max: '5', price: '1.08' };
  const sends = (kit: TrackKit, from = 0) => kit.calls.slice(from).filter((c) => ['postOffer', 'cancelOffer', 'repriceOffer'].includes(c.fn))
    .map((c) => `${c.fn} ${c.fn === 'cancelOffer' ? String(c.arg) : `${(c.arg as { id?: number }).id ?? (c.arg as OfferInput).symbol} ${(c.arg as { price: string }).price}`}`);

  test('another margin: the tracked offer is repriced by the price step, never cancelled; a fixed entry beside it gets its new price in the same turn, and each take keeps its own rule', async () => {
    const vt = new VTime();
    const live = liveFeed(vt);
    const r = start(hosted({ offers: [SELL, TAZ] }), { vt, at: { kucoin: '0.00286' }, config: live.config });
    await until(vt, () => r.kit.count('postOffer') >= 2, 'both listed');
    await walk(vt, 30_000);
    const n = r.kit.calls.length;
    await live.give(hosted({ offers: [sellRung(6), { ...TAZ, price: '1.12' }] }));
    await walk(vt, 2_000);
    // 0.00286 x 1.06 = 0.0030316, rounded up.
    assert.deepEqual(sends(r.kit, n), ['repriceOffer 1 0.003032', 'repriceOffer 2 1.12'], r.out.lines.join('\n'));
    assert.ok(r.out.lines.includes('Offer #1 repriced from 0.002975 to 0.003032 mUSDC (SOUL at 0.00286 USD on kucoin, +6%).'), r.out.lines.join('\n'));
    assert.ok(r.out.lines.includes('Offer #2 repriced from 1.08 to 1.12 mUSDC.'), r.out.lines.join('\n'));
    // The tracked offer's take: by the market's price, as ever, whenever it was made. The fixed one's: by when it was made.
    const changed = recordOf(r, 2).priceHistory.at(-1)!.at;
    const made = (id: number, offer: number, price: string, at: number) => ({ ...takeOf(id, recordOf(r, offer), price), createdAt: Math.floor(at / 1000) }) as Trade;
    assert.ok((await askEvery(r, made(1, 1, '0.002975', changed - 10_000), () => recordOf(r, 1), 20_000)).every((yes) => !yes), 'under the tracked price now');
    assert.ok(r.out.lines.includes('Take #1 on offer #1 waits: its price 0.002975 mUSDC is more than 0.5% under the offer\'s price now.'), r.out.lines.join('\n'));
    assert.equal(await accept(r, made(2, 2, '1.08', changed - 10_000), recordOf(r, 2)), true);
    assert.equal(await accept(r, made(3, 2, '1.08', changed + 60_000), recordOf(r, 2)), false);
    assert.deepEqual((await askEvery(r, made(4, 1, '0.003032', vt.now()), () => recordOf(r, 1), 30_000)).at(-1), true, 'at the tracked price now');
    await stop(r);
  });

  test('entries that change places, come and go: each tracked offer stays its entry\'s, one whose entry is gone is cancelled and its takes held, and one that comes is listed at its price now', async () => {
    const vt = new VTime();
    const live = liveFeed(vt);
    const r = start(hosted({ offers: [sellRung(4), sellRung(8)] }), { vt, at: { kucoin: '0.00286' }, config: live.config });
    await until(vt, () => r.kit.count('postOffer') >= 2, 'both listed');
    await walk(vt, 30_000);
    let n = r.kit.calls.length;
    // The same two rungs, the other way round: nothing to do.
    await live.give(hosted({ offers: [sellRung(8), sellRung(4)] }));
    await walk(vt, 90_000);
    assert.deepEqual(sends(r.kit, n), [], r.out.lines.join('\n'));
    // The 4% rung goes, and a bid comes.
    n = r.kit.calls.length;
    await live.give(hosted({ offers: [sellRung(8)], bids: [BID] }));
    await walk(vt, 2_000);
    assert.deepEqual(sends(r.kit, n), ['cancelOffer 1', 'postOffer SOUL 0.002774']);
    assert.equal(await accept(r, takeOf(9, recordOf(r, 1), '0.002975'), recordOf(r, 1)), false, 'a take that waited on the offer that went');
    // Without any tracked entry: the run goes on, with the fixed one, and reads no source for it.
    n = r.kit.calls.length;
    const reads = r.feed.calls.length;
    await live.give(hosted({ offers: [TAZ] }));
    await walk(vt, 180_000);
    assert.deepEqual(sends(r.kit, n), ['cancelOffer 2', 'cancelOffer 3', 'postOffer TAZ 1.08']);
    assert.equal(r.feed.calls.length, reads);
    // And back: listed at its price now.
    n = r.kit.calls.length;
    r.feed.set({ kucoin: '0.0029' });
    await live.give(hosted({ offers: [TAZ, SELL] }));
    await walk(vt, 2_000);
    assert.deepEqual(sends(r.kit, n), ['postOffer SOUL 0.003016']);
    await stop(r);
  });

  test('an entry that tracked a price gets a fixed one: its offer is repriced in place, and a take at a tracked price from before is accepted only when it was made before', async () => {
    const vt = new VTime();
    const live = liveFeed(vt);
    const r = start(hosted({ offers: [SELL] }), { vt, at: { kucoin: '0.00286' }, config: live.config });
    await until(vt, () => r.kit.count('postOffer') >= 1, 'listed');
    await walk(vt, 30_000);
    const n = r.kit.calls.length;
    await live.give(hosted({ offers: [{ ...FIXED_30, price: '0.0032' }] }));
    await walk(vt, 2_000);
    assert.deepEqual(sends(r.kit, n), ['repriceOffer 1 0.0032'], r.out.lines.join('\n'));
    const changed = recordOf(r, 1).priceHistory.at(-1)!.at;
    const made = (id: number, price: string, at: number) => ({ ...takeOf(id, recordOf(r, 1), price), createdAt: Math.floor(at / 1000) }) as Trade;
    assert.equal(await accept(r, made(1, '0.002975', changed - 5_000), recordOf(r, 1)), true);
    assert.equal(await accept(r, made(2, '0.002975', changed + 60_000), recordOf(r, 1)), false);
    assert.equal(await accept(r, made(3, '0.0032', changed + 60_000), recordOf(r, 1)), true);
    await stop(r);
  });

  test('a fixed SOUL sell raised while a tracked bid rises to its old price: the bid waits until the board has the sell\'s new price, so the two never meet there', async () => {
    const fixed = (price: string) => ({ ...FIXED_30, price });
    const BID_1 = { ...BID, track: { ...BID.track, marginPct: 1, limitPrice: '0.0040' } };
    for (const list of ['read', 'not read'] as const) {
      const vt = new VTime();
      const live = liveFeed(vt);
      const r = start(hosted({ offers: [fixed('0.00290')], bids: [BID_1] }), { vt, at: { kucoin: '0.00286' }, config: live.config });
      await until(vt, () => r.kit.count('postOffer') >= 2, 'both listed');
      await walk(vt, 75_000);
      const onBoard = (id: number) => BigInt(r.kit.boardPrice.get(id) ?? r.kit.offers[id - 1]!.price);
      assert.deepEqual([onBoard(1), onBoard(2)], [2900n, 2831n]);
      // SOUL rises 3.5%, and the owner raises the sell with it: the bid's price now is over the sell's old one, and under its new one.
      r.kit.stuck.add(1);
      if (list === 'not read') r.kit.failing.add('offers');
      const n = r.kit.calls.length;
      r.feed.set({ kucoin: '0.00296' });
      await live.give(hosted({ offers: [fixed('0.00300')], bids: [BID_1] }));
      for (let s = 0; s < 200; s++) {
        await walk(vt, 1_000);
        assert.ok(onBoard(2) < onBoard(1), `the board's list ${list}, ${s} s: the bid at ${onBoard(2)}, the sell at ${onBoard(1)}`);
      }
      assert.equal(onBoard(2), 2831n);
      const waits = 'Offer #2 is not repriced to 0.00293 mUSDC yet: on the board it could meet this bot\'s own offer #1. The bot looks again at its next price step.';
      assert.equal(r.out.lines.filter((l) => l === waits).length, 1, r.out.lines.join('\n'));
      r.kit.stuck.clear();
      r.kit.failing.clear();
      await until(vt, () => onBoard(2) === 2930n, 'the bid at its price now', { stepMs: 1_000 });
      assert.equal(onBoard(1), 3000n);
      assert.deepEqual(sends(r.kit, n).slice(-2), ['repriceOffer 1 0.00300', 'repriceOffer 2 0.00293'], 'the sell first');
      await stop(r);
    }
  });

  test('a fixed SOUL price that comes to stand at or past a tracked offer of the other side, which would not move 0.5% by itself: that offer is repriced in the same turn, first; until it is, no take on it is accepted; the dry run says the same', async () => {
    const fixed = (price: string) => ({ ...FIXED_30, price });
    const tight = (e: typeof SELL, limitPrice: string) => ({ ...e, track: { ...e.track, marginPct: 1, limitPrice } });
    const BID_1 = tight(BID, '0.0040'), SELL_1 = tight(SELL, '0.0020');
    for (const c of [
      { first: { offers: [fixed('0.00290')], bids: [BID_1] }, then: { offers: [fixed('0.002825')], bids: [BID_1] }, kucoin: '0.00285', fixed: 1, tracked: 2, listed: '0.002831', moves: ['repriceOffer 2 0.002821', 'repriceOffer 1 0.002825'], other: 'sell' },
      { first: { offers: [SELL_1], bids: [fixed('0.00280')] }, then: { offers: [SELL_1], bids: [fixed('0.002895')] }, kucoin: '0.00287', fixed: 2, tracked: 1, listed: '0.002889', moves: ['repriceOffer 1 0.002899', 'repriceOffer 2 0.002895'], other: 'bid' }
    ]) {
      for (const fails of [false, true]) {
        const vt = new VTime();
        const live = liveFeed(vt);
        const r = start(hosted(c.first), { vt, at: { kucoin: '0.00286' }, config: live.config });
        await until(vt, () => r.kit.count('postOffer') >= 2, 'both listed');
        await walk(vt, 75_000);
        const onBoard = (id: number) => BigInt(r.kit.boardPrice.get(id) ?? r.kit.offers[id - 1]!.price);
        assert.equal(onBoard(c.tracked), usdcToRaw(c.listed));
        // SOUL moves a little, by less than what moves the tracked offer; the bot has read that before the change.
        const mark = triedAt(r, 'kucoin');
        r.feed.set({ kucoin: c.kucoin });
        await readSince(r, ['kucoin'], mark);
        await walk(vt, 5_000);
        const n = r.kit.calls.length;
        assert.equal(onBoard(c.tracked), usdcToRaw(c.listed), 'within 0.5%: not repriced for that');
        if (fails) r.kit.stuck.add(c.tracked);
        await live.give(hosted(c.then));
        if (!fails) {
          await walk(vt, 2_000);
          assert.deepEqual(sends(r.kit, n), c.moves, r.out.lines.join('\n'));
        } else {
          const asked = await askEvery(r, takeOf(5, recordOf(r, c.tracked), c.listed), () => recordOf(r, c.tracked), 110_000);
          assert.ok(asked.every((yes) => !yes), r.out.lines.join('\n'));
          const why = `Take #5 on offer #${c.tracked} waits: its price ${c.listed} mUSDC would meet this bot's own SOUL ${c.other}.`;
          assert.ok(r.out.lines.includes(why), r.out.lines.join('\n'));
          r.kit.stuck.clear();
          await until(vt, () => r.kit.boardPrice.size === 0, 'both at their prices', { stepMs: 1_000 });
        }
        assert.ok(onBoard(c.tracked) !== usdcToRaw(c.listed));
        await stop(r);
      }
      // The dry run of the stopped bot, with the new price in its config.
      const vt = new VTime();
      const kit = new TrackKit(vt.now);
      for (const [side, list] of [['sell', c.first.offers], ['buy', c.first.bids]] as const) {
        const w = list[0]!;
        await keptOffer(kit, { side, price: 'price' in w ? w.price : c.listed });
      }
      const out = sink();
      const reader = new PriceReader({ fetch: new Feed(vt.now).set({ kucoin: c.kucoin }).fetch, now: vt.now });
      await dryRunRest(kit as unknown as BotKit, hosted(c.then), { say: out.out, usdc: 'mUSDC', blocking: [], refused: () => ({ boardWrites: 0, chainSends: 0 }), prices: reader });
      assert.ok(out.lines.includes(`Would reprice offer #${c.tracked} from ${c.listed} to ${c.moves[0]!.split(' ').at(-1)} mUSDC.`), out.lines.join('\n'));
    }
  });

  test('a start with another price for a fixed entry, while the price sources do not answer yet: run() starts first, and no take made from then on at the old price is accepted where that is worse for the bot', async () => {
    for (const [price, late] of [['1.20', false], ['1.00', true]] as const) {
      const vt = new VTime();
      const kit = new TrackKit(vt.now);
      const old = await keptOffer(kit, { symbol: 'TAZ', total: '30', min: '1', max: '5', price: '1.08' });
      // Three hours later, with a new price in the config: the board still lists the old one until it is told.
      await vt.advance(3 * 3600_000);
      const feed = new Feed(vt.now).set({ kucoin: '0.00286' });
      let release!: () => void;
      feed.hold = new Promise<void>((done) => { release = done; });
      const began = vt.now();
      const r = start(hosted({ offers: [{ ...TAZ, price }, SELL] }), { vt, kit, feed });
      await settleUntil(() => kit.count('run') === 1, 'run()');
      const made = (id: number, s: number) => ({ ...takeOf(id, old, '1.08'), createdAt: Math.floor(began / 1000) + s }) as Trade;
      for (const s of [1, 5]) {
        await walk(vt, began + s * 1000 - vt.now());
        assert.equal(await accept(r, made(s, s), recordOf(r, 1)), late, `at ${price}, made ${s} s after the start`);
      }
      assert.equal(await accept(r, made(9, -3), recordOf(r, 1)), true, 'made before the start');
      assert.equal(kit.boardPrice.get(1), '1080000', 'the board is not told yet');
      feed.hold = null;
      release();
      await until(vt, () => kit.boardPrice.size === 0, 'the new price on the board');
      assert.deepEqual(sends(kit), [`repriceOffer 1 ${price}`, 'postOffer SOUL 0.002975']);
      await stop(r);
    }
  });

  test('a run that started without an entry that tracks a price takes over no config that has one: it goes on with its own', async () => {
    const vt = new VTime();
    const live = liveFeed(vt);
    const r = start(hosted({ offers: [TAZ] }), { vt, config: live.config });
    await until(vt, () => r.kit.count('run') >= 1, 'run()');
    await live.give(hosted({ offers: [{ ...TAZ, price: '1.20' }, SELL] }));
    await walk(vt, 120_000);
    assert.deepEqual(sends(r.kit), ['postOffer TAZ 1.08']);
    await live.give(hosted({ offers: [{ ...TAZ, price: '1.20' }] }));
    await walk(vt, 2_000);
    assert.deepEqual(sends(r.kit), ['postOffer TAZ 1.08', 'repriceOffer 1 1.20']);
    await stop(r);
  });
});

describe('track: a config without it runs as before', () => {
  test('no price is read, the offers come before run(), the board\'s list is never asked, and the accept rule is the kit\'s own (an answer at once)', async () => {
    const vt = new VTime();
    const kit = new TrackKit(vt.now);
    const feed = new Feed(vt.now).set({ kucoin: '0.00286' });
    const cfg = hosted({ offers: [{ symbol: 'SOUL', total: '200000', min: '1000', max: '50000', price: '0.003' }] });
    assert.ok(cfg.offers.every((w) => !('track' in w)));
    const r = start(cfg, { vt, kit, feed });
    await until(vt, () => kit.count('run') >= 1, 'run()');
    await vt.advance(300_000);
    assert.deepEqual(kit.calls.map((c) => c.fn).slice(0, 2), ['postOffer', 'run'], 'listed first, as section 6.7 orders it');
    assert.deepEqual(kit.args('postOffer'), [{ side: 'sell', symbol: 'SOUL', total: '200000', min: '1000', max: '50000', price: '0.003', acceptOnTheirOwn: true }]);
    assert.equal(feed.calls.length, 0, 'no price read');
    assert.equal(kit.count('board.offers') + kit.count('repriceOffer') + kit.count('heartbeat'), 0);
    assert.deepEqual(r.tracked, [], 'no status of tracked entries');
    const offer = kit.offers[0]!;
    const answer = kit.policy!.accept!(takeOf(1, offer, '0.003'), { offer, checks: { ok: true } });
    assert.equal(answer, true, 'not a promise: the kit\'s own rule, as before');
    assert.equal(typeof botPolicy({ acceptAfterS: null, claimWatchS: null }).accept!(takeOf(1, offer, '0.003'), { offer, checks: { ok: true } }), 'boolean');
    assert.ok(r.out.lines.includes('Listed offer #1: sell 200000 SOUL (1000 to 50000 per trade) at 0.003 mUSDC.'), r.out.lines.join('\n'));
    await stop(r);
  });
});
