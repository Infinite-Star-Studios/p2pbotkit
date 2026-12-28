/**
 * A test Worker for `npm run test:workerd` (run.mjs): the real fleet
 * (src/fleet.ts) on a real Durable Object in workerd (its alarm, its
 * key-value storage, its SQLite), with a fake kit that trades nothing but
 * keeps its offers in the real kit store (openStore on SqlBackend, on this
 * object's SQLite), and sessions of seconds, with a watchdog of 3 s moved
 * on every second. /crash resets the object in the middle of a session
 * (ctx.abort), as an eviction or a deploy would. For the first seconds of
 * the first session its store says that a take was sent and not answered:
 * the runner then holds its order back, and must let everything else run.
 * A call may give that bot's offer another price (its `priceRange`).
 * A second bot, "soul", lists a sell that tracks SOUL's price on KuCoin and
 * Gate: the host's fetch answers those two with their real answers of
 * 2026-12-05 and refuses every other request, so nothing leaves workerd.
 * Test only: never deployed.
 */
import { DurableObject } from 'cloudflare:workers';
import { Fleet, loadBots, type FleetKit } from '../../src/fleet.js';
import { handle } from '../../src/http.js';
import { noRedirectFetch } from '../../src/fetch.js';
import { P2P_TOKENS, tokenToRaw, usdcToRaw, type HostedKitOptions, type LocalOffer, type OfferInput } from '../../../src/index.js';
import { openStore, type OfferPatch } from '../../../src/store.js';
import { sleep } from '../../../src/board.js';

const BOTS = {
  // A call may set its price from 1.00 to 1.20.
  fake: { network: 'devnet', offers: [{ symbol: 'TAZ', total: '6', min: '1', max: '2', price: '1.08', priceRange: { min: '1.00', max: '1.20' } }], take: { symbol: 'TAZ', minPrice: '1.05', amount: '1', everyS: 600 } },
  // A sell 4% over the average of KuCoin's and Gate's SOUL-USDT mids, never under 0.0025.
  soul: { network: 'devnet', offers: [{ symbol: 'SOUL', total: '200000', min: '1000', max: '50000', track: { source: ['kucoin', 'gate'], marginPct: 4, limitPrice: '0.0025' } }] }
};
/** KuCoin's and Gate's answers for SOUL, as they were read on 2026-12-05: the only requests the test Worker's fetch answers. */
const PRICE_ANSWERS: Readonly<Record<string, string>> = {
  'https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=SOUL-USDT': JSON.stringify({ code: '200000', data: { time: 1796477113314, sequence: '764173731', price: '0.00286', size: '102.1017', bestBid: '0.0028', bestBidSize: '2990.4231', bestAsk: '0.00292', bestAskSize: '209.6884' } }),
  'https://api.gateio.ws/api/v4/spot/tickers?currency_pair=SOUL_USDT': JSON.stringify([{ currency_pair: 'SOUL_USDT', last: '0.002932', lowest_ask: '0.00296', lowest_size: '1353', highest_bid: '0.002953', highest_size: '1353', change_percentage: '-37.59', base_volume: '179253', quote_volume: '600.529686', high_24h: '0.004698', low_24h: '0.002932' }])
};
/** Each source the test Worker's fetch answers, by its URL: run.mjs counts its reads in the Worker's output. */
const PRICE_SOURCE: Readonly<Record<string, string>> = {
  'https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=SOUL-USDT': 'kucoin',
  'https://api.gateio.ws/api/v4/spot/tickers?currency_pair=SOUL_USDT': 'gate'
};
/**
 * The test Worker's fetch: those two answers to a GET of their exact URLs, and a refusal of anything else (no request
 * leaves workerd). Each answered read is logged ("test: price read kucoin"), so that run.mjs sees when a source is read.
 */
async function priceSources(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = input instanceof Request ? input.url : String(input);
  const body = PRICE_ANSWERS[url];
  if (body === undefined || (init?.method ?? 'GET') !== 'GET') throw new TypeError(`test: nothing answers ${url} here`);
  console.log(`test: price read ${PRICE_SOURCE[url]}`);
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
}
const ADDRESS = { pha: 'P2K' + 'F'.repeat(44), base: `0x${'f1'.repeat(20)}` as `0x${string}` };
let runs = 0;
let orders = 0;
/** What the fake board lists each offer at, by its bot and id: a record gets a new price before the board does. */
const listedAt = new Map<string, string>();
/** When the first run() started: for HELD_MS from then on the store holds a take as sent and not answered. */
let heldSince = 0;
const HELD_MS = 8_000;

/** A kit that trades nothing and keeps its offers in the real store. */
async function fakeKit(o: HostedKitOptions): Promise<FleetKit> {
  const log = o.log ?? (() => {});
  const store = await openStore({ backend: o.store, network: o.network, key: o.storeKey ?? null, log });
  const onBoard = (x: LocalOffer) => listedAt.get(`${JSON.stringify(o.keys)}#${x.id}`) ?? x.price;
  const list = (id: number, price: string) => { listedAt.set(`${JSON.stringify(o.keys)}#${id}`, price); };
  let running = false;
  const kit = {
    network: o.network, address: ADDRESS,
    board: {
      api: 'https://apiops.saturnx.cc',
      // The board's list: the open offers in the store (of one token, when one is asked for), at their prices there.
      offers: async (q: { symbol?: string } = {}, _o?: unknown) => (await store.listOffers()).filter((x) => x.closedAt == null && (!q.symbol || x.symbol === q.symbol))
        .map((x) => ({ id: x.id, side: x.side, symbol: x.symbol, status: 'open', price: onBoard(x), remaining: x.tazTotal })),
      recent: async () => ({ trades: [], next: null }), reference: async () => { throw new Error('none'); },
      // The board's word on one offer: open, at its price there.
      heartbeat: async (id: number) => {
        const x = (await store.listOffers()).find((y) => y.id === id && y.closedAt == null);
        if (!x) throw new Error(`no open offer #${id}`);
        return { offer: { id, status: 'open', price: onBoard(x), remaining: x.tazTotal, follow: null }, trades: [], waited: false };
      }
    },
    store: {
      listOffers: () => store.listOffers(), listTrades: () => store.listTrades(), patchOffer: (id: number, patch: OfferPatch) => store.patchOffer(id, patch),
      // Answered without any I/O, as the real store on this object's SQLite answers: a loop that asked this again
      // and again without ever waiting would let nothing else run in the object.
      listPending: async () => (heldSince && Date.now() - heldSince < HELD_MS ? [{ kind: 'take', sentAt: heldSince }] : []) as never
    },
    pha: { balances: async () => new Map(P2P_TOKENS.map((t) => [t.symbol, { raw: 10n ** 15n, decimals: t.decimals }])) },
    base: { readFunds: async () => ({ usdc: 10n ** 12n, allowance: 0n, eth: 10n ** 18n }) },
    async preflight() { return { network: o.network, ok: true, address: ADDRESS, items: [{ name: 'pins', ok: true, text: 'pinned' }], balances: { pha: null, base: null }, clockSkewS: 0 }; },
    async postOffer(w: OfferInput): Promise<LocalOffer> {
      const id = (await store.listOffers()).length + 1;
      const raw = (v: string) => tokenToRaw(w.symbol, v).toString();
      const rec: LocalOffer = {
        id, network: o.network, side: w.side, symbol: w.symbol, makerPha: ADDRESS.pha, makerBase: ADDRESS.base, tazTotal: raw(w.total), tazMin: raw(w.min), tazMax: raw(w.max),
        price: usdcToRaw(w.price!).toString(), makerToken: 'ab'.repeat(32), tokenSource: 'client', priceHistory: [{ price: usdcToRaw(w.price!).toString(), at: Date.now() }], follow: null,
        acceptOnTheirOwn: w.acceptOnTheirOwn !== false, mode: w.mode ?? 'standard', createdAt: Date.now(), closedAt: null
      };
      await store.addOffer(rec);
      list(id, rec.price);
      return rec;
    },
    async cancelOffer(id: number) { await store.patchOffer(id, { closedAt: Date.now() }); },
    /** A new fixed price, kept in the store with the offer's price history (said in the bot's lines). */
    async repriceOffer(id: number, change: { price: string }) {
      log(`[kit] fake reprice of offer #${id} to ${change.price}`);
      list(id, (await store.patchOffer(id, { price: usdcToRaw(change.price).toString() })).price);
    },
    async buyUpTo() { return []; },
    async sellDownTo() { log(`[kit] fake order #${++orders}`); return []; },
    async run(_p: unknown, signal?: AbortSignal) {
      running = true;
      log(`[kit] fake run #${++runs}`);
      if (!heldSince) heldSince = Date.now();
      await new Promise<void>((r) => { if (!signal || signal.aborted) r(); else signal.addEventListener('abort', () => r(), { once: true }); });
      running = false;
    },
    async close() { if (running) throw new Error('close while running'); await store.close(); }
  };
  return kit as unknown as FleetKit;
}

interface Env { FLEET: DurableObjectNamespace<TestFleet>; CONTROL_TOKEN?: string }

export class TestFleet extends DurableObject<Env> {
  readonly #fleet: Fleet;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const s = ctx.storage;
    const vars = { ...(env as unknown as Record<string, unknown>), FAKE_PHA_KEY: '{}', FAKE_BASE_KEY: '{}', SOUL_PHA_KEY: '{}', SOUL_BASE_KEY: '{}' };
    this.#fleet = new Fleet({
      sql: s.sql,
      kv: { get: (k) => s.kv.get(k), put: (k, v) => s.kv.put(k, v), delete: (k) => s.kv.delete(k), keys: (prefix) => [...s.kv.list({ prefix })].map(([k]) => k) },
      setAlarm: (at) => s.setAlarm(at), getAlarm: () => s.getAlarm(), deleteAlarm: () => s.deleteAlarm(),
      env: vars, makeKit: fakeKit, now: () => Date.now(), sleep, print: (l) => console.log(l),
      // As worker.ts gives its own: a fetch that never follows a redirect, here around the two price sources alone.
      fetch: noRedirectFetch(priceSources),
      timing: { sessionMs: 6_000, deadmanMs: 3_000, watchEveryMs: 1_000, nextMs: 300, minJoinMs: 1_000, joinPollMs: 300, backoffMs: 2_000, backoffMaxMs: 8_000 }
    }, loadBots(BOTS));
  }
  status() { return this.#fleet.status(); }
  logs(name: string, n?: number) { return this.#fleet.logs(name, n); }
  dryRun(name: string) { return this.#fleet.dryRun(name); }
  start(name: string, mainnet: boolean) { return this.#fleet.start(name, { mainnet }); }
  prices(name: string, body: unknown) { return this.#fleet.prices(name, body); }
  stop(name: string) { return this.#fleet.stop(name); }
  halt(name: string) { return this.#fleet.halt(name); }
  /** Test only: reset this object now, as an eviction or a deploy would (the alarm its watchdog left set runs the next session). */
  crash() { this.ctx.abort('test: an eviction in the middle of a session'); }
  override async alarm() { await this.#fleet.alarm(); }
}

export default {
  async fetch(request, env) {
    const stub = env.FLEET.getByName('fleet');
    if (new URL(request.url).pathname === '/crash') {
      try { await stub.crash(); } catch { /* the reset ends the call */ }
      return new Response('reset\n');
    }
    return handle(request, env.CONTROL_TOKEN, stub as never);
  }
} satisfies ExportedHandler<Env>;
