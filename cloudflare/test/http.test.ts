/**
 * The control API (src/http.ts): every call needs the control token (none
 * set: every call refused), the routes reach the fleet's calls, a start's
 * mainnet yes is only {"mainnet": true}, a call for new prices hands its JSON
 * body on, and ?text answers in lines (with a bot's fixed prices and where
 * each comes from, the prices of a bot whose entries track SOUL's price, and
 * the whole last look of a bot with rebuy).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { handle, sameSecret, TOKEN_MIN, type FleetApi } from '../src/http.js';
import type { Reply } from '../src/fleet.js';

const TOKEN = 'k'.repeat(TOKEN_MIN);

/** A sell and a bid that track SOUL's price, in words (describeOffer). */
const TRACKED_SELL = 'sell 200000 SOUL (1000 to 50000 per trade) tracking the average of SOUL on coinmarketcap, coingecko, kucoin and gate +4%, never below 0.0025 USDC';
const TRACKED_BID = 'buy 200000 SOUL (1000 to 50000 per trade) tracking SOUL on kucoin -3%, never above 0.0032 USDC';

/** A bot's fixed prices, as status and a call's answer give them: one a call gave, one of bots.json with a range, one without. */
const PRICES = {
  usdc: 'USDC',
  entries: [
    { entry: 'sell C', price: '1.08', from: 'call', at: '2026-12-28T15:00:00.000Z', botsJson: '1.05', range: { min: '1.00', max: '1.20' } },
    { entry: 'sell RA', price: '1.95', from: 'bots.json', at: null, botsJson: '1.95', range: null },
    { entry: 'buy C', price: '0.97', from: 'bots.json', at: null, botsJson: '0.97', range: { min: '0.80', max: '0.99' } }
  ]
};

function fake(o: { sized?: boolean; tracked?: boolean } = {}): FleetApi & { calls: Array<[string, ...unknown[]]> } {
  const calls: Array<[string, ...unknown[]]> = [];
  const ok = (body: Record<string, unknown> = {}): Reply => ({ status: 200, body: { ok: true, ...body } });
  return {
    calls,
    status: () => {
      calls.push(['status']);
      const market = { name: 'market', network: 'mainnet', mode: 'running', since: '2026-11-18T00:00:00Z', secrets: 'set', openOffers: [3], runningTrades: [{ id: 40, status: 'pha_locked' }], lastLines: ['a line'] };
      // A bot with sizeFromBalances: one that has looked at its balances, and one whose next session will.
      const looked = { everyS: 3600, lastLookAt: '2026-11-18T01:00:00.000Z', nextLookAt: '2026-11-18T02:00:00.000Z', lastLook: 'Sized the offers from the balances: 1 listed again. The next look is in 3600 s.' };
      const fresh = { ...market, name: 'new', sizing: { everyS: 600, lastLookAt: null, nextLookAt: null, lastLook: null } };
      const halted = { ...market, name: 'halted', mode: 'stopped', sizing: { ...looked, nextLookAt: null } };
      // Bots whose entries track SOUL's price: one with each kind of source, and one with no price step kept yet.
      const pricing = {
        usdc: 'USDC',
        sources: [
          { name: 'coinmarketcap', key: 'set', lastWithKey: true, usd: '0.00289456', at: '2026-12-05T13:44:03.000Z', failing: null, nextAt: '2026-12-05T13:50:13.000Z' },
          { name: 'coingecko', key: 'none', lastWithKey: false, usd: '0.00286184', at: '2026-12-05T13:25:06.000Z', failing: { kind: 'rate_limited', since: '2026-12-05T13:30:13.000Z' }, nextAt: '2026-12-05T14:10:13.000Z' },
          { name: 'kucoin', key: 'n/a', lastWithKey: false, usd: '0.00286', at: '2026-12-05T13:45:13.000Z', failing: null, nextAt: '2026-12-05T13:46:13.000Z' },
          { name: 'gate', key: 'n/a', lastWithKey: false, usd: null, at: null, failing: null, nextAt: null }
        ],
        tracked: {
          at: '2026-12-05T13:45:14.000Z',
          entries: [
            { offer: TRACKED_SELL, price: '0.002975', listed: { id: 4, price: '0.002975' }, why: null },
            { offer: TRACKED_BID, price: null, listed: null, why: 'no fresh SOUL price from kucoin (no answer)' }
          ]
        }
      };
      const priced = { ...market, name: 'soul', listedOffers: ['#4 sell 200000 SOUL'], pricing };
      // Its CoinGecko key was set after its last read, which was made without one (a key set, not sent yet).
      const unpriced = {
        ...market, name: 'soul-new', mode: 'stopped',
        pricing: {
          usdc: 'USDC',
          sources: [
            { name: 'coingecko', key: 'set', lastWithKey: false, usd: '0.00286184', at: '2026-12-05T13:25:06.000Z', failing: null, nextAt: null },
            { name: 'kucoin', key: 'n/a', lastWithKey: false, usd: null, at: null, failing: null, nextAt: null }
          ],
          tracked: null
        }
      };
      const bots = o.sized ? [market, { ...market, name: 'sized', listedOffers: ['#6 buy 163.28 C', '#7 sell 9852.5 C'], sizing: looked }, fresh, halted] : [market];
      return ok({ bots: o.tracked ? [...bots, priced, unpriced] : bots });
    },
    logs: (name, n) => { calls.push(['logs', name, n]); return ok({ lines: ['one', 'two'] }); },
    dryRun: async (name) => { calls.push(['dryRun', name]); return ok({ lines: ['Dry run done: nothing was sent.'] }); },
    start: async (name, mainnet) => { calls.push(['start', name, mainnet]); return mainnet ? ok({ lines: ['Started on mainnet'] }) : { status: 409, body: { ok: false, error: 'no yes' } }; },
    prices: (name, body) => { calls.push(['prices', name, body]); return body === undefined ? { status: 400, body: { ok: false, error: 'no prices' } } : ok({ name, mode: 'running', prices: PRICES, note: 'Its session has them now.' }); },
    stop: async (name) => { calls.push(['stop', name]); return ok({ note: 'stopping' }); },
    halt: async (name) => { calls.push(['halt', name]); return ok({ note: 'halted', runningTrades: [{ id: 40, status: 'pha_locked' }] }); }
  };
}

const req = (path: string, o: { method?: string; token?: string | null; body?: string } = {}) => new Request(`https://p2p-bots.example.workers.dev${path}`, {
  method: o.method ?? 'GET',
  headers: o.token === null ? {} : { authorization: `Bearer ${o.token ?? TOKEN}` },
  ...(o.body !== undefined ? { body: o.body } : {})
});

describe('the control token', () => {
  test('no CONTROL_TOKEN (or one too short): every call is refused, and nothing reaches the fleet', async () => {
    const f = fake();
    for (const token of [undefined, '', 'short']) {
      const r = await handle(req('/status'), token, f);
      assert.equal(r.status, 503);
      assert.match(await r.text(), /CONTROL_TOKEN secret is set/);
    }
    assert.equal(f.calls.length, 0);
  });

  test('a call without the token, or with another, is 401; the right one passes', async () => {
    const f = fake();
    assert.equal((await handle(req('/status', { token: null }), TOKEN, f)).status, 401);
    assert.equal((await handle(req('/status', { token: TOKEN + 'x' }), TOKEN, f)).status, 401);
    assert.equal((await handle(req('/bots/market/halt', { method: 'POST', token: 'nope' }), TOKEN, f)).status, 401);
    assert.equal(f.calls.length, 0, 'nothing reached the fleet');
    const r = await handle(req('/status'), TOKEN, f);
    assert.equal(r.status, 200);
    assert.equal((await r.json() as { bots: unknown[] }).bots.length, 1);
    assert.equal(await sameSecret('a', 'a'), true);
    assert.equal(await sameSecret('a', 'b'), false);
  });
});

describe('the routes', () => {
  test('each call reaches its fleet call; methods are checked; unknown paths are 404', async () => {
    const f = fake();
    assert.equal((await handle(req('/bots/market/logs?n=50'), TOKEN, f)).status, 200);
    assert.equal((await handle(req('/bots/market/dry-run', { method: 'POST' }), TOKEN, f)).status, 200);
    assert.equal((await handle(req('/bots/market/stop', { method: 'POST' }), TOKEN, f)).status, 200);
    assert.equal((await handle(req('/bots/market/halt', { method: 'POST' }), TOKEN, f)).status, 200);
    assert.deepEqual(f.calls, [['logs', 'market', 50], ['dryRun', 'market'], ['stop', 'market'], ['halt', 'market']]);
    assert.equal((await handle(req('/bots/market/stop'), TOKEN, f)).status, 405, 'a stop is a POST');
    assert.equal((await handle(req('/status', { method: 'POST' }), TOKEN, f)).status, 405);
    assert.equal((await handle(req('/bots/Market/stop', { method: 'POST' }), TOKEN, f)).status, 404);
    assert.equal((await handle(req('/elsewhere'), TOKEN, f)).status, 404);
  });

  test('a start is a mainnet yes only with the body {"mainnet": true}', async () => {
    const f = fake();
    for (const body of [undefined, '', 'yes', '{"mainnet":"true"}', '{"mainnet":1}', '[true]']) {
      await handle(req('/bots/market/start', { method: 'POST', ...(body !== undefined ? { body } : {}) }), TOKEN, f);
    }
    await handle(req('/bots/market/start', { method: 'POST', body: '{"mainnet": true}' }), TOKEN, f);
    assert.deepEqual(f.calls.map((c) => c[2]), [false, false, false, false, false, false, true]);
  });

  test('a call for new prices hands its JSON body to the fleet as it is; no body, or one that is not JSON, is handed on as none', async () => {
    const f = fake();
    const post = (body?: string, token?: string) => handle(req('/bots/market/prices', { method: 'POST', ...(body !== undefined ? { body } : {}), ...(token ? { token } : {}) }), TOKEN, f);
    const r = await post('{"offers": {"C": "1.08"}, "bids": {"C": null}}');
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json() as { prices: unknown }).prices, PRICES);
    assert.equal((await post()).status, 400);
    assert.equal((await post('C=1.08')).status, 400);
    assert.deepEqual(f.calls, [['prices', 'market', { offers: { C: '1.08' }, bids: { C: null } }], ['prices', 'market', undefined], ['prices', 'market', undefined]]);
    assert.equal((await post('{"offers": {"C": "1.08"}}', 'nope')).status, 401);
    assert.equal((await handle(req('/bots/market/prices'), TOKEN, f)).status, 405, 'a POST');
    assert.equal(f.calls.length, 3);
    assert.match(await (await handle(req('/elsewhere'), TOKEN, f)).text(), /\/start, \/prices, \/stop, \/halt\.$/m);
  });

  test('?text: a bot\'s fixed prices, in status and in the answer to a call: which counts, where it comes from, and what a call may set it to', async () => {
    const LINES = [
      '  sell C at 1.08 USDC: given by a call at 2026-12-28T15:00:00.000Z (bots.json: 1.05); a call may set it from 1.00 to 1.20',
      '  sell RA at 1.95 USDC: from bots.json; only a deploy changes it (no priceRange)',
      '  buy C at 0.97 USDC: from bots.json; a call may set it from 0.80 to 0.99'
    ];
    const answer = await (await handle(req('/bots/market/prices?text', { method: 'POST', body: '{"offers": {"C": "1.08"}}' }), TOKEN, fake())).text();
    assert.deepEqual(answer.split('\n'), ['market: running', ...LINES, 'Its session has them now.', '']);
    const f: FleetApi = { ...fake(), status: () => ({ status: 200, body: { ok: true, bots: [{ name: 'market', network: 'mainnet', mode: 'running', since: '2026-12-28T00:00:00Z', secrets: 'set', openOffers: [6, 7], prices: PRICES, lastLines: ['a line'] }] } }) };
    const s = await (await handle(req('/status?text'), TOKEN, f)).text();
    assert.deepEqual(s.split('\n'), ['market (mainnet): running since 2026-12-28T00:00:00Z', '  open offers: #6, #7', ...LINES, '  a line', '']);
  });

  test('?text answers in lines: the status per bot, a call\'s lines, its note and error', async () => {
    const f = fake({ sized: true });
    const s = await (await handle(req('/status?text'), TOKEN, f)).text();
    assert.match(s, /^market \(mainnet\): running since 2026-11-18T00:00:00Z/);
    assert.match(s, /open offers: #3/);
    assert.match(s, /running trades: #40 \(pha_locked\)/);
    assert.equal(s.split('\n').filter((l) => l.includes('offers sized from the balances every')).length, 3, 'only for a bot with the option');
    assert.match(s, /^  open offers: #6 buy 163\.28 C, #7 sell 9852\.5 C$/m, 'each open offer with the amount it was listed at');
    assert.match(s, /^  offers sized from the balances every 3600 s: last look 2026-11-18T01:00:00\.000Z, next 2026-11-18T02:00:00\.000Z\n  last look: Sized the offers from the balances: 1 listed again\. The next look is in 3600 s\.$/m);
    assert.match(s, /^  offers sized from the balances every 600 s: no look kept: its next session looks$/m);
    assert.match(s, /^  offers sized from the balances every 3600 s: last look 2026-11-18T01:00:00\.000Z, the next when it runs again \(a start looks at once\)$/m, 'a bot that does not run names no next look');
    assert.match(await (await handle(req('/bots/market/start?text', { method: 'POST' }), TOKEN, f)).text(), /^Error: no yes/m);
    assert.match(await (await handle(req('/bots/market/halt?text', { method: 'POST' }), TOKEN, f)).text(), /halted\nRunning trades: #40/);
    assert.doesNotMatch(s, /SOUL price from|price step/, 'nothing of prices for bots that track none');
  });

  test('?text: a bot with rebuy prints its last look whole, with what it keeps for which bids', async () => {
    const look = 'Sized the offers from the balances: 1 listed again, 2 left as listed. Kept for rebuy: 30 USDC from SOUL sales, to buy SOUL; 15 USDC from C sales, to buy C; 15 USDC from C sales, to buy RA (the bot holds 12.5 USDC of it now). The next look is in 3600 s.';
    const sizing = { everyS: 3600, lastLookAt: '2026-12-07T01:00:00.000Z', nextLookAt: '2026-12-07T02:00:00.000Z', lastLook: look };
    const f: FleetApi = {
      ...fake(),
      status: () => ({ status: 200, body: { ok: true, bots: [{ name: 'market', network: 'mainnet', mode: 'running', since: '2026-12-07T00:00:00Z', secrets: 'set', openOffers: [6, 7, 8], sizing }] } })
    };
    const s = await (await handle(req('/status?text'), TOKEN, f)).text();
    assert.deepEqual(s.split('\n').filter((l) => l.includes(' look')), [
      '  offers sized from the balances every 3600 s: last look 2026-12-07T01:00:00.000Z, next 2026-12-07T02:00:00.000Z',
      `  last look: ${look}`
    ]);
  });

  test('?text: a bot whose entries track SOUL\'s price, under its other lines: each source (its key named, never shown, and whether its last read sent it), then each entry as its last price step left it', async () => {
    const s = await (await handle(req('/status?text'), TOKEN, fake({ tracked: true }))).text();
    const soul = s.slice(s.indexOf('soul (mainnet)'), s.indexOf('soul-new (mainnet)')).split('\n');
    assert.deepEqual(soul, [
      'soul (mainnet): running since 2026-11-18T00:00:00Z',
      '  open offers: #4 sell 200000 SOUL',
      '  SOUL price from coinmarketcap (with its key): 0.00289456 USD as of 2026-12-05T13:44:03.000Z; next read 2026-12-05T13:50:13.000Z',
      '  SOUL price from coingecko (no key): none now, rate_limited since 2026-12-05T13:30:13.000Z; its last was 0.00286184 USD as of 2026-12-05T13:25:06.000Z; next read 2026-12-05T14:10:13.000Z',
      '  SOUL price from kucoin: 0.00286 USD as of 2026-12-05T13:45:13.000Z; next read 2026-12-05T13:46:13.000Z',
      '  SOUL price from gate: not read yet',
      `  ${TRACKED_SELL}: 0.002975 USDC now; listed as offer #4 at 0.002975 USDC (as of 2026-12-05T13:45:14.000Z)`,
      `  ${TRACKED_BID}: no price now (no fresh SOUL price from kucoin (no answer)); not listed (as of 2026-12-05T13:45:14.000Z)`,
      '  running trades: #40 (pha_locked)',
      '  a line',
      ''
    ]);
    // A stopped bot with no price step kept for its config: its sources (a key set since its source's last read: not
    // sent yet), and what its next session does.
    assert.match(s, /^soul-new \(mainnet\): stopped since 2026-11-18T00:00:00Z\n  open offers: #3\n  SOUL price from coingecko \(key set, not yet read with it\): 0\.00286184 USD as of 2026-12-05T13:25:06\.000Z\n  SOUL price from kucoin: not read yet\n  its entries that track a price: no price step kept: its next session prices them$/m);
  });

  test('?text: a source that takes a key says, in the dry run\'s four words, whether a key is set now and whether its last read sent one; a source that takes none says nothing of keys', async () => {
    const source = (name: string, key: string, lastWithKey: boolean, failing: { kind: string; since: string } | null = null) => ({
      name, key, lastWithKey, usd: '0.00289456', at: '2026-12-05T13:44:03.000Z', failing, nextAt: '2026-12-05T13:50:13.000Z'
    });
    const bot = (name: string, sources: unknown[]) => ({ name, network: 'mainnet', mode: 'running', since: '2026-11-18T00:00:00Z', secrets: 'set', pricing: { usdc: 'USDC', sources, tracked: null } });
    const f: FleetApi = {
      ...fake(),
      status: () => ({
        status: 200,
        body: {
          ok: true,
          bots: [
            // A key set now: sent by the last read, or set since it.
            bot('keyed', [source('coinmarketcap', 'set', true), source('coingecko', 'set', false)]),
            // No key now: deleted since a read that sent it (refused with it), or none at all; and a source that takes none.
            bot('keyless', [source('coinmarketcap', 'none', true, { kind: 'refused', since: '2026-12-05T13:44:03.000Z' }), source('coingecko', 'none', false), source('kucoin', 'n/a', false)])
          ]
        }
      })
    };
    const s = await (await handle(req('/status?text'), TOKEN, f)).text();
    assert.deepEqual(s.split('\n').filter((l) => l.includes('SOUL price from')), [
      '  SOUL price from coinmarketcap (with its key): 0.00289456 USD as of 2026-12-05T13:44:03.000Z; next read 2026-12-05T13:50:13.000Z',
      '  SOUL price from coingecko (key set, not yet read with it): 0.00289456 USD as of 2026-12-05T13:44:03.000Z; next read 2026-12-05T13:50:13.000Z',
      '  SOUL price from coinmarketcap (no key; its last read sent one): none now, refused since 2026-12-05T13:44:03.000Z; its last was 0.00289456 USD as of 2026-12-05T13:44:03.000Z; next read 2026-12-05T13:50:13.000Z',
      '  SOUL price from coingecko (no key): 0.00289456 USD as of 2026-12-05T13:44:03.000Z; next read 2026-12-05T13:50:13.000Z',
      '  SOUL price from kucoin: 0.00289456 USD as of 2026-12-05T13:44:03.000Z; next read 2026-12-05T13:50:13.000Z'
    ]);
  });
});
