/**
 * examples/live-prices.ts on its own: the range an entry's price stays in,
 * the rule for a take at a price its offer had before, and the config file
 * of a running bot (what it takes up, what it refuses, and that a slow file
 * never holds up the bot); and what the documents say of them. How the
 * runner uses them: examples.test.ts ("new prices while the bot runs") and
 * track.test.ts.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SafetyError, usdcToRaw, type Side } from '../src/index.js';
import { parseBotConfig, parseHostedConfig, type BotConfig } from '../examples/seller-bot.js';
import { crossedPrices, inRange, liveConfigFile, replacedPrice, restartOnlyChanges, PRICE_CLOCK_MS } from '../examples/live-prices.js';

/** A config refusal whose sentence matches. */
function refused(fn: () => unknown, re: RegExp): void {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof SafetyError, String(e));
    assert.equal(e.code, 'BAD_CONFIG');
    assert.match(e.detail, re);
    return true;
  });
}

const C = { symbol: 'C', total: '1000', min: '2', max: '500', price: '1.03' };
const settle = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

describe('priceRange: the range an entry\'s price stays in', () => {
  const hosted = (o: Record<string, unknown>) => parseHostedConfig({ network: 'devnet', ...o }, { apiKey: false });
  const withRange = (priceRange: unknown, o: Record<string, unknown> = {}) => hosted({ offers: [{ ...C, priceRange, ...o }] });

  test('two prices as text, on an entry with a fixed price, for a sell or a bid; it is no part of what is listed', () => {
    const cfg = hosted({ offers: [{ ...C, priceRange: { min: '1.00', max: '1.20' } }], bids: [{ ...C, price: '0.97', priceRange: { min: '0.97', max: '0.97' } }] });
    assert.deepEqual(cfg.offers.map((w) => w.priceRange), [{ min: '1.00', max: '1.20' }, { min: '0.97', max: '0.97' }], 'its own price may be an end of it');
    assert.equal(hosted({ offers: [C] }).offers[0]!.priceRange, undefined, 'off without one');
    const r = { min: '1.00', max: '1.20' };
    assert.deepEqual(['0.999999', '1.00', '1.1', '1.20', '1.200001'].map((v) => inRange(usdcToRaw(v), r)), [false, true, true, true, false], 'the ends included');
  });

  test('refused: another form, an unknown key, min over max, the entry\'s own price outside it, an end at which the kit would not list the entry', () => {
    for (const v of ['1.00', ['1.00', '1.20'], 5]) refused(() => withRange(v), /offers\[0\]\.priceRange is an object such as \{"min": "0\.95", "max": "1\.20"\}/);
    refused(() => withRange({ min: '1.00' }), /offers\[0\]\.priceRange\.max is a price in USDC, as text/);
    refused(() => withRange({ min: 1, max: '1.20' }), /offers\[0\]\.priceRange\.min is a price in USDC, as text/);
    refused(() => withRange({ min: '1.00', max: '1.20', step: '0.01' }), /offers\[0\]\.priceRange has an unknown key "step" \(allowed: min, max\)/);
    refused(() => withRange({ min: '1.0000001', max: '1.20' }), /offers\[0\]\.priceRange\.min: .*more than 6 decimal places/);
    refused(() => withRange({ min: '1.20', max: '1.00' }), /offers\[0\]\.priceRange: its min is above its max/);
    refused(() => withRange({ min: '1.04', max: '1.20' }), /offers\[0\]: its price 1\.03 is outside its priceRange \(1\.04 to 1\.20\)/);
    // The smallest trade, 2 C, at 0.40 is under the least USDC of a trade: no price of the range may be one the kit refuses.
    refused(() => withRange({ min: '0.40', max: '1.20' }), /offers\[0\]\.priceRange\.min: /);
    refused(() => hosted({ bids: [{ ...C, priceRange: { min: '2', max: '3' } }] }), /bids\[0\]: its price 1\.03 is outside its priceRange/);
  });

  test('refused on an entry without a fixed price: one that follows or tracks has its limitPrice', () => {
    const { price: _p, ...bare } = C;
    refused(() => hosted({ offers: [{ ...bare, follow: { offsetBps: 200, limitPrice: '1.00' }, priceRange: { min: '1.00', max: '1.20' } }] }), /offers\[0\]\.priceRange is for an entry with a "price"/);
    refused(() => hosted({ offers: [{ symbol: 'SOUL', total: '200000', min: '1000', max: '50000', track: { source: 'kucoin', marginPct: 4, limitPrice: '0.0025' }, priceRange: { min: '0.0025', max: '0.0050' } }] }), /offers\[0\]\.priceRange is for an entry with a "price"/);
  });
});

describe('crossedPrices: a bid of the bot at or above its own sell of the token', () => {
  const e = (side: Side, symbol: string, price: string) => ({ side, symbol, price });

  test('by the lowest sell and the highest bid of each token with fixed prices; one that follows or tracks is left out; only the tokens asked for', () => {
    const offers = [e('sell', 'C', '1.10'), e('sell', 'C', '1.05'), e('buy', 'C', '0.97'), e('buy', 'C', '1.00'), e('sell', 'RA', '1.95'), e('buy', 'RA', '1.95')];
    assert.deepEqual(crossedPrices(offers), { symbol: 'RA', bid: '1.95', sell: '1.95' }, 'at the same price they meet');
    assert.equal(crossedPrices(offers, ['C']), null);
    assert.deepEqual(crossedPrices([...offers, e('buy', 'C', '1.06')], ['C']), { symbol: 'C', bid: '1.06', sell: '1.05' });
    assert.equal(crossedPrices([e('sell', 'C', '1.00'), e('buy', 'TAZ', '1.10')]), null, 'two tokens');
    assert.equal(crossedPrices([{ side: 'sell', symbol: 'C' }, e('buy', 'C', '1.10')]), null, 'an entry without a price of its own');
  });
});

describe('replacedPrice: a take at a price its offer had before', () => {
  const T = 1_790_000_000_000;
  const offer = (...prices: Array<[string, number]>) => ({ side: 'sell' as Side, price: usdcToRaw(prices.at(-1)![0]).toString(), priceHistory: prices.map(([p, at]) => ({ price: usdcToRaw(p).toString(), at: T + at })), follow: null });
  const take = (price: string, madeAt: number) => ({ price: usdcToRaw(price).toString(), createdAt: Math.floor((T + madeAt) / 1000) });
  const S = 1000;

  test('made before its price was replaced: it passes, with 30 s for a clock that is apart, and for as long as a take can wait for its answer', () => {
    const o = offer(['1.08', 0], ['1.12', 600 * S]);
    const at = (madeAt: number, now: number) => replacedPrice(take('1.08', madeAt), o, T + now);
    assert.equal(at(599 * S, 601 * S), null);
    assert.equal(at(630 * S, 640 * S), null, 'exactly 30 s after');
    assert.deepEqual(at(631 * S, 640 * S), { price: 1_080_000n, at: T + 600 * S });
    assert.equal(at(599 * S, 750 * S), null, '150 s after the change');
    assert.deepEqual(at(599 * S, 750 * S + 1), { price: 1_080_000n, at: T + 600 * S }, 'later than any take from before it can still wait');
    assert.equal(PRICE_CLOCK_MS, 30_000);
  });

  test('a take whose time the board does not say is not shown to be from before the change', () => {
    assert.ok(replacedPrice({ price: '1080000', createdAt: 0 }, offer(['1.08', 0], ['1.12', 5 * S]), T + 6 * S));
  });

  test('the price of now passes at any time, also when it was replaced once and came back; an earlier one counts from when the bot began to ask for more than it, through all its later prices', () => {
    const o = offer(['1.15', 0], ['1.12', 100 * S], ['1.15', 200 * S], ['1.08', 300 * S], ['1.15', 400 * S]);
    assert.equal(replacedPrice(take('1.15', 1000 * S), o, T + 1000 * S), null);
    assert.equal(replacedPrice(take('1.08', 390 * S), o, T + 410 * S), null);
    assert.equal(replacedPrice(take('1.12', 390 * S), o, T + 410 * S), null, 'the bot asked for 1.08 then, less than that');
    assert.deepEqual(replacedPrice(take('1.12', 431 * S), o, T + 440 * S), { price: 1_120_000n, at: T + 400 * S });
    // Up twice: it counts from the first of the two.
    const twice = offer(['1.08', 0], ['1.12', 100 * S], ['1.15', 160 * S]);
    assert.equal(replacedPrice(take('1.08', 130 * S), twice, T + 170 * S), null);
    assert.deepEqual(replacedPrice(take('1.08', 131 * S), twice, T + 170 * S), { price: 1_080_000n, at: T + 100 * S });
    // The same price set again after a change the board did not take: it counts from the first time.
    const again = offer(['1.08', 0], ['1.12', 100 * S], ['1.12', 160 * S]);
    assert.ok(replacedPrice(take('1.08', 150 * S), again, T + 170 * S));
  });

  test('down, then up: a take at the first price, which the board still listed, was good while the bot asked for less, so it passes; the same mirrored for a bid', () => {
    const o = offer(['1.00', 0], ['0.95', 10 * S], ['1.10', 56 * S]);
    assert.equal(replacedPrice(take('1.00', 50 * S), o, T + 60 * S), null);
    assert.equal(replacedPrice(take('1.00', 86 * S), o, T + 90 * S), null, 'the 30 s of the clocks count from the 1.10');
    assert.deepEqual(replacedPrice(take('1.00', 87 * S), o, T + 90 * S), { price: 1_000_000n, at: T + 56 * S });
    const bid = { ...offer(['1.00', 0], ['1.05', 10 * S], ['0.90', 56 * S]), side: 'buy' as Side };
    assert.equal(replacedPrice(take('1.00', 50 * S), bid, T + 60 * S), null);
    assert.ok(replacedPrice(take('1.00', 87 * S), bid, T + 90 * S));
  });

  test('a price that was new when the bot started counts from then to the second, also once the price has changed again', () => {
    const o = offer(['1.00', -900 * S], ['1.10', 0]), later = offer(['1.00', -900 * S], ['1.10', 0], ['1.20', 60 * S]);
    for (const x of [o, later]) {
      assert.equal(replacedPrice(take('1.00', -1 * S), x, T + 61 * S, T), null, 'made before the start');
      assert.deepEqual(replacedPrice(take('1.00', 20 * S), x, T + 61 * S, T), { price: 1_000_000n, at: T });
      assert.equal(replacedPrice(take('1.00', 20 * S), x, T + 61 * S), null, 'a change while it ran: the clocks may be 30 s apart');
    }
    assert.equal(replacedPrice(take('1.10', 80 * S), later, T + 85 * S, T), null, 'the later change has its 30 s');
  });

  test('an earlier price that is no worse for the bot than the price of now passes whenever the take was made: more for a sell, less for a bid', () => {
    const down = offer(['1.12', 0], ['1.08', 100 * S]), up = offer(['1.08', 0], ['1.12', 100 * S]);
    const at = (side: Side, o: typeof down, price: string) => replacedPrice(take(price, 900 * S), { ...o, side }, T + 900 * S);
    assert.equal(at('sell', down, '1.12'), null, 'the bot asks for less now: a take that pays more is good');
    assert.equal(at('buy', up, '1.08'), null, 'the bot pays more now: a take at less is good');
    assert.ok(at('sell', up, '1.08'));
    assert.ok(at('buy', down, '1.12'));
  });

  test('left to the kit\'s own rule: an offer with one price, one that follows, a price it never had', () => {
    assert.equal(replacedPrice(take('1.07', 0), offer(['1.08', 0]), T), null);
    assert.equal(replacedPrice(take('1.07', 0), offer(['1.08', 0], ['1.12', 1]), T + 9 * S), null, 'the kit refuses a price that is none of the offer\'s');
    assert.equal(replacedPrice(take('1.08', 900 * S), { ...offer(['1.08', 0], ['1.12', 1]), follow: { offsetBps: 200, limitPrice: '1000000', dailyMax: '1' } }, T + 900 * S), null);
  });
});

describe('the config file of a running bot', () => {
  const FILES = { network: 'devnet', keys: { pha: 'a.json', base: 'b.json' }, dataDir: 'd' };
  const cfg = (o: Record<string, unknown> = {}): BotConfig => parseBotConfig({ ...FILES, offers: [C], ...o });

  test('restartOnlyChanges: every setting but offers, bids and take, and a first entry that tracks a price, by name', () => {
    const tracked = { symbol: 'SOUL', total: '200000', min: '1000', max: '50000', track: { source: 'kucoin', marginPct: 4, limitPrice: '0.0025' } };
    assert.deepEqual(restartOnlyChanges(cfg(), cfg({ offers: [{ ...C, price: '1.10' }], bids: [{ ...C, price: '0.90' }], take: { symbol: 'C', minPrice: '1.00', amount: '5', everyS: 600 } })), []);
    assert.deepEqual(restartOnlyChanges(cfg(), cfg({ keys: { pha: 'x.json', base: 'b.json' }, dataDir: 'e', acceptAfterS: 5, sizeFromBalances: true, holdBack: { C: '5' }, baseRpc: 'https://base.example' })).sort(),
      ['acceptAfterS', 'baseRpc', 'dataDir', 'holdBack', 'keys', 'sizeFromBalances']);
    assert.deepEqual(restartOnlyChanges(cfg(), cfg({ offers: [C, tracked] })), ['track']);
    assert.deepEqual(restartOnlyChanges(cfg({ offers: [tracked] }), cfg({ offers: [C, tracked] })), [], 'the run reads such prices already');
    assert.deepEqual(restartOnlyChanges(cfg({ offers: [tracked] }), cfg()), []);
    // Every key a config of files can hold is either taken up or named here: a new one must be put in one of the two lists.
    const all = Object.keys(cfg()).filter((k) => !['offers', 'take'].includes(k));
    const other: Record<string, unknown> = Object.fromEntries(all.map((k) => [k, 'another']));
    assert.deepEqual(restartOnlyChanges(cfg(), { ...cfg(), ...other } as unknown as BotConfig).sort(), all.sort());
  });

  /** A feed over a text the test sets; `read` can be held open. */
  function file(o: { unfit?: (c: BotConfig) => string | null } = {}) {
    const lines: string[] = [];
    const text = (x: Record<string, unknown>) => JSON.stringify({ ...FILES, offers: [C], ...x });
    const f = { now: text({}), reads: 0, wakes: 0, gate: null as Promise<void> | null, fails: null as Error | null };
    const feed = liveConfigFile({
      path: 'my.json', text: f.now, cfg: parseBotConfig(JSON.parse(f.now)), parse: (t) => parseBotConfig(JSON.parse(t)), say: (l) => { lines.push(l); }, lists: (c) => c.offers.map((w) => w.price).join(', '),
      explain: (e) => (e instanceof SafetyError ? e.detail : (e as Error).message), ...(o.unfit ? { unfit: o.unfit } : {}),
      read: async () => {
        f.reads++;
        if (f.gate) await f.gate;
        if (f.fails) throw f.fails;
        return f.now;
      }
    });
    feed.woken!(() => { f.wakes++; });
    /** One turn of the bot's loop, and what its read then finds. */
    const turn = async () => {
      const c = feed.next() as BotConfig | null;
      await settle();
      return c;
    };
    return { f, lines, text, turn, feed };
  }

  test('a change wakes the loop and is handed over once; the same text, or the same config in other words, is nothing', async () => {
    const { f, lines, text, turn } = file();
    assert.equal(await turn(), null);
    assert.equal(await turn(), null);
    assert.equal(f.wakes, 0);
    f.now = text({ offers: [{ ...C, price: '1.10' }] });
    assert.equal(await turn(), null, 'this turn started the read');
    assert.equal(f.wakes, 1, 'which wakes the loop');
    const got = await turn();
    assert.equal(got!.offers[0]!.price, '1.10');
    assert.deepEqual(lines, ['The config my.json was changed: the bot now keeps listed 1.10.']);
    assert.equal(await turn(), null, 'once');
    f.now = JSON.stringify(JSON.parse(f.now), null, 2);
    await turn();
    assert.equal(await turn(), null);
    assert.deepEqual([f.wakes, lines.length], [1, 1]);
  });

  test('a read that takes long never holds up the loop, and only one is under way at a time', async () => {
    const { f, text, turn } = file();
    let open!: () => void;
    f.gate = new Promise<void>((r) => { open = r; });
    f.now = text({ offers: [{ ...C, price: '1.10' }] });
    for (let i = 0; i < 5; i++) assert.equal(await turn(), null);
    assert.equal(f.reads, 1);
    f.gate = null;
    open();
    await settle();
    assert.equal((await turn())!.offers[0]!.price, '1.10');
  });

  test('trouble is said once, and only when two reads in a row find it: a file caught half saved is not reported; the bot goes on, and a file put right counts', async () => {
    const { f, lines, text, turn } = file({ unfit: (c) => (c.offers.some((w) => w.symbol === 'RA') ? 'RA is off.' : null) });
    f.now = '{"network": "dev';
    await turn();
    f.now = text({});
    await turn();
    assert.deepEqual(lines, []);
    f.now = text({ offers: [{ ...C, price: 'cheap' }] });
    for (let i = 0; i < 4; i++) assert.equal(await turn(), null);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /^The config my\.json was changed, but it cannot be used: offers\[0\].* The bot goes on with the config it has\.$/);
    f.fails = new Error('no such file');
    for (let i = 0; i < 4; i++) await turn();
    assert.deepEqual(lines.slice(1), ['The config my.json could not be read again (no such file). The bot goes on with the config it has.']);
    f.fails = null;
    f.now = text({ dataDir: 'elsewhere', offers: [{ ...C, price: '1.10' }] });
    for (let i = 0; i < 4; i++) assert.equal(await turn(), null);
    assert.equal(lines.length, 3);
    assert.match(lines[2]!, /it also changes dataDir, which a bot takes up only at a start\. Nothing of it was taken up/);
    f.now = text({ offers: [{ symbol: 'RA', total: '6', min: '1', max: '2', price: '1.95' }] });
    for (let i = 0; i < 4; i++) assert.equal(await turn(), null);
    assert.deepEqual(lines.slice(3), ['The config my.json was changed, but this run cannot trade it: RA is off. The bot goes on with the config it has.']);
    f.now = text({ offers: [{ ...C, price: '1.10' }] });
    await turn();
    assert.equal((await turn())!.offers[0]!.price, '1.10');
    // The same trouble after a good change is said again.
    f.now = '{';
    for (let i = 0; i < 3; i++) await turn();
    assert.equal(lines.length, 6);
  });
});

describe('the documents', () => {
  const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const flat = (t: string) => t.replace(/\s+/g, ' ');
  const ex = read('examples/README.md');
  const sectionOf = (md: string, head: string): string => {
    const at = md.indexOf(`\n${head}\n`);
    assert.ok(at >= 0, head);
    const end = md.indexOf('\n## ', at + head.length);
    return md.slice(at, end < 0 ? md.length : end);
  };

  test('examples/README.md, "New prices while the bot runs": after the config; its example is a config; what it says needs a restart is every key a running bot does not take up', () => {
    const heads = [...ex.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
    const i = heads.indexOf('New prices while the bot runs');
    assert.deepEqual([heads[i - 1], heads[i + 1]], ['The config', 'Offers sized from the balances']);
    const section = sectionOf(ex, '## New prices while the bot runs');
    const cfg = parseHostedConfig({ network: 'mainnet', ...(JSON.parse(`{${/```json\n([\s\S]*?)```/.exec(section)![1]!}}`) as object) }, { apiKey: true });
    assert.deepEqual(cfg.offers.map((w) => [w.symbol, w.price, w.priceRange]), [['C', '1.05', { min: '1.00', max: '1.20' }]]);
    const text = flat(section);
    for (const s of [
      'takes up a change of `offers`, `bids` or `take` at once, with no restart, for every token.',
      'A take made before the change is accepted at the price its taker saw. One made after it at the old price is not, where that price is worse for the bot than the new one',
      `up to ${PRICE_CLOCK_MS / 1000} seconds between the two clocks count as before; for a price that was new when the bot started, none do.`,
      '**What needs a restart:** every other setting, and the first entry that tracks SOUL\'s price.',
      'and for one in which a bid stands at or above the bot\'s own sell of that token',
      '**Another `price`** is set on the listed offer in place',
      '**Other amounts, another token, another `mode` or other `follow` settings** make a new offer',
      'A take that waits on an offer the config no longer lists, as after new amounts, is not accepted'
    ]) assert.ok(text.includes(s), s);
    // The config table's keys: each is one the bot takes up while it runs, or one it names as needing a restart.
    const keys = [...sectionOf(ex, '## The config').matchAll(/^\| ((?:`\w+`(?:, )?)+) \|/gm)].flatMap((m) => [...m[1]!.matchAll(/`(\w+)`/g)].map((k) => k[1]!));
    assert.ok(keys.length >= 18, keys.join(', '));
    const base = parseBotConfig({ network: 'mainnet', keys: { pha: 'a', base: 'b' }, dataDir: 'd', offers: [C] });
    for (const k of keys) {
      const live = ['offers', 'bids', 'take'].includes(k);
      const changed = { ...base, [k]: live ? [] : 'another' } as unknown as BotConfig;
      assert.deepEqual(restartOnlyChanges(base, changed), live ? [] : [k]);
    }
  });

  test('the guide\'s following offer is one of C, the only token whose offers may follow for now, and it says so where the seller example follows with RA', () => {
    const config = sectionOf(ex, '## The config');
    const follow = [...config.matchAll(/`(\{"symbol": .*?"follow": \{.*?\}\})`/g)].map((m) => JSON.parse(m[1]!) as { symbol: string });
    assert.deepEqual(follow.map((w) => w.symbol), ['C']);
    parseHostedConfig({ network: 'mainnet', offers: follow }, { apiKey: true });
    assert.ok(flat(sectionOf(ex, '## What the two bots do')).includes('For now the board lets only an offer of C follow the reference price. It refuses the seller\'s RA offer (`FOLLOW_PAUSED`, reason `no_line`)'));
  });

  test('the changelog and the check table say it too', () => {
    const log = flat(sectionOf(read('CHANGELOG.md'), '## Unreleased'));
    for (const s of ['a running bot takes new prices with no restart, for every token.', '`POST /bots/<name>/prices` gives a running bot new prices with no deploy']) assert.ok(log.includes(s), s);
    assert.doesNotMatch(log, /No call can change what a bot trades/);
    const checks = read('docs/CHECKS.md');
    assert.match(checks, /\| 15 \|.*only when it was made before the replacement.*`replacedPrice`, `examples\/live-prices\.ts`/);
  });
});
