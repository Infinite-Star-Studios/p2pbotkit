/**
 * rebuy (examples/rebuy.ts, with sizeFromBalances in examples/seller-bot.ts):
 * the USDC of a token's sales kept, by percent, for the bids of the tokens
 * the owner names. Here the parts that need no kit:
 *
 *   - the config: absent, null and {} name nothing; an entry is kept as
 *     written, in the order of the text, its percents as basis points; every
 *     refusal word for word, and the order they are checked in (the shape
 *     entry by entry, then the sizing switch, then the tokens bought); the
 *     warnings for a token the config no longer sells and for a since still
 *     to come; the sizing words, as before without rebuy; the two templates;
 *   - the ledger: which sales count, from when and for how much (after the
 *     fee); lost sales; the keeper's claim; which buys are charged and which
 *     are given back (a buy never locked, at any status of a lost trade);
 *     only the trades of the bot's current addresses; events in time order,
 *     ties by trade id; the sales whose USDC is on its way; the same ledger
 *     in any order of the records; per bracket, its credits and what it
 *     counted;
 *   - percent splits: each bracket gets its percent of a sale, rounded down
 *     to a raw unit (what the rounding leaves stays shared); under 100% keeps
 *     only its percent; a buy takes from every bracket of its token, in order;
 *   - what the bot's own buys still take from its USDC (usdcStillOwed, as
 *     planSizes held it), and the words the bot says of rebuy;
 *   - the sizing (planSizes with brackets): the owner's case worked through
 *     (a SOUL sale's USDC goes to the SOUL bid, not to the C bid first in the
 *     config), listings kept as they are sharing what was kept by when each
 *     was listed, less what was spent of it, holdBack (after the orders),
 *     USDC under what is kept, recurring orders (held back as far as they
 *     may spend), listings a look leaves as they are, what no entry lists, a
 *     split sale; on random inputs, the plans of today without brackets or
 *     with every bracket at 0, and never more listed than the bot could
 *     fill, nor any bracket's USDC listed by a bid of another token; on
 *     random flows of sales, fills, runs of a buy order and deposits, a look
 *     made again at once that changes nothing, and a sale that makes no bid
 *     of another token list less;
 *   - the runner (trade() on a fake kit, in virtual time): the owner's case end
 *     to end, word for word, and the same without rebuy; a sale said once,
 *     and the look at the bids its USDC is kept for, at once for a bid
 *     without a listing and at most once every five minutes for a listed one;
 *     a session's start that reads nothing; the wait while a sale's USDC is
 *     on its way, for ten minutes at most from the first of sales that
 *     follow each other, and three minutes at most for a listed bid; recurring
 *     buy orders lowered, held or left as written; the accept guard, beside
 *     the guard of the entries that track a price, with takes that wait at
 *     once (counted once accepted), a buy order being placed, a take sent
 *     with no answer yet, what the USDC covers of what is kept, and the look
 *     a held take asks for; the dry run, at its own time; what a start says;
 *   - the documents: examples/README.md's row and section, with the accept
 *     guard; cloudflare/README.md; the changelog's bullet. Every example in
 *     them is a config rebuy takes, and every sentence they quote is the
 *     bot's own.
 *
 * Addresses are made on the spot. Nothing is read but the two templates and
 * the documents, and nothing is sent: the runner's kit is a fake that
 * records every call.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { PhantasmaKeys } from 'phantasma-sdk-ts';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { SafetyError, BoardError, tokenOf, tokenToRaw, usdcToRaw, type LocalOffer, type LocalTrade, type Network, type OfferInput, type Policy } from '../src/index.js';
import type { Offer, Trade } from '../src/types.js';
import { netOf, usdcFor } from '../src/rules.js';
import { MAX_FEE_BPS, P2P_TOKENS } from '../src/pins.js';
import type { PhaBalances } from '../src/pha.js';
import {
  parseBotConfig, parseHostedConfig, sizingWords, planSizes, plainAmount, trade, botPolicy, dryRunRest, SESSION_PAUSED,
  type HostedBotConfig, type BotOffer, type BotKit, type SizeInput, type SizePlan, type SizedListing, type TakeOrder
} from '../examples/seller-bot.js';
import {
  parseRebuy, rebuyBrackets, rebuyWarnings, rebuyLedger, usdcStillOwed, keptClause, keptWords, saleWords, rebuyDryRunLine, pctText,
  lockInDoubt, lockNeverLanded, rebuySharedWords, waitingClause, REBUY_LOST, REBUY_PAID, ON_ITS_WAY_MS, type RebuyBracket, type RebuyLedger, type RebuyRoute
} from '../examples/rebuy.js';

const newPha = () => PhantasmaKeys.generate().Address.Text;
const newBase = () => privateKeyToAccount(generatePrivateKey()).address;

/** The bot's own addresses, as the kit gives them (the Base one checksummed). */
const ADDR = { pha: newPha(), base: newBase() };
const SINCE = '2026-12-07T00:00:00Z';
const T0 = Date.parse(SINCE);
const MIN = 60_000;

const hosted = (o: Record<string, unknown>): HostedBotConfig => parseHostedConfig({ network: 'devnet', ...o }, { apiKey: false });
const SELL_SOUL = { symbol: 'SOUL', total: '50000', min: '1000', max: '20000', price: '0.0030' };
const BUY_C = { symbol: 'C', total: '1000', min: '2', max: '200', price: '0.98' };
const BUY_SOUL = { symbol: 'SOUL', total: '200000', min: '1000', max: '20000', price: '0.0028' };
const SELL_C = { symbol: 'C', total: '9000', min: '5', max: '9000', price: '1.03' };
const SELL_RA = { symbol: 'RA', total: '100', min: '1', max: '50', price: '1.10' };
const BUY_RA = { symbol: 'RA', total: '100', min: '2', max: '50', price: '0.95' };
/** Recurring orders: a buy of RA from the asks (maxPrice), a sell of RA or of C into the bids (minPrice). */
const BUY_RA_ORDER = { symbol: 'RA', amount: '10', maxPrice: '1.10', everyS: 60 };
const SELL_RA_ORDER = { symbol: 'RA', amount: '10', minPrice: '1.05', everyS: 60 };
const SELL_C_ORDER = { symbol: 'C', amount: '10', minPrice: '1.05', everyS: 60 };
/** The owner's market bot (a SOUL sell offer, then a C bid and a SOUL bid, sized from the balances) with this `rebuy`. */
const market = (rebuy: unknown, o: Record<string, unknown> = {}): HostedBotConfig => hosted({ offers: [SELL_SOUL], bids: [BUY_C, BUY_SOUL], sizeFromBalances: true, holdBack: { SOUL: '2' }, rebuy, ...o });
/** An entry that keeps all of the USDC of SOUL sales to buy SOUL. */
const SOUL_ENTRY = { buy: { SOUL: 100 }, since: SINCE };

/** The text of the BAD_CONFIG a call throws; the test fails when it throws nothing, or something else. */
function refusal(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    assert.ok(e instanceof SafetyError && e.code === 'BAD_CONFIG', `not a BAD_CONFIG: ${String(e)}`);
    return e.detail;
  }
  return assert.fail('the config was taken');
}

/** Every refusal of `rebuy`, word for word. */
const M = {
  notObject: 'rebuy is an object such as {"SOUL": {"buy": {"SOUL": 100}, "since": "2026-12-07T00:00:00Z"}}: by token sold, the percent of its USDC kept to buy each token.',
  key: (k: string) => `rebuy has an unknown key "${k}" (allowed: C, RA, TAZ, SOUL, KCAL).`,
  entry: (k: string) => `rebuy.${k} is an object such as {"buy": {"SOUL": 100}, "since": "2026-12-07T00:00:00Z"}.`,
  entryKey: (k: string, x: string) => `rebuy.${k} has an unknown key "${x}" (allowed: buy, since).`,
  buy: (k: string) => `rebuy.${k}.buy is an object such as {"SOUL": 100} or {"RA": 50, "C": 50}: the percent of the USDC of ${k} sales kept to buy each token.`,
  buyKey: (k: string, x: string) => `rebuy.${k}.buy has an unknown key "${x}" (allowed: C, RA, TAZ, SOUL, KCAL).`,
  percent: (k: string, s: string) => `rebuy.${k}.buy.${s} is a percent above 0 and at most 100, with at most two decimals, written as a number without a sign, such as 50.`,
  sum: (k: string, pct: string) => `rebuy.${k}.buy adds up to ${pct}%: the percents of one entry add up to 100 at most (what is not kept is shared by every bid).`,
  since: (k: string) => `rebuy.${k}.since is the time ${k} sales count from, as text with its zone, such as "2026-12-07T00:00:00Z".`,
  sizing: 'rebuy needs "sizeFromBalances": true: without it every bid lists its total whatever the USDC, so no sale\'s USDC can be kept.',
  spender: (k: string, s: string) => `rebuy.${k}.buy names ${s}, but the config has no bid and no buy order for ${s} (bids, or take with maxPrice): its USDC would be kept for nothing.`
};

describe('rebuy: the config', () => {
  test('C1: absent, null and {} name nothing, with or without sizeFromBalances; an entry is kept as written, in the order of the text, its percents as basis points; a since with its zone, with or without seconds and milliseconds', () => {
    for (const v of [undefined, null, {}]) assert.deepEqual(parseRebuy(v), {});
    assert.deepEqual(hosted({ offers: [SELL_C] }).rebuy, {}, 'absent');
    assert.deepEqual(hosted({ offers: [SELL_C], rebuy: null }).rebuy, {}, 'null is the default, as for every key');
    assert.deepEqual(hosted({ offers: [SELL_C], rebuy: {} }).rebuy, {}, '{} needs no sizeFromBalances');
    const later = '2026-12-07T01:00:00.250+01:00';
    const cfg = market({ SOUL: SOUL_ENTRY, C: { buy: { RA: 50, C: 50 }, since: later } }, { take: [BUY_RA_ORDER] });
    assert.deepEqual(cfg.rebuy, { SOUL: { buy: { SOUL: 10_000 }, since: SINCE }, C: { buy: { RA: 5000, C: 5000 }, since: later } }, 'since as written');
    assert.deepEqual(Object.keys(cfg.rebuy), ['SOUL', 'C']);
    assert.deepEqual(Object.keys(cfg.rebuy.C!.buy), ['RA', 'C'], 'the order of the text');
    assert.deepEqual(rebuyBrackets(cfg.rebuy), [{ key: 'SOUL', buys: 'SOUL', bps: 10_000 }, { key: 'C', buys: 'RA', bps: 5000 }, { key: 'C', buys: 'C', bps: 5000 }], 'the entries in order, then each entry\'s tokens in order');
    // A percent above 0 and at most 100, with at most two decimals: whole basis points.
    const bps = (p: number) => parseRebuy({ SOUL: { buy: { SOUL: p }, since: SINCE } }).SOUL!.buy.SOUL;
    assert.deepEqual([100, 50, 50.5, 33.33, 12.25, 0.01].map(bps), [10_000, 5000, 5050, 3333, 1225, 1]);
    assert.deepEqual(parseRebuy({ C: { buy: { C: 33.33, RA: 33.33, SOUL: 33.34 }, since: SINCE } }).C!.buy, { C: 3333, RA: 3333, SOUL: 3334 }, 'exactly 100');
    assert.deepEqual(parseRebuy({ C: { buy: { RA: 40 }, since: SINCE } }).C!.buy, { RA: 4000 }, 'under 100: the rest stays shared');
    for (const since of ['2026-12-07T02:00+02:00', '2026-12-06T19:00:00-05:00', '2026-12-07T00:00Z', '2026-12-07T00:00:00.5Z', '2026-12-07T00:00:00.123Z', '2028-02-29T00:00:00Z']) {
      assert.equal(parseRebuy({ SOUL: { buy: { SOUL: 100 }, since } }).SOUL!.since, since, since);
    }
    // The owner's market bot on mainnet; a config of files takes the same key.
    const owner = { offers: [SELL_SOUL], bids: [BUY_C, BUY_SOUL], sizeFromBalances: true, holdBack: { SOUL: '2' }, rebuy: { SOUL: SOUL_ENTRY } };
    assert.deepEqual(parseHostedConfig({ network: 'mainnet', ...owner }, { apiKey: false }).rebuy, { SOUL: { buy: { SOUL: 10_000 }, since: SINCE } });
    assert.deepEqual(parseBotConfig({ network: 'devnet', keys: { pha: 'a', base: 'b' }, dataDir: 'd', ...owner }).rebuy, { SOUL: { buy: { SOUL: 10_000 }, since: SINCE } });
  });

  test('C2: every refusal, word for word; the first problem in order: the shape entry by entry, then the sizing switch, then the tokens bought; a token bought needs a bid or a buy order (a sell offer or a sell order is none)', () => {
    const bad = (rebuy: unknown, text: string, o: Record<string, unknown> = {}) => assert.equal(refusal(() => market(rebuy, o)), text, JSON.stringify(rebuy) ?? String(rebuy));
    for (const v of [[], ['SOUL'], 'SOUL', 1, true]) bad(v, M.notObject);
    for (const k of ['USDC', 'soul', 'BTC', 'constructor', '']) bad({ [k]: SOUL_ENTRY }, M.key(k));
    bad(JSON.parse(`{"__proto__": ${JSON.stringify(SOUL_ENTRY)}}`), M.key('__proto__'));
    for (const v of [null, [], ['SOUL'], 'SOUL', 100]) bad({ SOUL: v }, M.entry('SOUL'));
    bad({ SOUL: { ...SOUL_ENTRY, into: 'SOUL' } }, M.entryKey('SOUL', 'into'));
    for (const v of [undefined, null, [], ['SOUL'], 'SOUL', 100, {}]) bad({ SOUL: { buy: v, since: SINCE } }, M.buy('SOUL'));
    bad({ SOUL: { since: SINCE } }, M.buy('SOUL'));
    for (const k of ['USDC', 'soul', 'constructor']) bad({ SOUL: { buy: { [k]: 100 }, since: SINCE } }, M.buyKey('SOUL', k));
    for (const v of [0, -0, -50, 100.01, 101, 33.333, 0.001, 1e-7, '50', null, true, Infinity, NaN, [50]]) bad({ SOUL: { buy: { SOUL: 50, RA: v }, since: SINCE } }, M.percent('SOUL', 'RA'));
    // The percents of one entry add up to 100 at most: what is left is shared.
    bad({ SOUL: { buy: { SOUL: 70, RA: 50 }, since: SINCE } }, M.sum('SOUL', '120'));
    bad({ SOUL: { buy: { SOUL: 100, RA: 0.5 }, since: SINCE } }, M.sum('SOUL', '100.5'));
    bad({ C: { buy: { C: 33.34, RA: 33.33, SOUL: 33.34 }, since: SINCE } }, M.sum('C', '100.01'));
    for (const v of [undefined, null, '', 1_796_601_600_000, '2026-12-07T00:00:00', '2026-12-07', '2026-12-07 00:00:00Z', 'yesterday', '2026-02-30T00:00:00Z', '2026-02-29T00:00:00Z',
      '2026-13-01T00:00:00Z', '2026-12-07T25:00:00Z', '2026-12-07T00:00:00+24:00', '2026-12-07T00:00:00.1234Z']) {
      bad({ SOUL: { buy: { SOUL: 100 }, since: v } }, M.since('SOUL'));
    }
    bad({ SOUL: SOUL_ENTRY }, M.sizing, { sizeFromBalances: false });
    bad({ SOUL: SOUL_ENTRY }, M.sizing, { sizeFromBalances: null });
    bad({ SOUL: { buy: { SOUL: 50, RA: 50 }, since: SINCE } }, M.spender('SOUL', 'RA'));
    bad({ SOUL: { buy: { SOUL: 50, RA: 50 }, since: SINCE } }, M.spender('SOUL', 'RA'), { offers: [SELL_SOUL, SELL_RA] });
    bad({ SOUL: { buy: { SOUL: 50, RA: 50 }, since: SINCE } }, M.spender('SOUL', 'RA'), { take: [SELL_RA_ORDER] });
    // A bid of the token, or a buy order alone, spends it.
    assert.deepEqual(market({ SOUL: { buy: { SOUL: 50, RA: 50 }, since: SINCE } }, { take: [BUY_RA_ORDER] }).rebuy.SOUL!.buy, { SOUL: 5000, RA: 5000 });
    assert.deepEqual(market({ SOUL: { buy: { SOUL: 50, RA: 50 }, since: SINCE } }, { bids: [BUY_C, BUY_SOUL, BUY_RA] }).rebuy.SOUL!.buy, { SOUL: 5000, RA: 5000 });
    // The first problem found: the shape, entry by entry in the order of the text, each entry's keys in order and then
    // their sum, then since; then the sizing switch; then the tokens bought, entry by entry.
    bad({ USDC: SOUL_ENTRY, SOUL: { buy: {} } }, M.key('USDC'));
    bad({ SOUL: { buy: {}, since: SINCE }, USDC: SOUL_ENTRY }, M.buy('SOUL'));
    bad({ SOUL: { into: 1, buy: [] } }, M.entryKey('SOUL', 'into'));
    bad({ SOUL: { buy: [], since: 'yesterday' } }, M.buy('SOUL'));
    bad({ SOUL: { buy: { SOUL: 100, RA: 50, USDC: 1 }, since: SINCE } }, M.buyKey('SOUL', 'USDC'));
    bad({ SOUL: { buy: { SOUL: 120 }, since: 'yesterday' } }, M.percent('SOUL', 'SOUL'));
    bad({ SOUL: { buy: { SOUL: 70, RA: 50 }, since: 'yesterday' } }, M.sum('SOUL', '120'));
    bad({ SOUL: { buy: { RA: 100 } } }, M.since('SOUL'), { sizeFromBalances: false });
    bad({ SOUL: { buy: { RA: 100 }, since: SINCE } }, M.sizing, { sizeFromBalances: false });
    bad({ SOUL: { buy: { KCAL: 50, RA: 50 }, since: SINCE } }, M.spender('SOUL', 'KCAL'));
    bad({ SOUL: SOUL_ENTRY, C: { buy: { RA: 100 }, since: SINCE }, TAZ: { buy: { KCAL: 100 }, since: SINCE } }, M.spender('C', 'RA'));
    // The machine's config says the same.
    assert.equal(refusal(() => parseBotConfig({ network: 'devnet', keys: { pha: 'a', base: 'b' }, dataDir: 'd', offers: [SELL_C], rebuy: { C: { buy: { C: 100 }, since: SINCE } } })), M.sizing);
  });

  test('C3: rebuyWarnings: an entry whose token the config sells in no offer and by no sell order is taken, and said; a sell order alone or a sell offer is a sale', () => {
    const C_ENTRY = { C: { buy: { C: 50, RA: 50 }, since: SINCE } };
    assert.deepEqual(rebuyWarnings(market(C_ENTRY, { take: [BUY_RA_ORDER] })), [
      'rebuy.C: the config sells no C (no entry in offers and no sell order in take), so no new sale adds to it; what it kept from earlier sales is still kept to buy C and RA.'
    ]);
    assert.deepEqual(rebuyWarnings(market(C_ENTRY, { take: [BUY_RA_ORDER, SELL_C_ORDER] })), [], 'a sell order alone');
    assert.deepEqual(rebuyWarnings(market(C_ENTRY, { offers: [SELL_SOUL, SELL_C], take: [BUY_RA_ORDER] })), [], 'a sell offer');
    assert.deepEqual(rebuyWarnings(market({ SOUL: SOUL_ENTRY })), [], 'the owner\'s SOUL entry: the bot sells SOUL');
    // A bid or a buy order of the token sells none of it.
    assert.deepEqual(rebuyWarnings(market({ SOUL: SOUL_ENTRY, RA: { buy: { SOUL: 100 }, since: SINCE } }, { bids: [BUY_C, BUY_SOUL, BUY_RA], take: [BUY_RA_ORDER] })), [
      'rebuy.RA: the config sells no RA (no entry in offers and no sell order in take), so no new sale adds to it; what it kept from earlier sales is still kept to buy SOUL.'
    ]);
    assert.deepEqual(rebuyWarnings(market(null)), []);
    // A config kept before the key existed (a host runs an orphan's kept config as it is).
    const { rebuy: _rebuy, ...kept } = market(null);
    assert.deepEqual(rebuyWarnings(kept), []);
  });

  test('K8: rebuyWarnings, given the time: an entry whose since is still to come is said with its time, after the entry\'s other warning; at its since, after it, or without a time, nothing of it', () => {
    const LATER = '2026-12-08T00:00:00Z';
    const at = Date.parse(LATER);
    const cfg = market({ SOUL: { buy: { SOUL: 100 }, since: LATER }, C: { buy: { C: 100 }, since: LATER } });
    const SELLS_NO_C = 'rebuy.C: the config sells no C (no entry in offers and no sell order in take), so no new sale adds to it; what it kept from earlier sales is still kept to buy C.';
    assert.deepEqual(rebuyWarnings(cfg, at - 1), [
      'rebuy.SOUL: its since (2026-12-08T00:00:00Z) is still to come: no SOUL sale counts before it.',
      SELLS_NO_C,
      'rebuy.C: its since (2026-12-08T00:00:00Z) is still to come: no C sale counts before it.'
    ]);
    assert.deepEqual(rebuyWarnings(cfg, at), [SELLS_NO_C]);
    assert.deepEqual(rebuyWarnings(cfg, at + MIN), [SELLS_NO_C]);
    assert.deepEqual(rebuyWarnings(cfg), [SELLS_NO_C], 'without a time');
    // A since in another zone is the time it names, and is said as written.
    const zoned = market({ SOUL: { buy: { SOUL: 100 }, since: '2026-12-08T01:00:00+01:00' } });
    assert.deepEqual(rebuyWarnings(zoned, at - 1), ['rebuy.SOUL: its since (2026-12-08T01:00:00+01:00) is still to come: no SOUL sale counts before it.']);
    assert.deepEqual(rebuyWarnings(zoned, at), []);
    assert.deepEqual(rebuyWarnings(market(null), 0), [], 'without rebuy');
  });

  test('C4: the sizing words say what rebuy keeps after what is held back, percents without trailing zeros; without rebuy they are as before', () => {
    const before = 'Sizes its offers from the balances, looking every 3600 s: each offer lists what the bot holds (a buy offer: what its USDC covers), at most its total; it holds back 2 SOUL';
    assert.equal(sizingWords({ holdBack: { SOUL: '2' } }), before);
    assert.equal(sizingWords({ holdBack: { SOUL: '2' }, rebuy: {} }), before);
    assert.equal(sizingWords(market(null)), before);
    const { rebuy: _rebuy, ...kept } = market(null);
    assert.equal(sizingWords(kept), before, 'a config kept before the key existed');
    assert.equal(sizingWords(market({ SOUL: SOUL_ENTRY })), `${before}; it keeps the USDC of its SOUL sales to buy SOUL (rebuy)`);
    assert.equal(sizingWords(market({ SOUL: SOUL_ENTRY }), 'mUSDC'), `${before.replace('its USDC', 'its mUSDC')}; it keeps the mUSDC of its SOUL sales to buy SOUL (rebuy)`);
    assert.equal(sizingWords(market({ SOUL: { buy: { SOUL: 50 }, since: SINCE } })), `${before}; it keeps 50% of the USDC of its SOUL sales to buy SOUL (rebuy)`);
    assert.equal(sizingWords(market({ C: { buy: { C: 50, RA: 50 }, since: SINCE } }, { take: [BUY_RA_ORDER] })), `${before}; it keeps 50% of the USDC of its C sales to buy C and 50% to buy RA (rebuy)`);
    assert.equal(sizingWords(market({ SOUL: SOUL_ENTRY, C: { buy: { C: 50, RA: 50 }, since: SINCE } }, { take: [BUY_RA_ORDER] })),
      `${before}; it keeps the USDC of its SOUL sales to buy SOUL, and 50% of the USDC of its C sales to buy C and 50% to buy RA (rebuy)`);
    assert.equal(sizingWords(market({ C: { buy: { C: 33.33, RA: 33.33, SOUL: 33.34 }, since: SINCE } }, { take: [BUY_RA_ORDER] })),
      `${before}; it keeps 33.33% of the USDC of its C sales to buy C, 33.33% to buy RA and 33.34% to buy SOUL (rebuy)`);
    assert.equal(sizingWords(market({ SOUL: SOUL_ENTRY, C: { buy: { C: 100 }, since: SINCE }, RA: { buy: { C: 12.5 }, since: SINCE } })),
      `${before}; it keeps the USDC of its SOUL sales to buy SOUL, the USDC of its C sales to buy C, and 12.5% of the USDC of its RA sales to buy C (rebuy)`);
    assert.deepEqual([5000, 3333, 5050, 1, 10, 10_000, 12_000, 10_001].map(pctText), ['50', '33.33', '50.5', '0.01', '0.1', '100', '120', '100.01']);
  });

  test('the templates have "rebuy": {} right after "holdBack": {}: they keep nothing', async () => {
    const machine = JSON.parse(await readFile(new URL('../examples/market.mainnet.example.json', import.meta.url), 'utf8')) as Record<string, unknown>;
    const fleet = JSON.parse(await readFile(new URL('../cloudflare/bots.example.json', import.meta.url), 'utf8')) as Record<string, Record<string, unknown>>;
    for (const raw of [machine, fleet.market!]) {
      const keys = Object.keys(raw);
      assert.equal(keys[keys.indexOf('holdBack') + 1], 'rebuy');
      assert.deepEqual(raw.rebuy, {});
    }
    assert.deepEqual(parseBotConfig(machine).rebuy, {});
    assert.deepEqual(parseHostedConfig(fleet.market, { apiKey: false }).rebuy, {});
  });
});

describe('rebuy: the ledger', () => {
  const LOCK = `0x${'22'.repeat(32)}`;
  const REFUND = `0x${'44'.repeat(32)}`;
  const PHA_REFUND = '5A'.repeat(32);
  /** One of the bot's own trades, as the ledger reads it. */
  const tradeOf = (o: Partial<LocalTrade>): LocalTrade => ({
    id: 1, network: 'devnet', offerId: 1, role: 'S', maker: true, symbol: 'SOUL', taz: '0', usdc: '0', price: '0',
    myPha: ADDR.pha, myBase: ADDR.base.toLowerCase(), txs: {}, createdAt: T0, updatedAt: T0, ...o
  });
  /** Trade #id: 10,050.251 SOUL sold at 0.0030 (30,150,753 raw USDC at a fee of 50 bps: 30 USDC after the fee), its secret sent `at`. */
  const sale = (id: number, at: number, o: Partial<LocalTrade> = {}) => tradeOf({
    id, role: 'S', symbol: 'SOUL', taz: '1005025100000', usdc: '30150753', feeShown: 50, secretSentAt: at, createdAt: at - MIN, updatedAt: at, ...o
  });
  /** Trade #id: 29.272576 C sold (10,050,251 raw USDC at 50 bps: 10 USDC after the fee), its secret sent `at`. */
  const cSale = (id: number, at: number, o: Partial<LocalTrade> = {}) => sale(id, at, { symbol: 'C', taz: '29272576', usdc: '10050251', ...o });
  /** Trade #id: a take on the bot's bid of `symbol` for `usdc` raw USDC, made `at`, its USDC lock sent. */
  const buyOf = (id: number, at: number, symbol: string, usdc: string, o: Partial<LocalTrade> = {}) => tradeOf({
    id, role: 'B', symbol, usdc, createdAt: at, updatedAt: at, txs: { baseLock: LOCK }, ...o
  });
  const SOUL_ONLY = parseRebuy({ SOUL: SOUL_ENTRY });
  const ledgerOf = (trades: readonly LocalTrade[], rebuy: Readonly<Record<string, RebuyRoute>> = SOUL_ONLY, now?: number): RebuyLedger => rebuyLedger({ network: 'devnet', rebuy, trades, address: ADDR, now });
  const left = (trades: readonly LocalTrade[], rebuy?: Readonly<Record<string, RebuyRoute>>): bigint[] => ledgerOf(trades, rebuy).brackets.map((b) => b.left);

  test('L1: a sale counts from its secretSentAt, at or after since, for its USDC after the fee; not before since, on another network, from another Phantasma address, or of a token without an entry', () => {
    assert.equal(netOf(30_150_753n, 50), 30_000_000n);
    const l = ledgerOf([sale(812, T0 + 20 * MIN)]);
    assert.deepEqual(l.brackets, [{ key: 'SOUL', buys: 'SOUL', bps: 10_000, left: 30_000_000n, credits: [{ id: 812, at: T0 + 20 * MIN, usdc: 30_000_000n }], counted: { sales: 1, buys: 0 } }]);
    assert.deepEqual(l.sales, [{ id: 812, key: 'SOUL', taz: 1_005_025_100_000n, net: 30_000_000n, at: T0 + 20 * MIN, endedAt: null }]);
    assert.deepEqual(left([sale(812, T0)]), [30_000_000n], 'at since itself');
    assert.deepEqual(left([sale(812, T0)], parseRebuy({ SOUL: { buy: { SOUL: 100 }, since: '2026-12-07T01:00+01:00' } })), [30_000_000n], 'since is read with its zone');
    assert.deepEqual(left([sale(812, T0)], parseRebuy({ SOUL: { buy: { SOUL: 100 }, since: '2026-12-07T00:00:00.001Z' } })), [0n]);
    for (const [r, why] of [
      [sale(812, T0 - 1), 'one ms before since'],
      [sale(812, T0 + MIN, { network: 'mainnet' }), 'another network'],
      [sale(812, T0 + MIN, { myPha: newPha() }), 'another Phantasma address'],
      [cSale(812, T0 + MIN), 'a token without an entry'],
      [buyOf(812, T0 + MIN, 'SOUL', '30150753', { secretSentAt: T0 + MIN }), 'a buy']
    ] as const) {
      const x = ledgerOf([r]);
      assert.deepEqual([x.brackets[0]!.left, x.sales, x.onItsWay], [0n, [], []], why);
    }
    // Without feeShown (a sale's secret never leaves the kit without it), the largest fee.
    assert.deepEqual(left([sale(812, T0, { feeShown: undefined })]), [netOf(30_150_753n, MAX_FEE_BPS)]);
    assert.equal(netOf(30_150_753n, MAX_FEE_BPS), 29_547_738n);
  });

  test('L2: a lost sale counts for nothing, its secret sent or not: its tokens came back (refundPha), or the board says refunding, refunded, cancelled or expired', () => {
    assert.deepEqual([...REBUY_LOST], ['refunding', 'refunded', 'cancelled', 'expired']);
    assert.ok(Object.isFrozen(REBUY_LOST) && Object.isFrozen(REBUY_PAID));
    const lost: Array<Partial<LocalTrade>> = [
      { txs: { refundPha: PHA_REFUND } }, { status: 'refunding' }, { status: 'refunded' }, { status: 'cancelled' }, { status: 'expired' },
      { status: 'refunded', endedAt: T0 + 9 * MIN }, { txs: { refundPha: PHA_REFUND }, status: 'done', endedAt: T0 + 9 * MIN }
    ];
    for (const o of lost) {
      const x = ledgerOf([sale(812, T0 + MIN, o)]);
      assert.deepEqual([x.brackets[0]!.left, x.brackets[0]!.counted, x.sales, x.onItsWay], [0n, { sales: 0, buys: 0 }, [], []], JSON.stringify(o));
    }
  });

  test('L3: a sale whose secret the kit never sent (the keeper claimed first) counts at its end with a paid status; revealed, no status, or no end does not', () => {
    assert.deepEqual([...REBUY_PAID], ['base_claimed', 'payout_pending', 'done']);
    for (const status of REBUY_PAID) {
      const x = ledgerOf([sale(812, T0, { secretSentAt: undefined, endedAt: T0 + 5 * MIN, status })]);
      assert.deepEqual(x.brackets[0]!.credits, [{ id: 812, at: T0 + 5 * MIN, usdc: 30_000_000n }], status);
      assert.deepEqual(x.onItsWay, [], 'ended: its USDC is in');
    }
    const none: Array<Partial<LocalTrade>> = [
      { status: 'revealed', endedAt: T0 + 5 * MIN }, { endedAt: T0 + 5 * MIN }, { status: 'done' }, { status: 'done', endedAt: T0 - 1 }
    ];
    for (const o of none) assert.deepEqual(left([sale(812, T0, { secretSentAt: undefined, ...o })]), [0n], JSON.stringify(o));
  });

  test('L4: a buy of a token a bracket buys is charged from its createdAt; given back on a refund of its USDC sent, no lock and over, no lock and cancelled or expired, or ended refunded or cancelled; a completed buy stays charged', () => {
    const sold = sale(812, T0 + MIN);
    const at = T0 + 2 * MIN;
    const charged: Array<[Partial<LocalTrade>, string]> = [
      [{}, 'its lock sent'],
      [{ txs: {}, status: 'requested' }, 'no lock yet, the take still running: its USDC is owed'],
      [{ status: 'done', endedAt: T0 + 9 * MIN }, 'done, with its lock'],
      [{ status: 'cancelled' }, 'its lock sent and the board says cancelled, not ended: charged until its refund']
    ];
    for (const [o, why] of charged) {
      const [b] = ledgerOf([sold, buyOf(813, at, 'SOUL', '14000000', o)]).brackets;
      assert.deepEqual([b!.left, b!.counted], [16_000_000n, { sales: 1, buys: 1 }], why);
    }
    const givenBack: Array<[Partial<LocalTrade>, string]> = [
      [{ txs: { baseLock: LOCK, refundBase: REFUND }, status: 'refunding' }, 'a refund of its USDC sent'],
      [{ txs: {}, endedAt: T0 + 3 * MIN }, 'no lock, and over'],
      [{ txs: {}, status: 'cancelled' }, 'no lock, cancelled while not ended'],
      [{ txs: {}, status: 'expired' }, 'no lock, expired while not ended'],
      [{ status: 'refunded', endedAt: T0 + 9 * MIN }, 'ended refunded'],
      [{ status: 'cancelled', endedAt: T0 + 9 * MIN }, 'ended cancelled'],
      [{ myBase: newBase().toLowerCase() }, 'another Base address'],
      [{ network: 'mainnet' }, 'another network'],
      [{ symbol: 'C' }, 'a token no bracket buys']
    ];
    for (const [o, why] of givenBack) {
      const [b] = ledgerOf([sold, buyOf(813, at, 'SOUL', '14000000', o)]).brackets;
      assert.deepEqual([b!.left, b!.counted], [30_000_000n, { sales: 1, buys: 0 }], why);
    }
    // Never below 0: a buy larger than what is kept takes it all, the rest from the shared USDC.
    assert.deepEqual(left([sold, buyOf(813, at, 'SOUL', '45000000')]), [0n]);
  });

  test('review R1-3: a buy whose USDC was never locked is given back once the board says refunding, refunded, cancelled or expired, its record ended or not (at refunding the lock window has closed, and the seller\'s tokens come back hours later), and its USDC is not owed either; with its lock sent, refunding keeps it charged until its USDC comes back', () => {
    const sold = sale(812, T0 + MIN);
    const at = T0 + 2 * MIN;
    for (const status of REBUY_LOST) {
      const buy = buyOf(813, at, 'SOUL', '14000000', { txs: {}, status });
      const [b] = ledgerOf([sold, buy]).brackets;
      assert.deepEqual([b!.left, b!.counted], [30_000_000n, { sales: 1, buys: 0 }], status);
      assert.equal(usdcStillOwed([buy], ADDR.base.toLowerCase()), 0n, status);
    }
    assert.deepEqual(left([sold, buyOf(813, at, 'SOUL', '14000000', { status: 'refunding' })]), [16_000_000n], 'its lock sent');
  });

  test('review R1-4: a trade counts only when it was made with both of the bot\'s addresses now: a sale paid to another Base address (before a change of the Base key) counts for nothing, as the buys made from there, and a buy made from another Phantasma address takes nothing', () => {
    const oldBase = newBase().toLowerCase();
    const x = ledgerOf([sale(811, T0 + MIN, { myBase: oldBase }), sale(812, T0 + 3 * MIN, { myBase: oldBase, endedAt: undefined }), buyOf(813, T0 + 2 * MIN, 'SOUL', '30000000', { myBase: oldBase })], SOUL_ONLY, T0 + 4 * MIN);
    assert.deepEqual([x.brackets[0]!.left, x.brackets[0]!.counted, x.sales, x.onItsWay], [0n, { sales: 0, buys: 0 }, [], []]);
    const sold = sale(814, T0 + MIN);
    assert.deepEqual(left([sold, buyOf(815, T0 + 2 * MIN, 'SOUL', '14000000', { myPha: newPha() })]), [30_000_000n], 'a buy from another Phantasma address');
    assert.deepEqual(left([sold, buyOf(815, T0 + 2 * MIN, 'SOUL', '14000000')]), [16_000_000n], 'the same buy from the bot\'s addresses');
  });

  test('review R1-17: a buy with its lock sent whose record ended at a status neither paid nor lost (the board was not read at its end) stays charged: the record does not say whether its USDC came back', () => {
    const sold = sale(812, T0 + MIN);
    for (const status of ['base_locked', 'pha_locked', 'accepted', undefined] as const) {
      assert.deepEqual(left([sold, buyOf(813, T0 + 2 * MIN, 'SOUL', '14000000', { status, endedAt: T0 + 9 * MIN })]), [16_000_000n], String(status));
    }
  });

  test('review R2-4: waitingFrom, from the records alone, is the time the sales whose USDC has been on its way without a break up to now count from: a sale whose USDC sets out before the one before it came in follows on, one that sets out after starts a new wait; null when none is on its way, or no time is given', () => {
    // Trade #811's USDC is on its way from 00:01 to 00:07; trade #812's sets out at 00:06, before #811's came in.
    const first = sale(811, T0 + MIN, { status: 'done', endedAt: T0 + 7 * MIN });
    const next = sale(812, T0 + 6 * MIN);
    const l = ledgerOf([first, next], SOUL_ONLY, T0 + 9 * MIN);
    assert.deepEqual([l.waitingFrom, l.onItsWay.map((x) => x.id)], [T0 + MIN, [812]]);
    // A session that starts later finds the same time, until the wait ends.
    assert.equal(ledgerOf([first, next], SOUL_ONLY, T0 + 10 * MIN + 59_000).waitingFrom, T0 + MIN);
    assert.equal(ledgerOf([first, next]).waitingFrom, null, 'no time given');
    // Set out at 00:08, after #811's USDC came in: a new wait.
    assert.equal(ledgerOf([first, sale(812, T0 + 8 * MIN)], SOUL_ONLY, T0 + 9 * MIN).waitingFrom, T0 + 8 * MIN);
    assert.equal(ledgerOf([first], SOUL_ONLY, T0 + 9 * MIN).waitingFrom, null, 'nothing on its way');
    // A sale's USDC is on its way ON_ITS_WAY_MS at most from its secret, its trade ended or not; a secret still to come is not counted.
    assert.equal(ledgerOf([sale(812, T0 + MIN)], SOUL_ONLY, T0 + MIN + ON_ITS_WAY_MS - 1).waitingFrom, T0 + MIN);
    assert.equal(ledgerOf([sale(812, T0 + MIN)], SOUL_ONLY, T0 + MIN + ON_ITS_WAY_MS).waitingFrom, null);
    assert.equal(ledgerOf([first, sale(812, T0 + 30 * MIN)], SOUL_ONLY, T0 + 9 * MIN).waitingFrom, null);
  });

  test('review R2-5: a buy whose USDC lock may never have landed (lockInDoubt: over without its tokens, not ended, no refund sent) is given back when its journal says every lock was not sent or failed (lockNeverLanded, rebuyLedger\'s unlocked); a lock confirmed, still open, or not read stays charged', () => {
    const sold = sale(812, T0 + MIN);
    const buy = buyOf(821, T0 + 2 * MIN, 'SOUL', '14000000', { status: 'refunding' });
    assert.equal(lockInDoubt(buy), true);
    for (const status of REBUY_LOST) assert.equal(lockInDoubt({ ...buy, status }), true, status);
    for (const [r, why] of [
      [{ ...buy, txs: {} }, 'no lock sent'], [{ ...buy, txs: { baseLock: LOCK, refundBase: REFUND } }, 'its refund sent'], [{ ...buy, endedAt: T0 + 9 * MIN }, 'ended'],
      [{ ...buy, status: 'base_locked' as const }, 'not over'], [{ ...buy, role: 'S' as const }, 'a sale']
    ] as const) assert.equal(lockInDoubt(r), false, why);
    const lock = (outcome?: 'confirmed' | 'failed' | 'not_sent' | 'done_elsewhere', kind: 'baseLock' | 'refundBase' = 'baseLock') => ({ id: `${kind}-${outcome}`, kind, at: T0, txHash: LOCK, ...(outcome ? { outcome } : {}) });
    assert.equal(lockNeverLanded({ intents: [lock('not_sent')] }), true, 'refused, or its nonce taken back');
    assert.equal(lockNeverLanded({ intents: [lock('failed')] }), true, 'reverted');
    assert.equal(lockNeverLanded({ intents: [lock('failed'), lock('not_sent'), lock('confirmed', 'refundBase')] }), true, 'every lock');
    assert.equal(lockNeverLanded({ intents: [lock('not_sent'), lock('confirmed')] }), false, 'one landed');
    assert.equal(lockNeverLanded({ intents: [lock()] }), false, 'still open');
    assert.equal(lockNeverLanded({ intents: [] }), false, 'no lock in the journal');
    // The ledger: as R1-3, with its lock sent it stays charged; named in unlocked, it is given back, as a buy never locked.
    assert.deepEqual(left([sold, buy]), [16_000_000n]);
    const unlocked = (trades: readonly LocalTrade[], ids: number[]) => rebuyLedger({ network: 'devnet', rebuy: SOUL_ONLY, trades, address: ADDR, unlocked: new Set(ids) }).brackets[0]!;
    assert.deepEqual([unlocked([sold, buy], [821]).left, unlocked([sold, buy], [821]).counted], [30_000_000n, { sales: 1, buys: 0 }]);
    assert.equal(unlocked([sold, buy], [999]).left, 16_000_000n, 'another id');
    // A buy whose trade is not over yet stays charged whatever unlocked says: its lock may still be sent.
    assert.equal(unlocked([sold, { ...buy, status: 'accepted' }], [821]).left, 16_000_000n);
  });

  test('review R2-6: a buy is charged to the entries that buy its token in the order of rebuy: with the owner\'s split, moving SOUL\'s since past a C buy, or removing SOUL\'s entry, charges that buy to C\'s entry, which keeps 10 USDC less for C; the dry run says so when two entries buy the same token', () => {
    const SPLIT = { SOUL: { buy: { RA: 50, C: 50 }, since: SINCE }, C: { buy: { C: 25, RA: 25, SOUL: 25, KCAL: 25 }, since: SINCE } };
    // SOUL sale #811 keeps 20 USDC for RA and 20 for C; C sale #812, 10 each for C, RA, SOUL and KCAL. Take #813 on the
    // C bid (20 USDC) is charged to SOUL's part for C first.
    const trades = [
      sale(811, T0 + 10 * MIN, { usdc: '40000000', feeShown: 0 }), cSale(812, T0 + 20 * MIN, { usdc: '40000000', feeShown: 0 }),
      buyOf(813, T0 + 30 * MIN, 'C', '20000000', { status: 'done', endedAt: T0 + 31 * MIN })
    ];
    const kept = (rebuy: Record<string, unknown>) => ledgerOf(trades, parseRebuy(rebuy)).brackets.map((b) => `${b.key}>${b.buys} ${b.left / 1_000_000n}`);
    assert.deepEqual(kept(SPLIT), ['SOUL>RA 20', 'SOUL>C 0', 'C>C 10', 'C>RA 10', 'C>SOUL 10', 'C>KCAL 10']);
    // At 01:00 the owner moves SOUL's since to start it again from 0, or removes it: C's part for C keeps nothing now.
    const LATER = '2026-12-07T01:00:00Z';
    assert.deepEqual(kept({ ...SPLIT, SOUL: { ...SPLIT.SOUL, since: LATER } }), ['SOUL>RA 0', 'SOUL>C 0', 'C>C 0', 'C>RA 10', 'C>SOUL 10', 'C>KCAL 10']);
    assert.deepEqual(kept({ C: SPLIT.C }), ['C>C 0', 'C>RA 10', 'C>SOUL 10', 'C>KCAL 10']);
    // Moving the since of both together starts both from 0.
    assert.deepEqual(kept({ SOUL: { ...SPLIT.SOUL, since: LATER }, C: { ...SPLIT.C, since: LATER } }), ['SOUL>RA 0', 'SOUL>C 0', 'C>C 0', 'C>RA 0', 'C>SOUL 0', 'C>KCAL 0']);
    // The simpler pair: a SOUL buy of 40 USDC is charged to SOUL's own part first; with SOUL's since moved, to C's part for SOUL.
    const pair = { SOUL: { buy: { SOUL: 100 }, since: SINCE }, C: SPLIT.C };
    const soulBuy = [trades[0]!, trades[1]!, buyOf(813, T0 + 30 * MIN, 'SOUL', '40000000', { status: 'done', endedAt: T0 + 31 * MIN })];
    const keptPair = (rebuy: Record<string, unknown>) => ledgerOf(soulBuy, parseRebuy(rebuy)).brackets.map((b) => `${b.key}>${b.buys} ${b.left / 1_000_000n}`);
    assert.deepEqual(keptPair(pair), ['SOUL>SOUL 0', 'C>C 10', 'C>RA 10', 'C>SOUL 10', 'C>KCAL 10']);
    assert.deepEqual(keptPair({ ...pair, SOUL: { ...pair.SOUL, since: LATER } }), ['SOUL>SOUL 0', 'C>C 10', 'C>RA 10', 'C>SOUL 0', 'C>KCAL 10']);
    // The words, which the dry run and check-config say: one sentence per group of entries that buy the same tokens, by the
    // first token each group buys in the order of rebuy; none without such a group. (Review R3-8 changed them on purpose:
    // a change to one entry reaches the entries after it, never those before it.)
    assert.deepEqual(rebuySharedWords(parseRebuy(SPLIT)), [
      'the entries SOUL and C both keep USDC to buy RA and C. A buy of RA or C is charged to them in the order of rebuy, SOUL first. So moving the since of SOUL, or removing it, can change what C keeps, while moving the since of C, or removing it, leaves what SOUL keeps as it is. Changing their order can change what both keep. To start them again from 0, move the since of both together, and compare a dry run before and after.'
    ]);
    assert.deepEqual(rebuySharedWords(parseRebuy({ C: SPLIT.C, SOUL: { buy: { SOUL: 100 }, since: SINCE }, RA: { buy: { SOUL: 50, RA: 50 }, since: SINCE } }), 'mUSDC'), [
      'the entries C and RA both keep mUSDC to buy RA. A buy of RA is charged to them in the order of rebuy, C first. So moving the since of C, or removing it, can change what RA keeps, while moving the since of RA, or removing it, leaves what C keeps as it is. Changing their order can change what both keep. To start them again from 0, move the since of both together, and compare a dry run before and after.',
      'the entries C, SOUL and RA all keep mUSDC to buy SOUL. A buy of SOUL is charged to them in the order of rebuy, C first. So moving the since of one of them, or removing it, can change what the ones after it keep, and leaves what the ones before it keep as it is. Changing their order can change what each keeps. To start them again from 0, move the since of all of them together, and compare a dry run before and after.'
    ]);
    assert.deepEqual(rebuySharedWords(SOUL_ONLY), []);
    assert.deepEqual(rebuySharedWords(parseRebuy({ SOUL: { buy: { SOUL: 100 }, since: SINCE }, C: { buy: { C: 50, RA: 50 }, since: SINCE } })), []);
  });

  test('review R3-8: as a buy is charged to the entries in the order of rebuy, moving the since of a later entry, or removing it, leaves what the earlier one keeps as it is; moving the since of the earlier one, removing it or changing their order can change what the later one keeps; the words say so', () => {
    // SOUL's sales keep half for C, C's sales all for C. SOUL sale #811 (30 USDC: 15 for C), C sale #812 (30 USDC: 30
    // for C), then take #813 on the C bid (10 USDC), charged to SOUL's part first.
    const trades = [
      sale(811, T0 + 10 * MIN, { usdc: '30000000', feeShown: 0 }), cSale(812, T0 + 20 * MIN, { usdc: '30000000', feeShown: 0 }),
      buyOf(813, T0 + 30 * MIN, 'C', '10000000', { status: 'done', endedAt: T0 + 31 * MIN })
    ];
    const kept = (rebuy: Record<string, unknown>) => ledgerOf(trades, parseRebuy(rebuy)).brackets.map((b) => `${b.key}>${b.buys} ${b.left / 1_000_000n}`);
    const SOUL = { buy: { C: 50 }, since: SINCE };
    const C = { buy: { C: 100 }, since: SINCE };
    const LATER = '2026-12-07T00:25:00Z';
    assert.deepEqual(kept({ SOUL, C }), ['SOUL>C 5', 'C>C 30']);
    // The later entry, C, moved past its sale or removed: what SOUL keeps is as it was.
    assert.deepEqual(kept({ SOUL, C: { ...C, since: LATER } }), ['SOUL>C 5', 'C>C 0']);
    assert.deepEqual(kept({ SOUL }), ['SOUL>C 5']);
    // The earlier entry, SOUL, moved past its sale or removed: the buy is charged to C's part.
    assert.deepEqual(kept({ SOUL: { ...SOUL, since: LATER }, C }), ['SOUL>C 0', 'C>C 20']);
    assert.deepEqual(kept({ C }), ['C>C 20']);
    // Their order changed: the buy is charged to C's part first, and both change.
    assert.deepEqual(kept({ C, SOUL }), ['C>C 20', 'SOUL>C 15']);
    assert.deepEqual(rebuySharedWords(parseRebuy({ SOUL, C })), [
      'the entries SOUL and C both keep USDC to buy C. A buy of C is charged to them in the order of rebuy, SOUL first. So moving the since of SOUL, or removing it, can change what C keeps, while moving the since of C, or removing it, leaves what SOUL keeps as it is. Changing their order can change what both keep. To start them again from 0, move the since of both together, and compare a dry run before and after.'
    ]);
    // Three entries: a change to the second can change what the third keeps, never what the first keeps. RA sale #814
    // (30 USDC for C) comes first, take #815 (40 USDC) uses up SOUL's and C's parts, and SOUL sale #816 keeps 15 more.
    const RA = { buy: { C: 100 }, since: SINCE };
    const raSale = { ...cSale(814, T0 + 5 * MIN, { usdc: '30000000', feeShown: 0 }), symbol: 'RA' };
    const more = [buyOf(815, T0 + 40 * MIN, 'C', '40000000', { status: 'done', endedAt: T0 + 41 * MIN }), sale(816, T0 + 50 * MIN, { usdc: '30000000', feeShown: 0 })];
    const kept3 = (rebuy: Record<string, unknown>) => ledgerOf([raSale, ...trades, ...more], parseRebuy(rebuy)).brackets.map((b) => `${b.key}>${b.buys} ${b.left / 1_000_000n}`);
    assert.deepEqual(kept3({ SOUL, C, RA }), ['SOUL>C 15', 'C>C 0', 'RA>C 25']);
    assert.deepEqual(kept3({ SOUL, C: { ...C, since: LATER }, RA }), ['SOUL>C 15', 'C>C 0', 'RA>C 0']);
    assert.deepEqual(kept3({ SOUL, RA }), ['SOUL>C 15', 'RA>C 0']);
    assert.ok(rebuySharedWords(parseRebuy({ SOUL, C, RA }))[0]!.includes('So moving the since of one of them, or removing it, can change what the ones after it keep, and leaves what the ones before it keep as it is. Changing their order can change what each keeps.'));
  });

  test('L5: events in time order: a buy before a sale takes nothing from it; a token two brackets buy is charged in their order, each down to 0, the rest from the shared USDC; equal times go by trade id', () => {
    assert.deepEqual(left([buyOf(811, T0 + MIN, 'SOUL', '14000000'), sale(812, T0 + 2 * MIN)]), [30_000_000n]);
    assert.deepEqual(left([sale(812, T0 + MIN), buyOf(811, T0 + MIN, 'SOUL', '14000000')]), [30_000_000n], 'at the same time, trade #811 first');
    assert.deepEqual(left([buyOf(813, T0 + MIN, 'SOUL', '14000000'), sale(812, T0 + MIN)]), [16_000_000n], 'at the same time, trade #812 first');
    // Two brackets buy RA: (SOUL, RA) first, then (C, RA). (SOUL, C) is not touched by a buy of RA.
    const rebuy = parseRebuy({ SOUL: { buy: { RA: 50, C: 50 }, since: SINCE }, C: { buy: { RA: 100 }, since: SINCE } });
    assert.deepEqual(rebuyBrackets(rebuy).map((b) => `${b.key}>${b.buys}`), ['SOUL>RA', 'SOUL>C', 'C>RA']);
    const sales = [sale(812, T0 + MIN), cSale(813, T0 + 2 * MIN)];
    assert.deepEqual(left(sales, rebuy), [15_000_000n, 15_000_000n, 10_000_000n]);
    assert.deepEqual(left([...sales, buyOf(814, T0 + 3 * MIN, 'RA', '20000000')], rebuy), [0n, 15_000_000n, 5_000_000n]);
    const x = ledgerOf([...sales, buyOf(814, T0 + 3 * MIN, 'RA', '20000000'), buyOf(815, T0 + 4 * MIN, 'RA', '30000000')], rebuy);
    assert.deepEqual(x.brackets.map((b) => b.left), [0n, 15_000_000n, 0n], '25 USDC of the second buy came from the shared USDC');
    assert.deepEqual(x.brackets.map((b) => b.counted), [{ sales: 1, buys: 1 }, { sales: 1, buys: 0 }, { sales: 1, buys: 2 }], 'a buy that took nothing from a bracket is not counted there');
    assert.deepEqual(left([...sales, buyOf(814, T0 + 3 * MIN, 'C', '20000000')], rebuy), [15_000_000n, 0n, 10_000_000n], 'a buy of C: only (SOUL, C)');
  });

  test('L6: onItsWay: the counted sales whose trade has not ended, ON_ITS_WAY_MS from their secret with now, every one without now; not an ended sale, a lost one, or one before since', () => {
    assert.equal(ON_ITS_WAY_MS, 600_000);
    const now = T0 + 60 * MIN;
    const at = now - ON_ITS_WAY_MS;
    const trades = [
      sale(812, at), sale(813, at - 1), sale(814, now - MIN, { endedAt: now - 30_000, status: 'done' }), sale(815, now - MIN, { status: 'refunding' }), sale(816, T0 - 1)
    ];
    assert.deepEqual(ledgerOf(trades, SOUL_ONLY, now).onItsWay.map((s) => s.id), [812], 'one ms older is not on its way any more');
    assert.deepEqual(ledgerOf(trades).onItsWay.map((s) => s.id), [813, 812]);
    assert.deepEqual(ledgerOf(trades, SOUL_ONLY, now).sales.map((s) => [s.id, s.endedAt]), [[813, null], [812, null], [814, now - 30_000]], 'every counted sale, in time order');
    assert.deepEqual(left(trades), [90_000_000n], 'now changes nothing that is counted');
  });

  test('L7: the same records in any order give the same ledger, and the records are left as they were', () => {
    const rebuy = parseRebuy({ SOUL: { buy: { RA: 50, C: 50 }, since: SINCE }, C: { buy: { RA: 100 }, since: SINCE } });
    const trades: LocalTrade[] = [
      sale(812, T0 + MIN),
      cSale(813, T0 + 2 * MIN),
      buyOf(814, T0 + 3 * MIN, 'RA', '20000000'),
      buyOf(815, T0 + 4 * MIN, 'RA', '30000000'),
      buyOf(816, T0 + 4 * MIN, 'C', '4000000'),
      sale(817, T0 + 4 * MIN),
      sale(818, T0 + 5 * MIN, { status: 'refunded' }),
      buyOf(819, T0 + 6 * MIN, 'C', '9000000', { txs: { baseLock: LOCK, refundBase: REFUND } }),
      sale(820, T0 - MIN),
      buyOf(821, T0 - 2 * MIN, 'RA', '1000000'),
      sale(822, T0 + 7 * MIN, { secretSentAt: undefined, endedAt: T0 + 8 * MIN, status: 'done' })
    ];
    const copy = structuredClone(trades);
    const now = T0 + 9 * MIN;
    const first = ledgerOf(trades, rebuy, now);
    assert.deepEqual(trades, copy, 'nothing is written');
    assert.deepEqual(first.brackets.map((b) => [b.left, b.counted, b.credits.map((c) => c.id)]), [
      [30_000_000n, { sales: 3, buys: 1 }, [812, 817, 822]],
      [41_000_000n, { sales: 3, buys: 1 }, [812, 817, 822]],
      [0n, { sales: 1, buys: 2 }, [813]]
    ]);
    assert.deepEqual(first.sales.map((s) => s.id), [812, 813, 817, 822]);
    assert.deepEqual(first.onItsWay.map((s) => s.id), [812, 813, 817]);
    const rnd = seeded(20_261_207);
    for (let n = 0; n < 60; n++) assert.deepEqual(ledgerOf(shuffled(trades, rnd), rebuy, now), first, `shuffle ${n}`);
  });

  test('L8: per bracket, its part of each counted sale in time order, the sales it counted and the buys that took something from it', () => {
    const trades = [sale(820, T0 + 30 * MIN), buyOf(819, T0 + 20 * MIN, 'SOUL', '20000000'), sale(805, T0 + 10 * MIN), buyOf(801, T0 + 5 * MIN, 'SOUL', '5000000')];
    const [b] = ledgerOf(trades).brackets;
    assert.deepEqual(b!.credits, [{ id: 805, at: T0 + 10 * MIN, usdc: 30_000_000n }, { id: 820, at: T0 + 30 * MIN, usdc: 30_000_000n }]);
    assert.deepEqual(b!.counted, { sales: 2, buys: 1 }, 'the buy before any sale took nothing');
    assert.equal(b!.left, 40_000_000n);
  });

  test('percent splits: each bracket gets its percent of a sale, rounded down to a raw unit, and the raw unit the rounding leaves stays shared; under 100% keeps only its percent', () => {
    const split = parseRebuy({ SOUL: { buy: { C: 50, RA: 50 }, since: SINCE } });
    // 30,150,754 raw at 50 bps: 30,000,001 after the fee, an odd amount.
    const odd = ledgerOf([sale(812, T0, { usdc: '30150754' })], split);
    assert.equal(odd.sales[0]!.net, 30_000_001n);
    assert.deepEqual(odd.brackets.map((b) => [b.buys, b.left, b.credits[0]!.usdc]), [['C', 15_000_000n, 15_000_000n], ['RA', 15_000_000n, 15_000_000n]], 'its last raw unit stays shared');
    const thirds = parseRebuy({ SOUL: { buy: { C: 33.33, RA: 33.33, SOUL: 33.34 }, since: SINCE } });
    assert.deepEqual(left([sale(812, T0, { usdc: '30150754' })], thirds), [9_999_000n, 9_999_000n, 10_002_000n], '30,000,000 of 30,000,001 kept');
    assert.deepEqual(left([sale(812, T0)], parseRebuy({ SOUL: { buy: { SOUL: 40 }, since: SINCE } })), [12_000_000n], '40% of 30 USDC');
    assert.deepEqual(left([sale(812, T0)], parseRebuy({ SOUL: { buy: { SOUL: 0.01 }, since: SINCE } })), [3_000n], '0.01% of 30 USDC');
    assert.deepEqual(left([sale(812, T0)], parseRebuy({ SOUL: { buy: { SOUL: 100 }, since: SINCE } })), [30_000_000n], '100%: all of it, exactly');
    // A buy of a token takes from every bracket that buys it, in order, and only from those.
    assert.deepEqual(left([sale(812, T0), buyOf(813, T0 + MIN, 'C', '20000000')], split), [0n, 15_000_000n]);
  });

  test('usdcStillOwed: what the bot\'s own buys still take, as planSizes held it: role B at its Base address, not ended, with no status yet or requested, accepted or pha_locked', () => {
    const myBase = ADDR.base.toLowerCase();
    const b = (id: number, usdc: string, o: Partial<LocalTrade> = {}) => tradeOf({ id, role: 'B', usdc, ...o });
    const trades = [
      b(1, '1000000'),
      b(2, '2000000', { status: 'requested' }),
      b(3, '4000000', { status: 'accepted' }),
      b(4, '8000000', { status: 'pha_locked', txs: { baseLock: LOCK } }),
      b(5, '16000000', { status: 'base_locked' }),
      b(6, '32000000', { status: 'requested', endedAt: T0 }),
      b(7, '64000000', { status: 'accepted', myBase: newBase().toLowerCase() }),
      tradeOf({ id: 8, role: 'S', usdc: '128000000', status: 'accepted' }),
      b(9, '256000000', { status: 'cancelled' }),
      b(10, '512000000', { status: 'requested', network: 'mainnet' })
    ];
    assert.equal(usdcStillOwed(trades, myBase), 527_000_000n, 'trades #1 to #4, and #10: as before, no network is read');
    assert.equal(usdcStillOwed([], myBase), 0n);
  });

  test('the words: the kept clause of a look, the amounts kept by token bought, a sale once its USDC is in, and a dry run\'s line per bracket', () => {
    assert.equal(keptClause(undefined), ' Kept for rebuy: nothing now.');
    assert.equal(keptClause([{ key: 'SOUL', buys: 'SOUL', left: 0n, covered: 0n }]), ' Kept for rebuy: nothing now.');
    assert.equal(keptClause([{ key: 'SOUL', buys: 'SOUL', left: 30_000_000n, covered: 30_000_000n }]), ' Kept for rebuy: 30 USDC from SOUL sales, to buy SOUL.');
    assert.equal(keptClause([{ key: 'C', buys: 'C', left: 15_000_000n, covered: null }, { key: 'C', buys: 'RA', left: 15_000_000n, covered: null }], 'mUSDC'),
      ' Kept for rebuy: 15 mUSDC from C sales, to buy C; 15 mUSDC from C sales, to buy RA.');
    assert.equal(keptClause([{ key: 'SOUL', buys: 'SOUL', left: 16_000_000n, covered: 16_000_000n }, { key: 'C', buys: 'C', left: 12_500_000n, covered: 4_200_000n }, { key: 'C', buys: 'RA', left: 0n, covered: 0n }]),
      ' Kept for rebuy: 16 USDC from SOUL sales, to buy SOUL; 12.5 USDC from C sales, to buy C (the bot holds 4.2 USDC of it now).');
    assert.equal(keptWords([{ buys: 'SOUL', amount: 30_000_000n }, { buys: 'RA', amount: 15_000_000n }]), '30 USDC to buy SOUL and 15 USDC to buy RA');
    assert.equal(keptWords([{ buys: 'RA', amount: 15_000_000n }, { buys: 'C', amount: 0n }, { buys: 'RA', amount: 1_234_500_000n }, { buys: 'SOUL', amount: 1n }], 'mUSDC'),
      '1,249.5 mUSDC to buy RA and 0.000001 mUSDC to buy SOUL', 'the brackets of one token bought summed, amounts of 0 left out');
    assert.equal(keptWords([{ buys: 'C', amount: 1_000_000n }, { buys: 'RA', amount: 2_000_000n }, { buys: 'SOUL', amount: 3_000_000n }]), '1 USDC to buy C, 2 USDC to buy RA and 3 USDC to buy SOUL');
    assert.equal(keptWords([]), '');
    // A sale once its USDC is in: the owner's case, then a split, then under 100%.
    const ended = { endedAt: T0 + 21 * MIN, status: 'done' as const };
    const one = ledgerOf([sale(812, T0 + 20 * MIN, ended)]);
    assert.equal(saleWords(one.sales[0]!, one), 'Trade #812 sold 10,050.251 SOUL for 30 USDC after the fee: rebuy keeps that USDC to buy SOUL (30 USDC kept from SOUL sales now).');
    const spent = ledgerOf([sale(812, T0 + 20 * MIN, ended), buyOf(813, T0 + 30 * MIN, 'SOUL', '14000000')]);
    assert.equal(saleWords(spent.sales[0]!, spent, 'mUSDC'), 'Trade #812 sold 10,050.251 SOUL for 30 mUSDC after the fee: rebuy keeps that mUSDC to buy SOUL (16 mUSDC kept from SOUL sales now).');
    const split = ledgerOf([cSale(813, T0 + MIN, { usdc: '30150753', ...ended })], parseRebuy({ C: { buy: { C: 50, RA: 50 }, since: SINCE } }));
    assert.equal(saleWords(split.sales[0]!, split),
      'Trade #813 sold 29.272576 C for 30 USDC after the fee: rebuy keeps 15 USDC of it to buy C and 15 USDC to buy RA (kept from C sales now: 15 USDC to buy C and 15 USDC to buy RA).');
    const under = ledgerOf([sale(812, T0 + 20 * MIN, ended)], parseRebuy({ SOUL: { buy: { SOUL: 40 }, since: SINCE } }));
    assert.equal(saleWords(under.sales[0]!, under),
      'Trade #812 sold 10,050.251 SOUL for 30 USDC after the fee: rebuy keeps 12 USDC of it to buy SOUL (12 USDC kept from SOUL sales now), and the other 18 USDC are shared by every bid.');
    const both = ledgerOf([cSale(813, T0 + MIN, { usdc: '30150753', ...ended })], parseRebuy({ C: { buy: { C: 30, RA: 30 }, since: SINCE } }));
    assert.equal(saleWords(both.sales[0]!, both),
      'Trade #813 sold 29.272576 C for 30 USDC after the fee: rebuy keeps 9 USDC of it to buy C and 9 USDC to buy RA (kept from C sales now: 9 USDC to buy C and 9 USDC to buy RA), and the other 12 USDC are shared by every bid.');
    // A dry run's line per bracket.
    assert.equal(rebuyDryRunLine(one.brackets[0]!, SINCE, 30_000_000n), 'Rebuy: 30 USDC kept from SOUL sales since 2026-12-07T00:00:00Z, to buy SOUL (1 sale counted, no buy charged).');
    assert.equal(rebuyDryRunLine({ key: 'SOUL', buys: 'SOUL', left: 16_000_000n, counted: { sales: 2, buys: 1 } }, SINCE, 12_500_000n),
      'Rebuy: 16 USDC kept from SOUL sales since 2026-12-07T00:00:00Z, to buy SOUL (2 sales counted, 1 buy charged; the bot holds 12.5 USDC of it now).');
    assert.equal(rebuyDryRunLine({ key: 'C', buys: 'RA', left: 0n, counted: { sales: 0, buys: 2 } }, SINCE, null, 'mUSDC'),
      'Rebuy: 0 mUSDC kept from C sales since 2026-12-07T00:00:00Z, to buy RA (no sale counted, 2 buys charged).');
  });
});

describe('rebuy: the sizing (planSizes with brackets)', () => {
  /** A config on mainnet, where the network calls its USDC "USDC", as the examples of the spec do. */
  const onMainnet = (o: Record<string, unknown>): HostedBotConfig => parseHostedConfig({ network: 'mainnet', ...o }, { apiKey: false });
  const devnet = (o: Record<string, unknown>): HostedBotConfig => parseHostedConfig({ network: 'devnet', ...o }, { apiKey: false });
  const tok = (symbol: string, v: string): bigint => (v === '0' ? 0n : tokenToRaw(symbol, v));
  const raw = (v: string): bigint => (v === '0' ? 0n : usdcToRaw(v));
  /** Phantasma balances in whole tokens (decimal text); plenty of SOUL and of KCAL unless given. */
  const bal = (o: Record<string, string> = {}): PhaBalances => new Map(P2P_TOKENS.map((t) => [t.symbol, {
    raw: o[t.symbol] !== undefined ? tok(t.symbol, o[t.symbol]!) : t.symbol === 'SOUL' || t.symbol === 'KCAL' ? 10n ** 12n : 0n, decimals: t.decimals
  }]));
  /** An open listing of `total`, with `left` of it left (null: the board did not say); `at`: when it was listed. */
  const listing = (id: number, symbol: string, total: string, left: string | null = total, o: { hold?: SizedListing['hold']; at?: number } = {}): SizedListing => ({
    id, total: tok(symbol, total), left: left === null ? null : tok(symbol, left), hold: o.hold ?? null, ...(o.at === undefined ? {} : { at: o.at })
  });
  /**
   * A plan for a config: every listing looked at unless `look` says otherwise; `usdc` null is a Base read that
   * failed; `kept`: the bot's bids that are not listed now, as its records keep them; `now`: when the look is made.
   * Without `brackets`, the plan of a bot without rebuy.
   */
  const plan = (cfg: HostedBotConfig, o: {
    brackets?: readonly RebuyBracket[]; listed?: ReadonlyArray<SizedListing | null>; look?: boolean | readonly boolean[];
    pha?: PhaBalances | null; usdc?: string | null; eth?: bigint; trades?: readonly LocalTrade[]; blocked?: ReadonlyArray<string | null>; kept?: readonly LocalOffer[];
    now?: number;
  } = {}): SizePlan => planSizes({
    network: cfg.network, offers: cfg.offers, take: cfg.take, listed: o.listed ?? cfg.offers.map(() => null),
    look: typeof o.look === 'object' ? o.look : cfg.offers.map(() => o.look !== false), pha: o.pha === undefined ? bal() : o.pha,
    base: o.usdc === null ? null : { usdc: raw(o.usdc ?? '0'), eth: o.eth ?? 10n ** 18n }, trades: o.trades ?? [], kept: o.kept ?? [], address: ADDR,
    holdBack: cfg.holdBack, usdcSymbol: cfg.network === 'mainnet' ? 'USDC' : 'mUSDC', ...(o.blocked ? { blocked: o.blocked } : {}), ...(o.brackets ? { brackets: o.brackets } : {}),
    ...(o.now === undefined ? {} : { now: o.now })
  });
  /** Per step: the total of what it lists, else what it does. */
  const totals = (p: SizePlan): string[] => p.steps.map((s) => ('offer' in s ? s.offer.total : s.do));
  const whyOf = (p: SizePlan, i: number): string => (p.steps[i] as { why?: string }).why ?? '';
  /** A bracket as the ledger gives one: the sizing reads its token bought, what it keeps, and when its credits came. */
  const bracket = (key: string, buys: string, left: string, credits: ReadonlyArray<readonly [number, string]> = [[T0, left]]): RebuyBracket => ({
    key, buys, bps: 10_000, left: raw(left), credits: credits.map(([at, usdc], k) => ({ id: 900 + k, at, usdc: raw(usdc) })), counted: { sales: credits.length, buys: 0 }
  });
  /** One of the bot's own trades on mainnet, as the ledger and the sizing read it. */
  const tradeOf = (o: Partial<LocalTrade>): LocalTrade => ({
    id: 1, network: 'mainnet', offerId: 1, role: 'S', maker: true, symbol: 'SOUL', taz: '0', usdc: '0', price: '0',
    myPha: ADDR.pha, myBase: ADDR.base.toLowerCase(), txs: {}, createdAt: T0, updatedAt: T0, ...o
  });
  const bracketsOf = (cfg: HostedBotConfig, trades: readonly LocalTrade[]): RebuyBracket[] => rebuyLedger({ network: cfg.network, rebuy: cfg.rebuy, trades, address: ADDR }).brackets;
  const SOUL_ONLY = { SOUL: SOUL_ENTRY };
  /** Bids at prices that divide evenly: 1 USDC buys 1.25 C, 0.5 RA or 400 SOUL. */
  const C_80 = { symbol: 'C', total: '1000', min: '2', max: '200', price: '0.80' };
  const RA_2 = { symbol: 'RA', total: '100', min: '1', max: '50', price: '2.00' };
  const SOUL_25 = { symbol: 'SOUL', total: '200000', min: '1000', max: '20000', price: '0.0025' };

  test('P1: the owner\'s case (6.1): a SOUL sale\'s USDC goes to the SOUL bid, not to the C bid first in the config; without rebuy the same look lists it for C', () => {
    const cfg = onMainnet({ offers: [SELL_SOUL], bids: [BUY_C, BUY_SOUL], sizeFromBalances: true, holdBack: { SOUL: '2' }, rebuy: SOUL_ONLY });
    // Trade #812 sold 10,050.251 SOUL for 30,150,753 raw USDC: 30 USDC after the fee of 50 bps. Its secret left at
    // 00:20, and it ended at 00:21.
    const sold = tradeOf({ id: 812, offerId: 40, taz: '1005025100000', usdc: '30150753', feeShown: 50, secretSentAt: T0 + 20 * MIN, endedAt: T0 + 21 * MIN, status: 'done', createdAt: T0 + 19 * MIN });
    const ask = (left: string, at: number) => listing(40, 'SOUL', '50000', left, { at });
    const cBid = listing(41, 'C', '102.04', '102.04', { at: T0 + 5 * MIN });
    // 1. The start, with 100 USDC: nothing is kept yet, so the plan is today's. C lists 102.04 C (99,999,200 raw USDC);
    //    the 800 raw left are short of the SOUL bid's smallest trade.
    const first = plan(cfg, { usdc: '100', pha: bal({ SOUL: '100000' }), brackets: bracketsOf(cfg, []) });
    assert.deepEqual(totals(first), ['50000', '102.04', 'none']);
    assert.equal(whyOf(first, 2), 'this bot\'s Base address holds 100 USDC, of which 0.0008 USDC are free for this offer, less than the smallest trade needs (2.8 USDC)');
    assert.deepEqual(first.steps, plan(cfg, { usdc: '100', pha: bal({ SOUL: '100000' }) }).steps);
    assert.deepEqual(first.rebuy, [{ key: 'SOUL', buys: 'SOUL', left: 0n, covered: 0n }]);
    // 3. The sale has ended: 130 USDC, 30 of them kept for SOUL. The look after it is not a timed look: C is not looked
    //    at, so it is set aside, and its 99,999,200 come off the shared USDC (800 are left of it). The SOUL bid lists the
    //    30 kept USDC and 796 raw of those 800: 10,714.57 SOUL for 30,000,796. 4 raw are left.
    const kept = bracketsOf(cfg, [sold]);
    assert.deepEqual(kept.map((b) => [b.left, b.credits]), [[30_000_000n, [{ id: 812, at: T0 + 20 * MIN, usdc: 30_000_000n }]]]);
    const third = { usdc: '130', pha: bal({ SOUL: '89949.749' }), listed: [ask('39949.749', T0 + 5 * MIN), cBid, null], look: [false, false, true] };
    assert.deepEqual(plan(cfg, { ...third, brackets: kept }).steps, [
      { do: 'keep' }, { do: 'keep' }, { do: 'list', offer: { side: 'buy', symbol: 'SOUL', total: '10714.57', min: '1000', max: '10714.57', price: '0.0028' } }
    ]);
    assert.equal(130_000_000n - usdcFor(tok('C', '102.04'), raw('0.98'), 'C') - usdcFor(tok('SOUL', '10714.57'), raw('0.0028'), 'SOUL'), 4n);
    // Those 4 raw are all that a bid of another token after it may draw on: the rest is SOUL's.
    const withRa = onMainnet({ offers: [SELL_SOUL], bids: [BUY_C, BUY_SOUL, BUY_RA], sizeFromBalances: true, holdBack: { SOUL: '2' }, rebuy: SOUL_ONLY });
    const probe = plan(withRa, { ...third, listed: [...third.listed, null], look: [...third.look, true], brackets: kept });
    assert.deepEqual(totals(probe), ['keep', 'keep', '10714.57', 'none']);
    assert.equal(whyOf(probe, 3), 'this bot\'s Base address holds 130 USDC, of which 0.000004 USDC are free for this offer (rebuy keeps 30 USDC to buy SOUL), less than the smallest trade needs (1.9 USDC)');
    assert.deepEqual(totals(plan(cfg, third)), ['keep', 'keep', '10714.57'], 'today\'s bot lists the same here, as C is not looked at');
    // 4. The next timed look, every listing looked at. The sell offer, lowered by the sale, is listed again at its total
    //    either way. With rebuy, C is free for the 100 shared USDC and keeps its 102.04; SOUL, listed after the sale,
    //    holds the 30 kept USDC and 796 raw of the shared, and keeps its 10,714.57.
    const timed = { usdc: '130', pha: bal({ SOUL: '89949.749' }), listed: [ask('39949.749', T0 + 5 * MIN), cBid, listing(42, 'SOUL', '10714.57', '10714.57', { at: T0 + 22 * MIN })] };
    const fourth = plan(cfg, { ...timed, brackets: kept });
    assert.deepEqual(totals(fourth), ['50000', 'keep', 'keep']);
    assert.deepEqual(fourth.rebuy, [{ key: 'SOUL', buys: 'SOUL', left: 30_000_000n, covered: 30_000_000n }]);
    assert.equal(keptClause(fourth.rebuy), ' Kept for rebuy: 30 USDC from SOUL sales, to buy SOUL.');
    // Today's bot: C is free for all 130 USDC and is listed again at 132.65 C (129,997,000); 3,000 raw are left, so the
    // SOUL listing is cancelled. The SOUL sale's USDC buys C.
    const today = plan(cfg, timed);
    assert.deepEqual(totals(today), ['50000', '132.65', 'unlist']);
    assert.equal(whyOf(today, 2), 'this bot\'s Base address holds 130 USDC, of which 0.003 USDC are free for this offer, less than the smallest trade needs (2.8 USDC)');
    // 5. Someone sells 5,000 SOUL into the SOUL bid, for 14 USDC. The buy is charged from its createdAt, so 16 USDC are
    //    kept; while the take runs, its 14 USDC are owed, and still in the wallet. C is still free for 100; SOUL for
    //    16,000,800, which buys the 5,714.57 SOUL its listing has left (16,000,796). Nothing is listed again.
    const taken = tradeOf({ id: 813, offerId: 42, role: 'B', taz: '500000000000', usdc: '14000000', status: 'requested', createdAt: T0 + 70 * MIN, updatedAt: T0 + 70 * MIN });
    const fifth = plan(cfg, {
      usdc: '130', pha: bal({ SOUL: '89949.749' }), trades: [sold, taken], brackets: bracketsOf(cfg, [sold, taken]),
      listed: [ask('50000', T0 + 60 * MIN), cBid, listing(42, 'SOUL', '10714.57', '5714.57', { hold: 'take', at: T0 + 22 * MIN })]
    });
    assert.deepEqual(totals(fifth), ['keep', 'keep', 'keep']);
    assert.deepEqual(fifth.rebuy, [{ key: 'SOUL', buys: 'SOUL', left: 16_000_000n, covered: 16_000_000n }]);
  });

  test('P2: a listing kept as it is holds what was kept before it was listed (6.2): the SOUL bid listed after the sale holds the sale\'s USDC, and the C bid after it keeps its share; read as listed before the sale, C would be cut to 40.81', () => {
    const cfg = onMainnet({ bids: [{ symbol: 'SOUL', total: '10714.57', min: '1000', max: '10714.57', price: '0.0028' }, BUY_C], sizeFromBalances: true, rebuy: SOUL_ONLY });
    // 1. The start, with 100 USDC: SOUL lists its total (30,000,796), and C 71.42 C of the rest (69,991,600). 7,604 raw are left.
    assert.deepEqual(totals(plan(cfg, { usdc: '100', brackets: bracketsOf(cfg, []) })), ['10714.57', '71.42']);
    // 2. The SOUL bid fills before any sale: the buy is charged, but nothing was kept, so it takes nothing.
    const filled = tradeOf({ id: 901, offerId: 51, role: 'B', taz: '1071457000000', usdc: '30000796', status: 'done', txs: { baseLock: `0x${'22'.repeat(32)}` }, createdAt: T0 + 2 * MIN, endedAt: T0 + 4 * MIN });
    // 3. A SOUL sale brings in 30 USDC after the fee, all kept: the wallet holds 99,999,204. The look after it sets C
    //    aside, and lists SOUL at its total again: 30,000,000 kept and 796 shared.
    const sold = tradeOf({ id: 902, offerId: 50, taz: '1005025100000', usdc: '30150753', feeShown: 50, secretSentAt: T0 + 20 * MIN, endedAt: T0 + 21 * MIN, status: 'done' });
    const kept = bracketsOf(cfg, [filled, sold]);
    assert.deepEqual(kept.map((b) => [b.left, b.counted]), [[30_000_000n, { sales: 1, buys: 0 }]]);
    const cBid = listing(52, 'C', '71.42', '71.42', { at: T0 + MIN });
    assert.deepEqual(totals(plan(cfg, { usdc: '99.999204', trades: [filled, sold], brackets: kept, listed: [null, cBid], look: [true, false] })), ['10714.57', 'keep']);
    // 4. The next timed look: SOUL first, at its total. Listed after the sale, it holds the 30 kept USDC first, then 796
    //    of the shared: C is free for 69,998,408 and keeps its 71.42.
    const soul = (at: number) => listing(53, 'SOUL', '10714.57', '10714.57', { at });
    const timed = (at: number) => plan(cfg, { usdc: '99.999204', trades: [filled, sold], brackets: kept, listed: [soul(at), cBid] });
    assert.deepEqual(totals(timed(T0 + 22 * MIN)), ['keep', 'keep']);
    assert.deepEqual(totals(timed(T0 + 20 * MIN)), ['keep', 'keep'], 'listed at the sale\'s own time: after it');
    // Read as listed before the sale, it would hold 30,000,796 of the shared USDC, and the 30 kept for SOUL would sit
    // unused: C would be cut to 40.81.
    for (const at of [T0 + 20 * MIN - 1, T0 + 3 * MIN, 0]) assert.deepEqual(totals(timed(at)), ['keep', '40.81'], `listed at ${at}`);
    assert.deepEqual(totals(plan(cfg, { usdc: '99.999204', listed: [soul(T0 + 22 * MIN), cBid] })), ['keep', 'keep'], 'without rebuy');
  });

  test('P3: a listing made before a sale holds none of its USDC (6.3): set aside, it draws on the shared USDC first, and the sale\'s USDC waits for its own bid; read as listed after the sale, it would leave 30 shared USDC to C', () => {
    const cfg = onMainnet({ bids: [SOUL_25, BUY_C], sizeFromBalances: true, rebuy: SOUL_ONLY });
    const kept = [bracket('SOUL', 'SOUL', '30', [[T0 + 20 * MIN, '30']])];
    // 100 USDC were listed for SOUL (40,000 SOUL at 0.0025) before the sale; it is not looked at now. 130 USDC are in the
    // wallet, and C has no listing.
    const soul = (at: number) => listing(61, 'SOUL', '40000', '40000', { at });
    const before = plan(cfg, { usdc: '130', brackets: kept, listed: [soul(T0 + 5 * MIN), null], look: false });
    assert.deepEqual(totals(before), ['keep', 'none']);
    assert.equal(whyOf(before, 1), 'this bot\'s Base address holds 130 USDC, of which 0 USDC are free for this offer (rebuy keeps 30 USDC to buy SOUL), less than the smallest trade needs (1.96 USDC)');
    assert.deepEqual(totals(plan(cfg, { usdc: '130', brackets: kept, listed: [soul(T0 + 25 * MIN), null], look: false })), ['keep', '30.61'],
      'listed after the sale, it holds the 30 kept USDC first, and 30 of the shared are free for C');
    assert.deepEqual(totals(plan(cfg, { usdc: '130', listed: [soul(T0 + 5 * MIN), null], look: false })), ['keep', '30.61'], 'without rebuy the SOUL sale\'s USDC goes to C');
  });

  test('listings kept as they are share what their brackets kept before they were listed, the oldest first (listed at the same time, by offer id): one listed before a newer sale holds shared USDC, and that sale\'s USDC stays kept', () => {
    // Two SOUL bids at their totals, listed at 00:20 (20 and 10 USDC at 0.0025), and a C bid with no listing. SOUL
    // sales kept 20 USDC at 00:10 and 10 more at 00:30; 60 USDC are in the wallet: 30 kept, 30 shared.
    const cfg = onMainnet({
      bids: [{ symbol: 'SOUL', total: '8000', min: '1000', max: '8000', price: '0.0025' }, { symbol: 'SOUL', total: '4000', min: '1000', max: '4000', price: '0.0025' }, C_80],
      sizeFromBalances: true, rebuy: SOUL_ONLY
    });
    const kept = [bracket('SOUL', 'SOUL', '30', [[T0 + 10 * MIN, '20'], [T0 + 30 * MIN, '10']])];
    const listed = [listing(81, 'SOUL', '8000', '8000', { at: T0 + 20 * MIN }), listing(82, 'SOUL', '4000', '4000', { at: T0 + 20 * MIN }), null];
    // The first holds the 20 kept before 00:20; the second finds none of that left and holds 10 shared. The 10 kept at
    // 00:30 stay for SOUL: C is free for the 20 shared left, 25 C at 0.80.
    assert.deepEqual(totals(plan(cfg, { usdc: '60', brackets: kept, listed })), ['keep', 'keep', '25']);
    // Both listed after 00:30: they hold the 30 kept, and C is free for the 30 shared.
    const later = listed.map((l) => (l ? { ...l, at: T0 + 40 * MIN } : null));
    assert.deepEqual(totals(plan(cfg, { usdc: '60', brackets: kept, listed: later })), ['keep', 'keep', '37.5']);
    assert.deepEqual(totals(plan(cfg, { usdc: '60', listed })), ['keep', 'keep', '37.5'], 'without rebuy');
  });

  test('every other listing a look leaves as it is draws on the parts as one kept as it is (blocked, what is left unknown, a take waiting, refused if listed again); one listed again draws as a new listing', () => {
    // A SOUL bid listed before a SOUL sale that kept 30 USDC, then a C bid with no listing; 130 USDC: 30 kept, 100 shared.
    const C_BIG = { symbol: 'C', total: '2000', min: '2', max: '200', price: '0.80' };
    const kept = [bracket('SOUL', 'SOUL', '30', [[T0 + 20 * MIN, '30']])];
    const early = { at: T0 + 5 * MIN };
    const cfg = onMainnet({ bids: [SOUL_25, C_BIG], sizeFromBalances: true, rebuy: SOUL_ONLY });
    // Blocked (it tracks a price, and has none now): its 50 USDC listing stays, on the shared USDC. C is free for the 50 left.
    const tracks = onMainnet({ bids: [{ symbol: 'SOUL', total: '200000', min: '1000', max: '20000', track: { source: 'kucoin', marginPct: 3, limitPrice: '0.0025' } }, C_BIG], sizeFromBalances: true, rebuy: SOUL_ONLY });
    const blocked = ['it has no price now', null];
    const fifty = [listing(91, 'SOUL', '20000', '20000', early), null];
    assert.deepEqual(totals(plan(tracks, { usdc: '130', blocked, listed: fifty, brackets: kept })), ['keep', '62.5']);
    assert.deepEqual(totals(plan(tracks, { usdc: '130', blocked, listed: fifty })), ['keep', '100'], 'without rebuy');
    // The board did not say what is left: its total stays, on the shared USDC.
    const unknown = plan(cfg, { usdc: '130', listed: [listing(92, 'SOUL', '20000', null, early), null], brackets: kept });
    assert.deepEqual([totals(unknown), unknown.complete], [['keep', '62.5'], false]);
    // A take waits on it (10 USDC): it would be listed again larger, so it waits, on the shared USDC. C is free for 90.
    assert.deepEqual(totals(plan(cfg, { usdc: '130', listed: [listing(93, 'SOUL', '4000', '4000', { hold: 'take', ...early }), null], brackets: kept })), ['wait', '112.5']);
    // Listed again at its total of 20,000 SOUL (50 USDC), it is a new listing: the 30 kept for SOUL first, then 20
    // shared. C is free for 80, as without rebuy.
    const small = onMainnet({ bids: [{ ...SOUL_25, total: '20000' }, C_BIG], sizeFromBalances: true, rebuy: SOUL_ONLY });
    assert.deepEqual(totals(plan(small, { usdc: '130', listed: [listing(94, 'SOUL', '4000', '4000', early), null], brackets: kept })), ['20000', '100']);
    assert.deepEqual(totals(plan(small, { usdc: '130', listed: [listing(94, 'SOUL', '4000', '4000', early), null] })), ['20000', '100'], 'without rebuy');
    // A bid that follows the reference price, whose listing (250 USDC at its limit) the kit would refuse listed again at
    // 1,100 USDC: it stays, on the shared USDC. 1,100 USDC: 30 kept, 1,070 shared; C is free for 820.
    const follows = onMainnet({ bids: [{ symbol: 'SOUL', total: '1000000', min: '1000', max: '1000000', follow: { offsetBps: 0, limitPrice: '0.0025' } }, C_BIG], sizeFromBalances: true, rebuy: SOUL_ONLY });
    const refused = plan(follows, { usdc: '1100', listed: [listing(95, 'SOUL', '100000', '100000', early), null], brackets: kept });
    assert.deepEqual(totals(refused), ['keep', '1025']);
    assert.match(whyOf(refused, 0), /^listed again at 440000 SOUL the kit would refuse it \(/);
    assert.deepEqual(totals(plan(follows, { usdc: '1100', listed: [listing(95, 'SOUL', '100000', '100000', early), null] })), ['keep', '1062.5'], 'without rebuy');
  });

  test('P4: without brackets, or with every bracket at 0, the plan is as before: every step, its why and more, and complete, on 600 random inputs (with the bot\'s records whole, some closed within a minute before the look, and those of the bids whose price moves at a price under their limit: R3-10)', () => {
    const seen = new Map<string, number>();
    const tally = (k: string) => seen.set(k, (seen.get(k) ?? 0) + 1);
    for (let s = 0; s < 600; s++) {
      const network: Network = s % 2 === 0 ? 'devnet' : 'mainnet';
      const { x, brackets } = randomSizing(seeded(0x5eed + s), network);
      const before = planSizes(x);
      assert.equal('rebuy' in before, false, `seed ${s}: no rebuy in a plan without brackets`);
      const zero = planSizes({ ...x, brackets });
      assert.deepEqual(zero.steps, before.steps, `seed ${s} on ${network}`);
      assert.equal(zero.complete, before.complete, `seed ${s} on ${network}`);
      assert.deepEqual(zero.rebuy!.map((b) => [b.key, b.buys, b.left]), brackets.map((b) => [b.key, b.buys, 0n]), `seed ${s}`);
      const carved = zero.rebuy!.every((b) => b.covered === 0n);
      assert.ok(carved || zero.rebuy!.every((b) => b.covered === null), `seed ${s}: every bracket covers 0, or none was looked at`);
      // What the inputs reach, so that a change to the generator cannot leave a path out unseen.
      const hit = new Set<string>();
      for (const st of before.steps) {
        hit.add(`step ${st.do}`);
        if ('more' in st && st.more !== undefined) hit.add('more');
        if (st.do === 'keep' && st.why) hit.add('keep with a why');
      }
      hit.forEach(tally);
      if (!before.complete) tally('incomplete');
      tally(carved ? 'parts made' : 'no parts made');
      // The records (R3-10): a listing of a bid closed within a minute before the look, and a record of a bid that tracks
      // a price or follows the reference price at a price under its limit (records 100 + i and 200 + i are entry i's).
      const now = x.now;
      if (now !== undefined && x.kept.some((k) => k.side === 'buy' && k.closedAt !== null && k.closedAt <= now && now - k.closedAt <= 60_000)) tally('a bid closed within a minute before the look');
      if (x.kept.some((k) => {
        const w = k.id >= 100 && k.id < 300 ? x.offers[k.id % 100] : undefined;
        const limit = w?.side === 'buy' ? w.track?.limitPrice ?? w.follow?.limitPrice : undefined;
        return limit !== undefined && BigInt(k.price) < usdcToRaw(limit);
      })) tally('a record of a bid whose price moves, under its limit');
      if (!carved) continue;
      const bids = x.offers.flatMap((w, i) => (w.side === 'buy' ? [i] : []));
      const fed = (i: number) => brackets.some((b) => b.buys === x.offers[i]!.symbol);
      const l = (i: number) => x.listed[i] ?? null;
      if (bids.some((i) => l(i) && x.look[i] !== true && fed(i))) tally('a bid of a bracket\'s token set aside');
      if (bids.some((i) => l(i) && x.look[i] === true && l(i)!.left !== null && (l(i)!.hold === 'paused' || x.offers[i]!.follow?.dailyMax !== undefined))) tally('a bid drawn ahead of the others');
      if (bids.some((i) => l(i) && (x.blocked?.[i] ?? null) !== null)) tally('a blocked bid with a listing');
      if (bids.some((i) => fed(i) && before.steps[i]!.do === 'keep' && x.look[i] === true)) tally('a bid of a bracket\'s token kept');
      if (bids.some((i) => fed(i) && (before.steps[i]!.do === 'list' || before.steps[i]!.do === 'relist'))) tally('a bid of a bracket\'s token listed');
      if (x.take.some((o) => o.side === 'buy' && brackets.some((b) => b.buys === o.symbol))) tally('a buy order of a bracket\'s token');
    }
    const least: Record<string, number> = {
      'step keep': 250, 'step list': 80, 'step relist': 35, 'step unlist': 80, 'step wait': 40, 'step none': 250, 'more': 70, 'keep with a why': 40, 'incomplete': 80,
      'parts made': 200, 'no parts made': 120, 'a bid of a bracket\'s token set aside': 50, 'a bid drawn ahead of the others': 40, 'a blocked bid with a listing': 30,
      'a bid of a bracket\'s token kept': 50, 'a bid of a bracket\'s token listed': 40, 'a buy order of a bracket\'s token': 50,
      'a bid closed within a minute before the look': 90, 'a record of a bid whose price moves, under its limit': 120
    };
    for (const [k, n] of Object.entries(least)) assert.ok((seen.get(k) ?? 0) >= n, `${k}: ${seen.get(k) ?? 0} of 600 inputs, fewer than ${n}`);
  });

  test('P4: the hand-made cases of the sizing tests come out the same with every bracket at 0', () => {
    const zero = [bracket('SOUL', 'C', '0', []), bracket('C', 'RA', '0', [[T0, '5']]), bracket('C', 'C', '0', [[T0 + MIN, '7']])];
    for (const brackets of [undefined, zero]) {
      const why = brackets ? 'with every bracket at 0' : 'without brackets';
      // Every buy offer draws on the one USDC balance, each at its own price: 98 USDC for the C, and 12 left buy 6 RA.
      const bids = devnet({ bids: [{ symbol: 'C', total: '100', min: '2', max: '100', price: '0.98' }, { symbol: 'RA', total: '10', min: '1', max: '10', price: '2.00' }] });
      assert.deepEqual(totals(plan(bids, { usdc: '110', brackets })), ['100', '6'], why);
      // A listing that a look leaves as it is whatever the balances say (an amount per day, or paused) keeps its part
      // of the balance ahead of an entry that stands before it in the config.
      const pair = devnet({ bids: [{ symbol: 'C', total: '150', min: '2.05', max: '150', price: '0.98' }, { symbol: 'C', total: '100', min: '2', max: '100', follow: { offsetBps: 0, limitPrice: '1.00', dailyMax: '50' } }] });
      const kept13 = plan(pair, { listed: [null, listing(2, 'C', '13')], usdc: '13', brackets });
      assert.deepEqual(totals(kept13), ['none', 'keep'], why);
      assert.equal(whyOf(kept13, 0), 'this bot\'s Base address holds 13 mUSDC, of which 0 mUSDC are free for this offer, less than the smallest trade needs (2.009 mUSDC)', why);
      assert.deepEqual(totals(plan(pair, { listed: [listing(1, 'C', '13.26'), listing(2, 'C', '13')], usdc: '13', brackets })), ['unlist', 'keep'], why);
      assert.deepEqual(totals(plan(pair, { listed: [null, listing(2, 'C', '13')], usdc: '20', brackets })), ['7.14', 'keep'], why);
      assert.deepEqual(totals(plan(pair, { listed: [listing(1, 'C', '3'), listing(2, 'C', '13')], usdc: '15.5', brackets })), ['2.55', 'keep'], why);
      const pausedSells = devnet({ offers: [{ symbol: 'TAZ', total: '30', min: '1', max: '5', price: '1.08' }, { symbol: 'TAZ', total: '30', min: '1', max: '5', follow: { offsetBps: 0, limitPrice: '1.00' } }] });
      assert.deepEqual(totals(plan(pausedSells, { listed: [null, listing(2, 'TAZ', '30', '30', { hold: 'paused' })], pha: bal({ TAZ: '40' }), brackets })), ['10', 'keep'], why);
      // The same with bids: a paused bid keeps its 13 USDC ahead of the bid before it.
      const pausedBids = devnet({ bids: [{ symbol: 'C', total: '150', min: '2.05', max: '150', price: '0.98' }, { symbol: 'C', total: '100', min: '2', max: '100', follow: { offsetBps: 0, limitPrice: '1.00' } }] });
      assert.deepEqual(totals(plan(pausedBids, { listed: [null, listing(2, 'C', '13', '13', { hold: 'paused' })], usdc: '20', brackets })), ['7.14', 'keep'], why);
      // Bids at their totals: what the USDC could list more is said once for every bid. 160.016447 less the 36.6128
      // the C listing holds and the 2 the RA bid lists leave 121.403647: 123.88 C more at 0.98.
      const small = devnet({ bids: [{ symbol: 'C', total: '37.36', min: '2.05', max: '37.36', price: '0.98' }, { symbol: 'RA', total: '1', min: '1', max: '1', price: '2.00' }] });
      assert.deepEqual(plan(small, { listed: [listing(208, 'C', '37.36'), null], usdc: '160.016447', brackets }).steps, [
        { do: 'keep', more: tok('C', '123.88') }, { do: 'list', offer: small.offers[1]! }
      ], why);
    }
  });

  test('P5: with brackets that keep USDC, nothing is ever listed beyond what the bot could fill, and the bids of a token hold at most the shared USDC and the parts kept for their token: 300 random inputs', () => {
    const seen = new Map<string, number>();
    const tally = (k: string) => seen.set(k, (seen.get(k) ?? 0) + 1);
    let made = 0;
    for (let s = 0; made < 300; s++) {
      assert.ok(s < 600, 'the generator makes configs the kit takes');
      const drawn = poolSizing(seeded(0xb0a7 + s), s % 2 === 0 ? 'mainnet' : 'devnet');
      if (!drawn) continue;
      made++;
      const { x, brackets } = drawn;
      const p = planSizes({ ...x, brackets });
      const m = partsModel(x, brackets);
      assert.deepEqual(p.rebuy, brackets.map((b, j) => ({ key: b.key, buys: b.buys, left: b.left, covered: m.covered[j]! })), `seed ${s}`);
      // The USDC each entry holds after the look: what it lists, or what is left of a listing it keeps.
      const holds = x.offers.map((w, i) => {
        const st = p.steps[i]!;
        const price = usdcToRaw(w.price!);
        if (st.do === 'list' || st.do === 'relist') return usdcFor(tokenToRaw(w.symbol, st.offer.total), price, w.symbol);
        assert.ok(st.do === 'keep' || st.do === 'none' || st.do === 'unlist', `seed ${s}: ${st.do}`);
        if (st.do !== 'keep') return 0n;
        assert.equal(st.why, undefined, `seed ${s}: a listing kept for a reason of its own is outside this test`);
        return usdcFor(x.listed[i]!.left!, price, w.symbol);
      });
      const sum = holds.reduce((a, b) => a + b, 0n);
      assert.ok(sum <= m.pool, `seed ${s}: ${sum} raw USDC listed, more than the ${m.pool} the bot could fill`);
      // For every set of tokens: the bids of those tokens hold at most the shared USDC and the parts kept to buy them.
      // A set no bracket keeps anything for may hold the shared USDC alone.
      const tokens = [...new Set(x.offers.map((w) => w.symbol))];
      const hit = new Set<string>();
      for (let mask = 1; mask < 1 << tokens.length; mask++) {
        const set = new Set(tokens.filter((_, k) => mask & (1 << k)));
        const held = x.offers.reduce((a, w, i) => (set.has(w.symbol) ? a + holds[i]! : a), 0n);
        const room = m.shared + brackets.reduce((a, b, j) => (set.has(b.buys) ? a + m.parts[j]! : a), 0n);
        assert.ok(held <= room, `seed ${s}: the bids of ${[...set].join(', ')} hold ${held} raw USDC, more than the ${room} shared or kept for them`);
        if (![...set].some((t) => brackets.some((b) => b.buys === t && b.left > 0n)) && held > 0n) hit.add('bids no bracket keeps for, holding USDC');
        if (held > m.shared) hit.add('bids holding more than the shared USDC, from the parts kept for them');
        if (held > m.shared && room - held < 1_000_000n) hit.add('bids within 1 USDC of the shared USDC and their parts');
      }
      hit.forEach(tally);
      for (const st of new Set(p.steps.map((st) => st.do))) tally(`step ${st}`);
      if (m.covered.some((c) => c > 0n)) tally('parts that cover something');
      // An order that may not spend all of one order: the USDC kept to buy other tokens is not held back for it.
      if (m.pool > m.poolWhole) tally('an order held back less than one whole order');
      if (sum > m.poolWhole) tally('bids listing USDC an order could not spend');
      if (m.covered.some((c, j) => c < brackets[j]!.left)) tally('USDC under what is kept');
      if (sum > 0n && m.pool - sum < 1_000_000n) tally('the pool listed to within 1 USDC');
      const fedKeep = (old: boolean) => x.offers.some((w, i) => p.steps[i]!.do === 'keep' && brackets.some((b) => b.buys === w.symbol && b.left > 0n && b.credits.some((c) => (c.at > (x.listed[i]!.at ?? 0)) !== old)));
      if (fedKeep(true)) tally('a bid kept, listed after a sale it is kept for');
      if (fedKeep(false)) tally('a bid kept, listed before a sale it is kept for');
    }
    const least: Record<string, number> = {
      'step keep': 80, 'step list': 35, 'step relist': 110, 'step unlist': 40, 'step none': 50, 'parts that cover something': 150, 'USDC under what is kept': 30,
      'the pool listed to within 1 USDC': 35, 'a bid kept, listed after a sale it is kept for': 30, 'a bid kept, listed before a sale it is kept for': 40,
      'bids no bracket keeps for, holding USDC': 70, 'bids holding more than the shared USDC, from the parts kept for them': 80, 'bids within 1 USDC of the shared USDC and their parts': 40,
      'an order held back less than one whole order': 10, 'bids listing USDC an order could not spend': 4
    };
    for (const [k, n] of Object.entries(least)) assert.ok((seen.get(k) ?? 0) >= n, `${k}: ${seen.get(k) ?? 0} of 300 inputs, fewer than ${n}`);
  });

  test('P6: holdBack.USDC comes off the shared USDC first, then off the brackets, the last first', () => {
    const cfg = onMainnet({ bids: [C_80, SOUL_25], sizeFromBalances: true, holdBack: { USDC: '20' }, rebuy: SOUL_ONLY });
    const kept = [bracket('SOUL', 'SOUL', '30')];
    // 130 USDC: 30 kept for SOUL, 100 shared, 20 of which are held back. C lists 80 (100 C at 0.80), SOUL its 30 (12,000 SOUL).
    assert.deepEqual(totals(plan(cfg, { usdc: '130', brackets: kept })), ['100', '12000']);
    assert.deepEqual(totals(plan(cfg, { usdc: '130' })), ['137.5', 'none'], 'without rebuy C lists all but the 20 held back');
    // 40 USDC: 30 kept, 10 shared. The 20 held back take the 10 shared and 10 of the kept: SOUL lists 20 (8,000 SOUL), C nothing.
    const low = plan(cfg, { usdc: '40', brackets: kept });
    assert.deepEqual(totals(low), ['none', '8000']);
    assert.equal(whyOf(low, 0), 'this bot\'s Base address holds 40 USDC, of which 0 USDC are free for this offer (rebuy keeps 30 USDC to buy SOUL), less than the smallest trade needs (1.6 USDC)');
    assert.deepEqual(low.rebuy, [{ key: 'SOUL', buys: 'SOUL', left: 30_000_000n, covered: 30_000_000n }], 'what is held back is still kept');
    // Two brackets and 50 USDC: 30 kept for SOUL, then 15 for C, 5 shared. The 20 held back take the 5 shared and the 15
    // of the last bracket, C's: SOUL still lists its 30.
    const two = onMainnet({ bids: [C_80, SOUL_25], sizeFromBalances: true, holdBack: { USDC: '20' }, rebuy: { SOUL: SOUL_ENTRY, C: { buy: { C: 100 }, since: SINCE } } });
    const both = plan(two, { usdc: '50', brackets: [bracket('SOUL', 'SOUL', '30'), bracket('C', 'C', '15')] });
    assert.deepEqual(totals(both), ['none', '12000']);
    assert.equal(whyOf(both, 0), 'this bot\'s Base address holds 50 USDC, of which 0 USDC are free for this offer (rebuy keeps 30 USDC to buy SOUL), less than the smallest trade needs (1.6 USDC)');
    assert.deepEqual(both.rebuy!.map((b) => b.covered), [30_000_000n, 15_000_000n]);
  });

  test('P7: USDC under what is kept: the brackets are covered in their order; the bids of other tokens list nothing, and say what is kept', () => {
    const cfg = onMainnet({ bids: [C_80, RA_2, SOUL_25], sizeFromBalances: true, rebuy: { SOUL: SOUL_ENTRY, C: { buy: { C: 50, RA: 50 }, since: SINCE } } });
    // 30 USDC kept from SOUL sales to buy SOUL; a C sale of 10 kept half to buy C, half to buy RA.
    const kept = [bracket('SOUL', 'SOUL', '30'), bracket('C', 'C', '5'), bracket('C', 'RA', '5')];
    // 25 USDC: the SOUL part covers 25, the C sale's parts nothing.
    const short = plan(cfg, { usdc: '25', brackets: kept });
    assert.deepEqual(totals(short), ['none', 'none', '10000']);
    assert.equal(whyOf(short, 0), 'this bot\'s Base address holds 25 USDC, of which 0 USDC are free for this offer (rebuy keeps 25 USDC to buy SOUL), less than the smallest trade needs (1.6 USDC)');
    assert.equal(whyOf(short, 1), 'this bot\'s Base address holds 25 USDC, of which 0 USDC are free for this offer (rebuy keeps 25 USDC to buy SOUL), less than the smallest trade needs (2 USDC)');
    assert.deepEqual(short.rebuy, [
      { key: 'SOUL', buys: 'SOUL', left: 30_000_000n, covered: 25_000_000n }, { key: 'C', buys: 'C', left: 5_000_000n, covered: 0n }, { key: 'C', buys: 'RA', left: 5_000_000n, covered: 0n }
    ]);
    assert.equal(keptClause(short.rebuy),
      ' Kept for rebuy: 30 USDC from SOUL sales, to buy SOUL (the bot holds 25 USDC of it now); 5 USDC from C sales, to buy C (the bot holds 0 USDC of it now); 5 USDC from C sales, to buy RA (the bot holds 0 USDC of it now).');
    // 33 USDC: SOUL's 30, then 3 of C's 5, nothing of RA's. C lists its 3 (3.75 C); RA is told what is kept for the others.
    const more = plan(cfg, { usdc: '33', brackets: kept });
    assert.deepEqual(totals(more), ['3.75', 'none', '12000']);
    assert.equal(whyOf(more, 1), 'this bot\'s Base address holds 33 USDC, of which 0 USDC are free for this offer (rebuy keeps 30 USDC to buy SOUL and 3 USDC to buy C), less than the smallest trade needs (2 USDC)');
    assert.deepEqual(more.rebuy!.map((b) => b.covered), [30_000_000n, 3_000_000n, 0n]);
    // Brackets of one token bought are told as one amount.
    const twice = plan(cfg, { usdc: '25', brackets: [bracket('SOUL', 'SOUL', '10'), bracket('C', 'SOUL', '15'), bracket('C', 'RA', '0', [])] });
    assert.equal(whyOf(twice, 0), 'this bot\'s Base address holds 25 USDC, of which 0 USDC are free for this offer (rebuy keeps 25 USDC to buy SOUL), less than the smallest trade needs (1.6 USDC)');
    // The spec's sentence (8.3): a C bid at 0.98 before a SOUL bid, 30.5 USDC, 30 of them kept for SOUL.
    const worded = plan(onMainnet({ bids: [BUY_C, SOUL_25], sizeFromBalances: true, rebuy: SOUL_ONLY }), { usdc: '30.5', brackets: [bracket('SOUL', 'SOUL', '30')] });
    assert.deepEqual(totals(worded), ['none', '12200']);
    assert.equal(whyOf(worded, 0), 'this bot\'s Base address holds 30.5 USDC, of which 0.5 USDC are free for this offer (rebuy keeps 30 USDC to buy SOUL), less than the smallest trade needs (1.96 USDC)');
  });

  test('P8: one order of a recurring buy order is held back from the parts kept for its token first: a SOUL order leaves the C bid as it was; a C order comes off the shared USDC', () => {
    const at = (take: unknown[]) => onMainnet({ bids: [C_80, SOUL_25], take, sizeFromBalances: true, rebuy: SOUL_ONLY });
    const kept = [bracket('SOUL', 'SOUL', '30')];
    // 130 USDC, 30 kept for SOUL: C lists the 100 shared (125 C), SOUL its 30.
    assert.deepEqual(totals(plan(at([]), { usdc: '130', brackets: kept })), ['125', '12000']);
    // An order to buy 4,000 SOUL at 0.0025 holds 10 USDC back, from the 30 kept for SOUL: C still lists the 100 shared,
    // and SOUL the 20 kept that are left (8,000 SOUL).
    const soulOrder = plan(at([{ symbol: 'SOUL', amount: '4000', maxPrice: '0.0025', everyS: 60 }]), { usdc: '130', brackets: kept });
    assert.deepEqual(totals(soulOrder), ['125', '8000']);
    assert.deepEqual(soulOrder.rebuy!.map((b) => b.covered), [30_000_000n], 'covered: what the USDC covers of it, the order\'s part included');
    // An order to buy 12.5 C at 0.80 holds 10 USDC back from the shared USDC: C lists 90 (112.5 C), SOUL still its 30.
    assert.deepEqual(totals(plan(at([{ symbol: 'C', amount: '12.5', maxPrice: '0.80', everyS: 60 }]), { usdc: '130', brackets: kept })), ['112.5', '12000']);
    // A SOUL order larger than what is kept for SOUL: the rest comes off the shared USDC.
    assert.deepEqual(totals(plan(at([{ symbol: 'SOUL', amount: '16000', maxPrice: '0.0025', everyS: 60 }]), { usdc: '130', brackets: kept })), ['112.5', 'none']);
  });

  test('K6: one order of a recurring buy order is held back only as far as it may spend (the parts kept for its token and the shared USDC): what is kept to buy other tokens stays with their bids; without brackets, or with every bracket at 0, it is held back whole, as before', () => {
    const at = (take: unknown[]) => onMainnet({ bids: [C_80, SOUL_25], take, sizeFromBalances: true, rebuy: SOUL_ONLY });
    const kept = [bracket('SOUL', 'SOUL', '30')];
    const C_ORDER = { symbol: 'C', amount: '150', maxPrice: '0.80', everyS: 60 };
    // 130 USDC, 30 kept for SOUL. An order to buy 150 C at 0.80 (120 USDC) may spend the 100 shared, never the 30 kept
    // for SOUL (its run lowers it to 125 C): it holds the 100 back. C lists nothing, and SOUL its 30 (12,000 SOUL), not
    // the 10 that holding back all 120 would leave.
    const one = plan(at([C_ORDER]), { usdc: '130', brackets: kept });
    assert.deepEqual(totals(one), ['none', '12000']);
    assert.equal(whyOf(one, 0), 'this bot\'s Base address holds 130 USDC, of which 0 USDC are free for this offer (rebuy keeps 30 USDC to buy SOUL), less than the smallest trade needs (1.6 USDC)');
    assert.deepEqual(one.rebuy, [{ key: 'SOUL', buys: 'SOUL', left: 30_000_000n, covered: 30_000_000n }]);
    // A second order of another token finds nothing shared left, and holds nothing back: SOUL still lists its 30.
    assert.deepEqual(totals(plan(at([C_ORDER, { symbol: 'RA', amount: '50', maxPrice: '2.00', everyS: 60 }]), { usdc: '130', brackets: kept })), ['none', '12000']);
    // Under what is kept: 25 USDC cover 25 of the 30, and the C order may spend none of it: SOUL lists the 25 (10,000 SOUL).
    assert.deepEqual(totals(plan(at([C_ORDER]), { usdc: '25', brackets: kept })), ['none', '10000']);
    // Without brackets, or with the bracket at 0, the order is held back whole: 10 of the 130 USDC are left, for C (12.5 C).
    for (const brackets of [undefined, [bracket('SOUL', 'SOUL', '0', [])]]) {
      assert.deepEqual(totals(plan(at([C_ORDER]), { usdc: '130', ...(brackets ? { brackets } : {}) })), ['12.5', 'none'], brackets ? 'the bracket at 0' : 'without brackets');
    }
  });

  test('P9: a listing a look leaves as it is whatever the balances say (an amount per day, or paused) draws on the parts ahead of the entries before it: C is free for 50, not 80, and SOUL for its 30', () => {
    const RA_DAY = { symbol: 'RA', total: '100', min: '1', max: '50', follow: { offsetBps: 0, limitPrice: '2.00', dailyMax: '50' } };
    const RA_FOLLOW = { symbol: 'RA', total: '100', min: '1', max: '50', follow: { offsetBps: 0, limitPrice: '2.00' } };
    const kept = [bracket('SOUL', 'SOUL', '30')];
    // 130 USDC, 30 kept for SOUL; the RA listing holds 25 RA at its limit of 2: 50 USDC.
    const daily = onMainnet({ bids: [C_80, RA_DAY, SOUL_25], sizeFromBalances: true, rebuy: SOUL_ONLY });
    const day = [null, listing(71, 'RA', '25', '25', { at: T0 + 5 * MIN }), null];
    assert.deepEqual(totals(plan(daily, { usdc: '130', brackets: kept, listed: day })), ['62.5', 'keep', '12000']);
    assert.deepEqual(totals(plan(daily, { usdc: '130', listed: day })), ['100', 'keep', 'none'], 'without rebuy C lists the 80 the RA listing leaves, and SOUL nothing');
    const paused = onMainnet({ bids: [C_80, RA_FOLLOW, SOUL_25], sizeFromBalances: true, rebuy: SOUL_ONLY });
    const held = [null, listing(71, 'RA', '25', '25', { hold: 'paused', at: T0 + 5 * MIN }), null];
    assert.deepEqual(totals(plan(paused, { usdc: '130', brackets: kept, listed: held })), ['62.5', 'keep', '12000']);
    // The SOUL bid itself with an amount per day: its listing (30 USDC at its limit) draws on what is kept for SOUL ahead
    // of C, so C lists the 100 shared (125 C); at its own turn the SOUL bid sees that part as its own again, and keeps
    // its listing with nothing to say.
    const soulDay = onMainnet({ bids: [C_80, { symbol: 'SOUL', total: '200000', min: '1000', max: '20000', follow: { offsetBps: 0, limitPrice: '0.0025', dailyMax: '20000' } }], sizeFromBalances: true, rebuy: SOUL_ONLY });
    assert.deepEqual(plan(soulDay, { usdc: '130', brackets: kept, listed: [null, listing(72, 'SOUL', '12000', '12000', { at: T0 + 5 * MIN })] }).steps, [
      { do: 'list', offer: { side: 'buy', symbol: 'C', total: '125', min: '2', max: '125', price: '0.80' } }, { do: 'keep' }
    ]);
  });

  test('P10: what no entry lists though the bot could: a bid whose token has kept USDC counts its parts and the shared USDC, a bid of another token the shared USDC alone, each in a note of its own; with every bracket at 0, one note, as before', () => {
    const C_10 = { symbol: 'C', total: '10', min: '2', max: '10', price: '0.80' };
    const SOUL_4000 = { symbol: 'SOUL', total: '4000', min: '1000', max: '4000', price: '0.0025' };
    const RA_5 = { symbol: 'RA', total: '5', min: '1', max: '5', price: '2.00' };
    const cfg = onMainnet({ bids: [C_10, SOUL_4000, RA_5], sizeFromBalances: true, rebuy: { C: { buy: { SOUL: 50, RA: 50 }, since: SINCE } } });
    // A C sale of 30 kept half to buy SOUL, half to buy RA. 100 USDC: 15, 15 and 70 shared. Each bid lists its total
    // (8, 10 and 10 USDC): C from the shared USDC, SOUL and RA from their parts. Then 62 shared are left, and 5 of each part.
    const kept = [bracket('C', 'SOUL', '15'), bracket('C', 'RA', '15')];
    assert.deepEqual(plan(cfg, { usdc: '100', brackets: kept }).steps, [
      { do: 'list', offer: cfg.offers[0]!, more: tok('C', '77.5') },
      { do: 'list', offer: cfg.offers[1]!, more: tok('SOUL', '26800') },
      { do: 'list', offer: cfg.offers[2]!, more: tok('RA', '33.5') }
    ]);
    // Nothing kept: the three bids draw on one USDC, and its 72 left are said once, on the first.
    const today = [{ do: 'list', offer: cfg.offers[0]!, more: tok('C', '90') }, { do: 'list', offer: cfg.offers[1]! }, { do: 'list', offer: cfg.offers[2]! }];
    assert.deepEqual(plan(cfg, { usdc: '100', brackets: [bracket('C', 'SOUL', '0', []), bracket('C', 'RA', '0', [])] }).steps, today);
    assert.deepEqual(plan(cfg, { usdc: '100' }).steps, today);
  });

  test('a C sale split 50/50 between C and RA feeds the C bid and the RA bid, and no other: the SOUL bid first in the config lists the shared USDC alone', () => {
    const cfg = onMainnet({ bids: [SOUL_25, C_80, RA_2], sizeFromBalances: true, rebuy: { C: { buy: { C: 50, RA: 50 }, since: SINCE } } });
    // Trade #813 sold C for 30 USDC after the fee: 15 kept to buy C, 15 to buy RA.
    const sold = tradeOf({ id: 813, symbol: 'C', taz: '29272576', usdc: '30150753', feeShown: 50, secretSentAt: T0 + MIN, endedAt: T0 + 2 * MIN, status: 'done' });
    const kept = bracketsOf(cfg, [sold]);
    assert.deepEqual(kept.map((b) => [b.key, b.buys, b.left]), [['C', 'C', 15_000_000n], ['C', 'RA', 15_000_000n]]);
    // 30 USDC, all of it kept: SOUL lists nothing, C 15 USDC (18.75 C), RA 15 USDC (7.5 RA).
    const all = plan(cfg, { usdc: '30', trades: [sold], brackets: kept });
    assert.deepEqual(totals(all), ['none', '18.75', '7.5']);
    assert.equal(whyOf(all, 0), 'this bot\'s Base address holds 30 USDC, of which 0 USDC are free for this offer (rebuy keeps 15 USDC to buy C and 15 USDC to buy RA), less than the smallest trade needs (2.5 USDC)');
    // 45 USDC: SOUL lists the 15 shared (6,000 SOUL), and C and RA their parts.
    assert.deepEqual(totals(plan(cfg, { usdc: '45', trades: [sold], brackets: kept })), ['6000', '18.75', '7.5']);
    assert.deepEqual(totals(plan(cfg, { usdc: '30', trades: [sold] })), ['12000', 'none', 'none'], 'without rebuy the SOUL bid, first, lists it all');
  });

  test('the plan says per bracket what it keeps and what the USDC covers of it: null when the parts were not made (the USDC not read, a buyer short of KCAL or ETH, no bid), and nothing at all without brackets', () => {
    const cfg = onMainnet({ bids: [C_80, SOUL_25], sizeFromBalances: true, rebuy: SOUL_ONLY });
    const kept = [bracket('SOUL', 'SOUL', '30')];
    const covered = (p: SizePlan) => p.rebuy!.map((b) => b.covered);
    assert.deepEqual(plan(cfg, { usdc: '20', brackets: kept }).rebuy, [{ key: 'SOUL', buys: 'SOUL', left: 30_000_000n, covered: 20_000_000n }]);
    for (const o of [{ usdc: null }, { usdc: '20', pha: null }, { usdc: '20', pha: bal({ KCAL: '2.5' }) }, { usdc: '20', eth: 0n }]) {
      const p = plan(cfg, { ...o, brackets: kept });
      assert.deepEqual(covered(p), [null], JSON.stringify(o, (_, v) => (typeof v === 'bigint' ? `${v}n` : v)));
      assert.deepEqual(p.steps, plan(cfg, o).steps, 'the bids are sized as without rebuy');
    }
    const noBid = onMainnet({ offers: [SELL_SOUL], take: [{ symbol: 'SOUL', amount: '4000', maxPrice: '0.0025', everyS: 60 }], sizeFromBalances: true, holdBack: { SOUL: '2' }, rebuy: SOUL_ONLY });
    assert.deepEqual(covered(plan(noBid, { usdc: '20', pha: bal({ SOUL: '100000' }), brackets: kept })), [null]);
    assert.equal('rebuy' in plan(cfg, { usdc: '20' }), false);
    assert.equal('rebuy' in plan(cfg, { usdc: '20', brackets: [] }), false, 'no bracket at all: as without rebuy');
  });

  // ── Review round 1: the listings' times, the buy orders' runs, holdBack after the orders, and two properties ──

  /** Two SOUL bids of 30 USDC each (12,000 SOUL at 0.0025), and a C bid of 30 USDC (37.5 C at 0.80). */
  const SOUL_A = { symbol: 'SOUL', total: '12000', min: '1000', max: '12000', price: '0.0025' };
  const C_30 = { symbol: 'C', total: '37.5', min: '2', max: '37.5', price: '0.80' };

  test('review R1-7: listings of one token that stay as they are share what was kept by when each was listed, whatever the order of their entries and whichever a look leaves aside: the C bid keeps its 30 shared USDC, and a second look keeps what the first listed', () => {
    // SOUL sales kept 30 USDC at 00:10 and 30 more at 00:20; 90 USDC are in the wallet: 60 kept, 30 shared. B was
    // listed at 00:11 from the first sale's 30, A at 00:21 from the second sale's 30, and C at 00:21 from the 30 shared.
    const kept = [bracket('SOUL', 'SOUL', '60', [[T0 + 10 * MIN, '30'], [T0 + 20 * MIN, '30']])];
    const B = listing(2, 'SOUL', '12000', '12000', { at: T0 + 11 * MIN });
    const A = listing(1, 'SOUL', '12000', '12000', { at: T0 + 21 * MIN });
    const C = listing(3, 'C', '37.5', '37.5', { at: T0 + 21 * MIN });
    const olderFirst = onMainnet({ bids: [SOUL_A, SOUL_A, C_30], sizeFromBalances: true, rebuy: SOUL_ONLY });
    assert.deepEqual(totals(plan(olderFirst, { usdc: '90', brackets: kept, listed: [B, A, C] })), ['keep', 'keep', 'keep']);
    // The newer listing's entry first in the config: the same.
    assert.deepEqual(totals(plan(olderFirst, { usdc: '90', brackets: kept, listed: [A, B, C] })), ['keep', 'keep', 'keep']);
    // The newer listing left aside (not looked at), wherever its entry stands: the same.
    assert.deepEqual(totals(plan(olderFirst, { usdc: '90', brackets: kept, listed: [B, A, C], look: [true, false, true] })), ['keep', 'keep', 'keep']);
    assert.deepEqual(totals(plan(olderFirst, { usdc: '90', brackets: kept, listed: [A, B, C], look: [false, true, true] })), ['keep', 'keep', 'keep']);
    assert.deepEqual(totals(plan(olderFirst, { usdc: '90', listed: [A, B, C] })), ['keep', 'keep', 'keep'], 'without rebuy');
    // Two looks in a row with nothing changed between them: at 00:21 A has no listing (B was listed at 00:11); the look
    // lists A from the parts and C from the 30 shared. The next look, with the listings it made, keeps them all.
    assert.deepEqual(totals(plan(olderFirst, { usdc: '90', brackets: kept, listed: [null, B, null] })), ['12000', 'keep', '37.5']);
  });

  test('review R1-7: a bid listed and closed since counts where it was listed: of two listings made by one look, the first holds what was kept, and once it is filled and listed again, a second look keeps what the first listed', () => {
    const cfg = onMainnet({ bids: [SOUL_A, { ...SOUL_A, total: '6000', max: '6000' }, RA_2], sizeFromBalances: true, rebuy: SOUL_ONLY });
    // A SOUL sale kept 36 USDC at 00:10, another 37 at 00:20. At 00:12, with 45 USDC, one look listed #1 for 30 USDC
    // from the 36 kept, then #2 for 15 (the other 6 kept and 9 shared); RA nothing. #1 was filled in full at 00:40.
    const sale = (id: number, m: number, usdc: string) => tradeOf({ id, offerId: 40, usdc: String(raw(usdc)), feeShown: 0, secretSentAt: T0 + m * MIN, endedAt: T0 + m * MIN, status: 'done' });
    const fill = tradeOf({ id: 3, offerId: 1, role: 'B', taz: String(tok('SOUL', '12000')), usdc: String(raw('30')), status: 'done', txs: { baseLock: `0x${'22'.repeat(32)}` }, createdAt: T0 + 40 * MIN, endedAt: T0 + 40 * MIN });
    const trades = [sale(1, 10, '36'), sale(2, 20, '37'), fill];
    const brackets = bracketsOf(cfg, trades);
    assert.equal(brackets[0]!.left, raw('43'));
    const two = listing(2, 'SOUL', '6000', '6000', { at: T0 + 12 * MIN });
    // At 00:41 #1, used up, is listed again from the 37 kept since: #4, for 30.
    const used = plan(cfg, { usdc: '52', trades, brackets, listed: [listing(1, 'SOUL', '12000', '0', { at: T0 + 12 * MIN }), two, null], look: [true, false, false] });
    assert.deepEqual(totals(used), ['12000', 'keep', 'none']);
    // The next look: #1 is closed, in the records; #2 holds the 6 kept before it, and #4 30 of the 37: the 7 left stay
    // kept for SOUL, and RA still has nothing.
    const closed = { id: 1, network: 'mainnet', side: 'buy', symbol: 'SOUL', tazTotal: String(tok('SOUL', '12000')), price: String(raw('0.0025')), createdAt: T0 + 12 * MIN, closedAt: T0 + 41 * MIN } as unknown as LocalOffer;
    const again = plan(cfg, { usdc: '52', trades, brackets, listed: [listing(4, 'SOUL', '12000', '12000', { at: T0 + 41 * MIN }), two, null], look: [true, false, false], kept: [closed] });
    assert.deepEqual(totals(again), ['keep', 'keep', 'none']);
  });

  test('review R1-8: a listing that stays as it is holds what was kept before it was listed, less what was spent of it: the runs of a SOUL buy order spend what is kept after it, so the C bid keeps its shared USDC, as without rebuy', () => {
    // A recurring order to buy 6,000 SOUL at 0.0025 at most: 15 USDC a run.
    const cfg = onMainnet({ bids: [SOUL_A, C_30], take: [{ symbol: 'SOUL', amount: '6000', maxPrice: '0.0025', everyS: 60 }], sizeFromBalances: true, rebuy: SOUL_ONLY });
    // SOUL sales of 30 USDC after the fee at 00:10 and 00:20; runs of the order, the bot's own takes of 15 USDC, done.
    const sale = (id: number, m: number) => tradeOf({ id, offerId: 40, taz: '1005025100000', usdc: '30150753', feeShown: 50, secretSentAt: T0 + m * MIN, endedAt: T0 + (m + 1) * MIN, status: 'done', createdAt: T0 + (m - 1) * MIN });
    const run = (id: number, m: number) => tradeOf({ id, offerId: 70 + id, role: 'B', maker: false, taz: '600000000000', usdc: '15000000', status: 'done', txs: { baseLock: `0x${'22'.repeat(32)}` }, createdAt: T0 + m * MIN, endedAt: T0 + (m + 1) * MIN });
    // The SOUL listing was made at 00:11 from the first sale's 30 USDC, the C listing at 00:21 from 30 shared USDC.
    const listed = [listing(1, 'SOUL', '12000', '12000', { at: T0 + 11 * MIN }), listing(2, 'C', '37.5', '37.5', { at: T0 + 21 * MIN })];
    const looks = (trades: LocalTrade[], usdc: string) => [plan(cfg, { usdc, trades, brackets: bracketsOf(cfg, trades), listed }), plan(cfg, { usdc, trades, listed })].map(totals);
    // 90 USDC: the SOUL listing (30), one order (15, of the 30 kept after it) and C (30 shared).
    assert.deepEqual(looks([sale(1, 10), sale(2, 20)], '90'), [['keep', 'keep'], ['keep', 'keep']]);
    // One run spent 15 of the 30 kept after the listing: 75 USDC still hold the listing, one more order and C.
    const one = [sale(1, 10), sale(2, 20), run(3, 25)];
    assert.equal(bracketsOf(cfg, one)[0]!.left, 45_000_000n);
    assert.deepEqual(looks(one, '75'), [['keep', 'keep'], ['keep', 'keep']]);
    // Two runs: 60 USDC hold the listing (30), one more order (15) and 15 for C: C is listed again at 18.75 C, as without.
    assert.deepEqual(looks([...one, run(4, 30)], '60'), [['keep', '18.75'], ['keep', '18.75']]);
    // A take on a listing spends what that listing holds: the first SOUL listing, filled for 4,000 SOUL (10 USDC) at
    // 00:25, holds 20 of the first sale's 30; a second SOUL listing made at 00:30 holds the second sale's 30, and C its
    // 30 shared: 80 USDC hold the three (a look at the second and at C).
    const two = onMainnet({ bids: [SOUL_A, SOUL_A, C_30], sizeFromBalances: true, rebuy: SOUL_ONLY });
    const filled = tradeOf({ id: 3, offerId: 1, role: 'B', taz: String(tok('SOUL', '4000')), usdc: '10000000', status: 'done', txs: { baseLock: `0x${'22'.repeat(32)}` }, createdAt: T0 + 25 * MIN, endedAt: T0 + 26 * MIN });
    const trades = [sale(1, 10), sale(2, 20), filled];
    const three = [listing(1, 'SOUL', '12000', '8000', { at: T0 + 11 * MIN }), listing(2, 'SOUL', '12000', '12000', { at: T0 + 30 * MIN }), listing(3, 'C', '37.5', '37.5', { at: T0 + 30 * MIN })];
    const look = [false, true, true];
    assert.deepEqual(totals(plan(two, { usdc: '80', trades, brackets: bracketsOf(two, trades), listed: three, look })), ['keep', 'keep', 'keep']);
    assert.deepEqual(totals(plan(two, { usdc: '80', trades, listed: three, look })), ['keep', 'keep', 'keep'], 'without rebuy');
  });

  test('review R1-15: holdBack.USDC comes off what the buy orders leave of the shared USDC first: an order of a token no bracket buys takes shared USDC, and the USDC held back then comes off the last bracket, whatever the order of the bids', () => {
    // C sales kept 30 USDC to buy RA (the first bracket), SOUL sales 30 to buy SOUL (the second); 70 USDC, 10 shared,
    // held back by an order to buy 12.5 C at 0.80 (10 USDC). holdBack.USDC 10 comes off SOUL's 30.
    const rebuy = { C: { buy: { RA: 100 }, since: SINCE }, SOUL: SOUL_ENTRY };
    const take = [{ symbol: 'C', amount: '12.5', maxPrice: '0.80', everyS: 60 }];
    const kept = [bracket('C', 'RA', '30'), bracket('SOUL', 'SOUL', '30')];
    for (const bids of [[RA_2, SOUL_25, C_80], [SOUL_25, RA_2, C_80], [C_80, SOUL_25, RA_2]]) {
      const p = plan(onMainnet({ bids, take, sizeFromBalances: true, holdBack: { USDC: '10' }, rebuy }), { usdc: '70', brackets: kept });
      assert.deepEqual(Object.fromEntries(bids.map((w, i) => [w.symbol, totals(p)[i]])), { RA: '15', SOUL: '8000', C: 'none' }, bids.map((w) => w.symbol).join(', '));
    }
  });

  // ── Review round 2: a bid listed again, or listed afresh right after its listing closed ──

  /** A listing of bid entry `w` of `total` as the bot's records keep it: listed at `at`, closed at `closed` (null: open). */
  const bidRecord = (id: number, w: { symbol: string; min: string; price: string }, total: string, at: number, closed: number | null = null): LocalOffer => ({
    id, network: 'mainnet', side: 'buy', symbol: w.symbol, tazTotal: String(tok(w.symbol, total)), tazMin: String(tok(w.symbol, w.min)), tazMax: String(tok(w.symbol, total)),
    price: String(raw(w.price)), follow: null, mode: 'standard', createdAt: at, closedAt: closed
  }) as unknown as LocalOffer;
  /** A SOUL bid of 13,000 SOUL at 0.0025 (32.5 USDC). */
  const SOUL_13 = { ...SOUL_A, total: '13000', max: '13000' };
  /** Trade #812: a SOUL sale whose 30 USDC (no fee) rebuy keeps to buy SOUL; its secret left at 00:10. */
  const SALE_812 = tradeOf({ id: 812, offerId: 40, usdc: '30000000', feeShown: 0, secretSentAt: T0 + 10 * MIN, endedAt: T0 + 11 * MIN, status: 'done' });

  test('review R2-1: a bid listed again at its total holds what its listing held of the shared USDC, and only what it lists more draws on what is kept for its token first: the C bid gets none of a SOUL sale\'s USDC, and the next looks keep both', () => {
    const cfg = onMainnet({ bids: [SOUL_13, C_80], sizeFromBalances: true, rebuy: SOUL_ONLY });
    const brackets = bracketsOf(cfg, [SALE_812]);
    // The bot held 30 USDC, all of it in SOUL listing #1 (12,000 SOUL, made at 00:05); the C bid listed nothing. The
    // sale brings 30 USDC, all kept for SOUL: 60 USDC.
    const one = listing(1, 'SOUL', '12000', '12000', { at: T0 + 5 * MIN });
    // The look after it lists the SOUL bid again at its total, 13,000 SOUL (32.5 USDC): 30 USDC in the place of #1,
    // which held 30 shared USDC, and 2.5 more from the 30 kept. The C bid lists nothing.
    const after = plan(cfg, { usdc: '60', trades: [SALE_812], brackets, listed: [one, null], now: T0 + 12 * MIN });
    assert.deepEqual(totals(after), ['13000', 'none']);
    assert.equal(whyOf(after, 1), 'this bot\'s Base address holds 60 USDC, of which 0 USDC are free for this offer (rebuy keeps 30 USDC to buy SOUL), less than the smallest trade needs (1.6 USDC)');
    assert.deepEqual(after.rebuy, [{ key: 'SOUL', buys: 'SOUL', left: 30_000_000n, covered: 30_000_000n }]);
    // Without rebuy the C bid lists the 27.5 shared USDC the old listing held.
    assert.deepEqual(totals(plan(cfg, { usdc: '60', trades: [SALE_812], listed: [one, null] })), ['13000', '34.37']);
    // The looks after it, with #1 closed at 00:12 and #2 made then: a minute later and ten minutes later, both stay.
    const two = listing(2, 'SOUL', '13000', '13000', { at: T0 + 12 * MIN });
    const kept = [bidRecord(1, SOUL_A, '12000', T0 + 5 * MIN, T0 + 12 * MIN), bidRecord(2, SOUL_A, '13000', T0 + 12 * MIN)];
    for (const now of [T0 + 13 * MIN, T0 + 22 * MIN, undefined]) {
      assert.deepEqual(totals(plan(cfg, { usdc: '60', trades: [SALE_812], brackets, listed: [two, null], kept, now })), ['keep', 'none'], `at ${now}`);
    }
    // With a total of 12,500 SOUL the listing stays as it is: the same.
    const capped = onMainnet({ bids: [{ ...SOUL_13, total: '12500', max: '12500' }, C_80], sizeFromBalances: true, rebuy: SOUL_ONLY });
    assert.deepEqual(totals(plan(capped, { usdc: '60', trades: [SALE_812], brackets, listed: [one, null], now: T0 + 12 * MIN })), ['keep', 'none']);
  });

  test('review R2-1: a listing listed again keeps its make-up: what it held of the USDC kept for its token and of the shared USDC; what it lists more draws on what is kept first', () => {
    const cfg = onMainnet({ bids: [SOUL_13, C_80], sizeFromBalances: true, rebuy: SOUL_ONLY });
    // A SOUL sale kept 20 USDC at 00:10; with 30 USDC, #1 was listed at 00:12 for 12,000 SOUL: the 20 kept and 10
    // shared. Trade #812 keeps 30 more at 00:20: 60 USDC, 50 kept, 10 shared (held by #1).
    const first = tradeOf({ id: 811, offerId: 40, usdc: '20000000', feeShown: 0, secretSentAt: T0 + 10 * MIN, endedAt: T0 + 10 * MIN, status: 'done' });
    const second = tradeOf({ ...SALE_812, secretSentAt: T0 + 20 * MIN, endedAt: T0 + 20 * MIN });
    const trades = [first, second];
    const brackets = bracketsOf(cfg, trades);
    assert.equal(brackets[0]!.left, 50_000_000n);
    const one = listing(1, 'SOUL', '12000', '12000', { at: T0 + 12 * MIN });
    // Listed again at 13,000 SOUL: 20 kept and 10 shared in #1's place, and 2.5 kept for the growth. The C bid gets
    // nothing: the 10 shared USDC stay with the SOUL bid, and 27.5 kept wait for SOUL.
    const again = plan(cfg, { usdc: '60', trades, brackets, listed: [one, null], now: T0 + 21 * MIN });
    assert.deepEqual(totals(again), ['13000', 'none']);
    // The look after it, with #1 closed at 00:21 and #2 made then: the same.
    const kept = [bidRecord(1, SOUL_A, '12000', T0 + 12 * MIN, T0 + 21 * MIN), bidRecord(2, SOUL_A, '13000', T0 + 21 * MIN)];
    assert.deepEqual(totals(plan(cfg, { usdc: '60', trades, brackets, listed: [listing(2, 'SOUL', '13000', '13000', { at: T0 + 21 * MIN }), null], kept, now: T0 + 30 * MIN })), ['keep', 'none']);
    // 10 USDC deposited: the C bid lists them, and the SOUL bid still holds its 32.5.
    assert.deepEqual(totals(plan(cfg, { usdc: '70', trades, brackets, listed: [listing(2, 'SOUL', '13000', '13000', { at: T0 + 21 * MIN }), null], kept, now: T0 + 30 * MIN })), ['keep', '12.5']);
  });

  test('review R2-1: a bid listed afresh right after the price step pulled its listing, or the board closed it, takes that listing\'s place: it holds the shared USDC that listing held, so the next timed look leaves the C bid as it is; a listing made more than a minute after the close is a new one', () => {
    const cfg = onMainnet({ bids: [SOUL_A, C_80], sizeFromBalances: true, rebuy: SOUL_ONLY });
    const brackets = bracketsOf(cfg, [SALE_812]);
    // Before the sale, with 100 USDC: SOUL listing #1 (12,000 SOUL, 30 USDC) and C listing #2 (87.5 C, 70 USDC), both
    // made at 00:05. After it, with 130 USDC, a timed look keeps both: the sale's 30 USDC wait for SOUL.
    const one = listing(1, 'SOUL', '12000', '12000', { at: T0 + 5 * MIN });
    const cBid = listing(2, 'C', '87.5', '87.5', { at: T0 + 5 * MIN });
    assert.deepEqual(totals(plan(cfg, { usdc: '130', trades: [SALE_812], brackets, listed: [one, cBid], now: T0 + 30 * MIN })), ['keep', 'keep']);
    // At 00:40 the price step pulls #1, and the same sync lists the SOUL bid afresh, 5 seconds later: #3.
    const pulled = bidRecord(1, SOUL_A, '12000', T0 + 5 * MIN, T0 + 40 * MIN);
    const at = T0 + 40 * MIN + 5_000;
    assert.deepEqual(totals(plan(cfg, { usdc: '130', trades: [SALE_812], brackets, listed: [null, cBid], look: [true, false], kept: [pulled], now: at })), ['12000', 'keep']);
    // The next timed looks leave the C bid as it is: #3 holds the 30 shared USDC #1 held.
    const three = listing(3, 'SOUL', '12000', '12000', { at });
    const kept = [pulled, bidRecord(3, SOUL_A, '12000', at)];
    for (const now of [at + MIN, at + 10 * MIN]) {
      assert.deepEqual(totals(plan(cfg, { usdc: '130', trades: [SALE_812], brackets, listed: [three, cBid], kept, now })), ['keep', 'keep'], `at ${now}`);
    }
    // Without rebuy the C bid lists the sale's USDC.
    assert.deepEqual(totals(plan(cfg, { usdc: '130', trades: [SALE_812], listed: [three, cBid], kept })), ['keep', '125']);
    // 4,000 SOUL were bought of #1 at 00:35 instead (10 USDC, charged to what is kept for SOUL: 20 USDC stay kept, and
    // 10 of the shared USDC #1 held are free): a look that lists #1 again at its total, and one after the board closed
    // #1 and the bot listed it afresh, both list those 10 for the C bid, and no more.
    const fill = tradeOf({ id: 813, offerId: 1, role: 'B', taz: String(tok('SOUL', '4000')), usdc: '10000000', status: 'done', txs: { baseLock: `0x${'22'.repeat(32)}` }, createdAt: T0 + 35 * MIN, endedAt: T0 + 36 * MIN });
    const filled = [SALE_812, fill];
    const fb = bracketsOf(cfg, filled);
    assert.equal(fb[0]!.left, 20_000_000n);
    assert.deepEqual(totals(plan(cfg, { usdc: '120', trades: filled, brackets: fb, listed: [listing(1, 'SOUL', '12000', '8000', { at: T0 + 5 * MIN }), cBid], now: at })), ['12000', '100']);
    assert.deepEqual(totals(plan(cfg, { usdc: '120', trades: filled, brackets: fb, listed: [null, cBid], look: [true, false], kept: [pulled], now: at })), ['12000', 'keep']);
    assert.deepEqual(totals(plan(cfg, { usdc: '120', trades: filled, brackets: fb, listed: [three, cBid], kept, now: at + MIN })), ['keep', '100']);
    // A SOUL listing made more than a minute after the close (RELISTED_WITHIN_MS) is a new listing: it holds the USDC
    // kept for SOUL, and the C bid lists the 30 shared USDC #1 held.
    const late = T0 + 42 * MIN;
    assert.deepEqual(totals(plan(cfg, { usdc: '130', trades: [SALE_812], brackets, listed: [listing(3, 'SOUL', '12000', '12000', { at: late }), cBid], kept: [pulled, bidRecord(3, SOUL_A, '12000', late)], now: late + MIN })), ['keep', '125']);
  });

  /** Bids for the flows below, at prices that divide evenly. */
  const FLOW_BIDS = [
    { symbol: 'SOUL', total: '12000', min: '1000', max: '12000', price: '0.0028' },
    { symbol: 'SOUL', total: '8000', min: '1000', max: '8000', price: '0.0025' },
    { symbol: 'SOUL', total: '20000', min: '2000', max: '20000', price: '0.0024' },
    { symbol: 'SOUL', total: '6000', min: '4000', max: '6000', price: '0.0025' },
    C_30,
    { symbol: 'C', total: '60', min: '5', max: '60', price: '0.90' },
    { symbol: 'RA', total: '15', min: '1', max: '15', price: '2.00' }
  ];
  const FLOW_REBUY = [
    { SOUL: SOUL_ENTRY },
    { C: { buy: { C: 50, RA: 50 }, since: SINCE }, SOUL: SOUL_ENTRY },
    { SOUL: SOUL_ENTRY, C: { buy: { C: 100 }, since: SINCE } },
    { SOUL: { buy: { SOUL: 60, RA: 40 }, since: SINCE } }
  ];
  const FLOW_ORDERS = [{ symbol: 'SOUL', amount: '4000', maxPrice: '0.0025', everyS: 60 }, { symbol: 'C', amount: '12.5', maxPrice: '0.80', everyS: 60 }];
  /**
   * Bids for the flows below whose price moves (R3-10): SOUL bids that track SOUL's price and a C bid that follows the
   * reference price, each sized at its limit. A listing of one is made at a price under its limit or at it (MOVING_AT,
   * by limit): a tracked one at its price now, which the price step changes in place; a following one at the board's
   * first price. Its record keeps that price, as the kit's records do.
   */
  const FLOW_MOVING = [
    { symbol: 'SOUL', total: '12000', min: '1000', max: '12000', track: { source: 'kucoin', marginPct: 3, limitPrice: '0.0030' } },
    { symbol: 'SOUL', total: '8000', min: '2000', max: '8000', track: { source: 'kucoin', marginPct: 3, limitPrice: '0.0028' } },
    { symbol: 'C', total: '50', min: '4', max: '50', follow: { offsetBps: -100, limitPrice: '0.90' } }
  ];
  const MOVING_AT: Readonly<Record<string, readonly string[]>> = { '0.0030': ['0.0020', '0.0024', '0.0027', '0.0030'], '0.0028': ['0.0021', '0.0025', '0.0028'], '0.90': ['0.72', '0.81', '0.90'] };
  /** The limit of an entry that tracks a price or follows the reference price; undefined for one at a fixed price. */
  const limitOf = (w: BotOffer): string | undefined => w.track?.limitPrice ?? w.follow?.limitPrice;
  /**
   * A flow as the runner meets it: sales (their USDC kept, as rebuy says), fills of the bids' listings, runs of a buy
   * order, deposits, and listings the price step pulls (or the board closes) and the same sync lists afresh, the
   * brackets made by the ledger from those trade records, and after each a look: after a sale at the bids its USDC is
   * kept for, after a fill or a pull at that bid, after a deposit and at the end at every bid. A
   * listing has its time; the bot's bids, open or closed, are `kept`; a listing may be paused at a look. `repeat`:
   * every look is made again at once with nothing changed, and what the second one lists, lists again or cancels is
   * recorded. `moving` (R3-10): one bid or more tracks SOUL's price or follows the reference price (FLOW_MOVING), a
   * pull is mostly of a tracked listing (the price step pulls only those), and the price step reprices a tracked
   * listing now and then; a fill pays a listing's own price. `atLimit`: the records of those bids keep their limit, not
   * the price they were listed or repriced at (what a fill pays is the same). Returns the state at the end, for more
   * looks, with every plan in order (`trace`), or null when no entry of rebuy fits its bids.
   */
  const flowOf = (seed: number, withRebuy: boolean, repeat: boolean, pulls = false, opts: { moving?: boolean; atLimit?: boolean } = {}) => {
    const rnd = seeded(seed);
    const int = (lo: number, hi: number) => lo + Math.trunc(rnd() * (hi - lo + 1));
    const pick = <T>(xs: readonly T[]): T => xs[Math.trunc(rnd() * xs.length)]!;
    const bids: Array<Record<string, unknown> & { symbol: string }> = Array.from({ length: int(2, 4) }, () => pick(FLOW_BIDS));
    if (opts.moving) {
      const one = int(0, bids.length - 1);
      bids.forEach((_, k) => { if (k === one || rnd() < 0.3) bids[k] = pick(FLOW_MOVING); });
    }
    const take = rnd() < 0.4 ? [pick(FLOW_ORDERS)] : [];
    // An entry of rebuy whose tokens bought all have a bid or a buy order here.
    const fits = FLOW_REBUY.filter((r) => Object.values(r).every((e) => Object.keys(e.buy).every((y) => [...bids, ...take].some((b) => b.symbol === y))));
    if (withRebuy && fits.length === 0) return null;
    const cfg = onMainnet({ bids, take, sizeFromBalances: true, ...(withRebuy ? { rebuy: pick(fits) } : {}) });
    const state = {
      cfg, usdc: BigInt(int(0, 60)) * 1_000_000n, trades: [] as LocalTrade[], listed: cfg.offers.map((): SizedListing | null => null),
      kept: [] as LocalOffer[], now: T0 + MIN, repeats: [] as string[], trace: [] as string[],
      /** Per entry that tracks a price: its price now. */
      prices: cfg.offers.map((w) => (w.track ? pick(MOVING_AT[w.track.limitPrice]!) : null)),
      /** Per listing (by offer id): the price a take on it pays. */
      pays: new Map<number, bigint>(),
      /** How often the flow did what `moving` adds: by what it did. */
      counts: new Map<string, number>()
    };
    const count = (k: string): void => { state.counts.set(k, (state.counts.get(k) ?? 0) + 1); };
    let id = 100;
    let tid = 500;
    const brackets = () => (withRebuy ? { brackets: bracketsOf(cfg, state.trades) } : {});
    const once = (looked: (i: number) => boolean, paused: readonly boolean[]): SizePlan => {
      const p = planSizes({
        network: 'mainnet', offers: cfg.offers.map((w, i) => (w.track ? { ...w, price: state.prices[i]! } : w)), take: cfg.take,
        listed: state.listed.map((l, i) => (l && paused[i] ? { ...l, hold: 'paused' as const } : l)),
        look: cfg.offers.map((_, i) => looked(i)), pha: bal(), base: { usdc: state.usdc, eth: 10n ** 18n }, trades: state.trades, kept: state.kept.map((k) => ({ ...k })),
        address: ADDR, holdBack: cfg.holdBack, usdcSymbol: 'USDC', now: state.now, ...brackets()
      });
      state.trace.push(JSON.stringify(p.steps, (_, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)));
      state.listed = state.listed.map((l, i) => {
        const s = p.steps[i]!;
        if ((s.do === 'relist' || s.do === 'unlist') && l) state.kept.find((k) => k.id === l.id)!.closedAt = state.now;
        if (s.do === 'list' || s.do === 'relist') {
          const w = cfg.offers[i]!;
          if (s.do === 'relist' && limitOf(w)) count('a bid whose price moves listed again');
          const total = tokenToRaw(s.offer.symbol, s.offer.total);
          // What a take on it pays: its price, its price now (tracked), or the board's first price (following).
          const pays = usdcToRaw(w.track ? state.prices[i]! : w.follow ? pick(MOVING_AT[w.follow.limitPrice]!) : s.offer.price!);
          const limit = limitOf(w);
          state.pays.set(id, pays);
          state.kept.push({
            id, network: 'mainnet', side: 'buy', symbol: s.offer.symbol, tazTotal: total.toString(), tazMin: tokenToRaw(s.offer.symbol, s.offer.min).toString(),
            tazMax: tokenToRaw(s.offer.symbol, s.offer.max).toString(), price: (opts.atLimit && limit ? usdcToRaw(limit) : pays).toString(),
            follow: w.follow ? { offsetBps: w.follow.offsetBps, limitPrice: usdcToRaw(w.follow.limitPrice).toString() } : null, mode: s.offer.mode ?? 'standard', createdAt: state.now, closedAt: null
          } as unknown as LocalOffer);
          return { id: id++, total, left: total, hold: null, at: state.now };
        }
        return s.do === 'unlist' ? null : l;
      });
      return p;
    };
    const look = (looked: (i: number) => boolean): void => {
      const paused = cfg.offers.map(() => rnd() < 0.1);
      once(looked, paused);
      if (!repeat) return;
      state.now += 1;
      const again = once(looked, paused);
      again.steps.forEach((s, i) => {
        if (s.do === 'list' || s.do === 'relist' || s.do === 'unlist') state.repeats.push(`seed ${seed}: entry ${i} ${cfg.offers[i]!.symbol} ${s.do} at the repeat`);
      });
    };
    look(() => true);
    const kinds = pulls ? ['sale', 'sale', 'fill', 'fill', 'run', 'deposit', 'pull'] as const : ['sale', 'sale', 'fill', 'fill', 'run', 'deposit'] as const;
    for (let e = 0; e < 7; e++) {
      state.now += 10 * MIN;
      const kind = pick(opts.moving ? [...kinds, 'reprice' as const] : kinds);
      if (kind === 'sale') {
        const key = pick(Object.keys(cfg.rebuy).length > 0 ? Object.keys(cfg.rebuy) : ['SOUL']);
        const d = BigInt(int(5, 40)) * 1_000_000n;
        state.usdc += d;
        state.trades.push(tradeOf({ id: tid++, offerId: 40, symbol: key, usdc: String(d), feeShown: 0, secretSentAt: state.now, endedAt: state.now, status: 'done', createdAt: state.now - MIN }));
        state.now += MIN;
        const fed = new Set(rebuyBrackets(cfg.rebuy).filter((b) => b.key === key).map((b) => b.buys));
        look((i) => !withRebuy || fed.has(cfg.offers[i]!.symbol));
      } else if (kind === 'deposit') {
        state.usdc += BigInt(int(5, 40)) * 1_000_000n;
        state.now += MIN;
        look(() => true);
      } else if (kind === 'pull') {
        // The price step pulls a listing, or the board closes it, and the same sync lists the bid afresh, within a minute.
        const open = state.listed.flatMap((l, i) => (l ? [i] : []));
        if (open.length === 0) continue;
        const tracked = open.filter((i) => cfg.offers[i]!.track);
        const i = pick(opts.moving && tracked.length > 0 && rnd() < 0.7 ? tracked : open);
        if (cfg.offers[i]!.track) count('a tracked listing pulled');
        state.kept.find((k) => k.id === state.listed[i]!.id)!.closedAt = state.now;
        state.listed[i] = null;
        state.now += int(1, 59) * 1000;
        look((k) => k === i);
      } else if (kind === 'reprice') {
        // The price step reprices a tracked listing in place: its record keeps the new price, and the entry lists at it.
        const open = state.listed.flatMap((l, i) => (l && cfg.offers[i]!.track ? [i] : []));
        if (open.length === 0) continue;
        const i = pick(open);
        const w = cfg.offers[i]!;
        state.prices[i] = pick(MOVING_AT[w.track!.limitPrice]!);
        const l = state.listed[i]!;
        state.pays.set(l.id, usdcToRaw(state.prices[i]!));
        if (!opts.atLimit) state.kept.find((k) => k.id === l.id)!.price = usdcToRaw(state.prices[i]!).toString();
        count('a tracked listing repriced');
      } else if (kind === 'run') {
        const o = cfg.take[0];
        if (!o) continue;
        const paid = usdcFor(tokenToRaw(o.symbol, o.amount), usdcToRaw(o.limit), o.symbol);
        if (paid > state.usdc) continue;
        state.usdc -= paid;
        state.trades.push(tradeOf({ id: tid++, offerId: 900 + tid, role: 'B', maker: false, symbol: o.symbol, taz: tokenToRaw(o.symbol, o.amount).toString(), usdc: String(paid), status: 'done', txs: { baseLock: `0x${'22'.repeat(32)}` }, createdAt: state.now, endedAt: state.now }));
      } else {
        const open = state.listed.flatMap((l, i) => (l && l.left! > 0n ? [i] : []));
        if (open.length === 0) continue;
        const i = pick(open);
        const w = cfg.offers[i]!;
        const l = state.listed[i]!;
        const min = tokenToRaw(w.symbol, w.min);
        const x = rnd() < 0.5 ? l.left! : min + ((l.left! - min) * BigInt(int(0, 100))) / 100n;
        if (x < min || x > l.left!) continue;
        const paid = usdcFor(x, state.pays.get(l.id)!, w.symbol);
        if (limitOf(w)) count('a listing whose price moves filled');
        state.usdc -= paid;
        state.listed[i] = { ...l, left: l.left! - x };
        state.trades.push(tradeOf({ id: tid++, offerId: l.id, role: 'B', symbol: w.symbol, taz: String(x), usdc: String(paid), status: 'done', txs: { baseLock: `0x${'22'.repeat(32)}` }, createdAt: state.now, endedAt: state.now }));
        state.now += MIN;
        look((k) => k === i);
      }
    }
    state.now += 30 * MIN;
    look(() => true);
    // `settle`: one more look at every bid a minute later, with no listing paused, whose steps are made.
    return Object.assign(state, { settle: (): void => { state.now += MIN; once(() => true, cfg.offers.map(() => false)); } });
  };

  test('review R1-16 and R2-1: a look made again at once with nothing changed changes nothing, over flows of sales, fills of the listings, runs of a buy order and deposits, and (R2-1) listings pulled and listed afresh, with the brackets the ledger makes of them; listings made at their own times, entries in any order, some looks at some bids only, some listings paused (400 flows of each, with rebuy and without)', () => {
    const repeats: string[] = [];
    let flows = 0;
    for (let seed = 0; seed < 400; seed++) {
      for (const withRebuy of [false, true]) {
        for (const pulls of [false, true]) {
          const s = flowOf(seed, withRebuy, true, pulls);
          if (!s) continue;
          flows++;
          repeats.push(...s.repeats.map((r) => `${withRebuy ? 'with' : 'without'} rebuy${pulls ? ', with pulls' : ''}, ${r}`));
        }
      }
    }
    assert.ok(flows > 1000, `${flows} flows ran`);
    assert.deepEqual(repeats.slice(0, 5), []);
  });

  test('review R1-16: a sale kept for one bracket makes no bid of another token list less, and the bids of other tokens together list at most its USDC more (the shared USDC the bids of its token no longer draw on), while the USDC covers what is kept (300 flows)', () => {
    const lessOrMore: string[] = [];
    let compared = 0;
    for (let seed = 0; seed < 300; seed++) {
      const s = flowOf(seed, true, false);
      if (!s) continue;
      const { cfg } = s;
      const ledger = bracketsOf(cfg, s.trades);
      // While the USDC covers what is kept: the sizing covers the brackets in their order, and a sale's USDC then covers
      // the first bracket short of USDC, whatever bid it is kept for (the order of rebuy is the owner's).
      if (s.usdc < ledger.reduce((sum, b) => sum + b.left, 0n)) continue;
      const key = Object.keys(cfg.rebuy)[seed % Object.keys(cfg.rebuy).length]!;
      const d = 25_000_000n;
      const sold = tradeOf({ id: 9_000, offerId: 40, symbol: key, usdc: String(d), feeShown: 0, secretSentAt: s.now + MIN, endedAt: s.now + MIN, status: 'done', createdAt: s.now });
      const at = (trades: LocalTrade[], usdc: bigint) => planSizes({
        network: 'mainnet', offers: cfg.offers, take: cfg.take, listed: s.listed, look: cfg.offers.map(() => true), pha: bal(), base: { usdc, eth: 10n ** 18n },
        trades, kept: s.kept, address: ADDR, holdBack: cfg.holdBack, usdcSymbol: 'USDC', brackets: bracketsOf(cfg, trades)
      });
      const before = at(s.trades, s.usdc);
      const after = at([...s.trades, sold], s.usdc + d);
      /** What entry i lists after the look, in raw USDC. */
      const usdcOf = (p: SizePlan, i: number): bigint => {
        const w = cfg.offers[i]!;
        const st = p.steps[i]!;
        const l = s.listed[i];
        const tokens = 'offer' in st ? tokenToRaw(w.symbol, st.offer.total) : st.do === 'keep' && l ? l.left ?? l.total : 0n;
        return usdcFor(tokens, usdcToRaw(w.price!), w.symbol);
      };
      const bought = new Set(rebuyBrackets({ [key]: cfg.rebuy[key]! }).map((b) => b.buys));
      let gained = 0n;
      cfg.offers.forEach((w, i) => {
        if (bought.has(w.symbol)) return;
        const [b, a] = [usdcOf(before, i), usdcOf(after, i)];
        if (a < b) lessOrMore.push(`seed ${seed}: entry ${i} ${w.symbol} lists ${a} after a ${key} sale, ${b} before`);
        gained += a - b;
      });
      if (gained > d) lessOrMore.push(`seed ${seed}: the bids of other tokens list ${gained} more after a ${key} sale of ${d}`);
      compared++;
    }
    assert.ok(compared > 100, `${compared} flows compared`);
    assert.deepEqual(lessOrMore.slice(0, 5), []);
  });

  /**
   * Whether a config has two bids of one token on the same terms (mode, smallest trade, and price: one fixed price, the
   * same follow settings, or a price that tracks, as the sizing tells them apart): their listings cannot be told apart
   * in the records.
   */
  const twinBids = (cfg: HostedBotConfig): boolean => cfg.offers.some((a, i) => cfg.offers.some((b, j) => j > i && a.side === 'buy' && b.side === 'buy' && a.symbol === b.symbol
    && (a.mode ?? 'standard') === (b.mode ?? 'standard') && tokenToRaw(a.symbol, a.min) === tokenToRaw(b.symbol, b.min)
    && (a.follow || b.follow
      ? !!a.follow && !!b.follow && a.follow.offsetBps === b.follow.offsetBps && usdcToRaw(a.follow.limitPrice) === usdcToRaw(b.follow.limitPrice)
      : !!a.track || !!b.track || usdcToRaw(a.price!) === usdcToRaw(b.price!))));

  test('review R2-1: from a look that changes nothing, a sale kept for one bracket makes the bids of other tokens together list no more, over flows with listings pulled and listed afresh: a bid of its token listed again, or listed afresh right after its listing closed, holds the shared USDC its listing held (600 flows; not with two bids of one token on the same terms, nor with a buy order of a token the sale is kept for, whose order moves onto the USDC kept)', () => {
    const more: string[] = [];
    let compared = 0;
    for (let seed = 0; seed < 600; seed++) {
      const s = flowOf(seed, true, false, true);
      if (!s) continue;
      // A look at every bid with none paused: the looks below start from what it listed.
      s.settle();
      const { cfg } = s;
      const key = Object.keys(cfg.rebuy)[seed % Object.keys(cfg.rebuy).length]!;
      const bought = new Set(rebuyBrackets({ [key]: cfg.rebuy[key]! }).map((b) => b.buys));
      if (twinBids(cfg) || cfg.take.some((o) => o.side === 'buy' && bought.has(o.symbol))) continue;
      if (s.usdc < bracketsOf(cfg, s.trades).reduce((sum, b) => sum + b.left, 0n)) continue;
      const d = 25_000_000n;
      const sold = tradeOf({ id: 9_000, offerId: 40, symbol: key, usdc: String(d), feeShown: 0, secretSentAt: s.now + MIN, endedAt: s.now + MIN, status: 'done', createdAt: s.now });
      const at = (trades: LocalTrade[], usdc: bigint) => planSizes({
        network: 'mainnet', offers: cfg.offers, take: cfg.take, listed: s.listed, look: cfg.offers.map(() => true), pha: bal(), base: { usdc, eth: 10n ** 18n },
        trades, kept: s.kept, address: ADDR, holdBack: cfg.holdBack, usdcSymbol: 'USDC', brackets: bracketsOf(cfg, trades), now: s.now + 2 * MIN
      });
      const before = at(s.trades, s.usdc);
      if (before.steps.some((st) => st.do === 'list' || st.do === 'relist' || st.do === 'unlist')) continue;
      const after = at([...s.trades, sold], s.usdc + d);
      /** What entry i lists after the look, in raw USDC. */
      const usdcOf = (p: SizePlan, i: number): bigint => {
        const w = cfg.offers[i]!;
        const st = p.steps[i]!;
        const l = s.listed[i];
        const tokens = 'offer' in st ? tokenToRaw(w.symbol, st.offer.total) : st.do === 'keep' && l ? l.left ?? l.total : 0n;
        return usdcFor(tokens, usdcToRaw(w.price!), w.symbol);
      };
      const gained = cfg.offers.reduce((sum, w, i) => (bought.has(w.symbol) ? sum : sum + usdcOf(after, i) - usdcOf(before, i)), 0n);
      if (gained > 0n) more.push(`seed ${seed}: the bids of other tokens list ${gained} more after a ${key} sale, ${JSON.stringify(after.steps.map((st) => st.do))}`);
      compared++;
    }
    assert.ok(compared > 200, `${compared} flows compared`);
    assert.deepEqual(more.slice(0, 5), []);
  });

  // ── Review round 3: the records of bids that track SOUL's price or follow the reference price ──

  /** A SOUL bid that tracks SOUL's price, sized at its limit of 0.0030: 20,000 SOUL take 60 USDC. */
  const SOUL_TRACKS = { symbol: 'SOUL', total: '20000', min: '1000', max: '20000', track: { source: 'kucoin', marginPct: 3, limitPrice: '0.0030' } };
  /** The same bid following the reference price, with the same limit. */
  const SOUL_FOLLOWS = { symbol: 'SOUL', total: '20000', min: '1000', max: '20000', follow: { offsetBps: -100, limitPrice: '0.0030' } };
  /** The same bid at the fixed price of 0.0030. */
  const SOUL_30 = { symbol: 'SOUL', total: '20000', min: '1000', max: '20000', price: '0.0030' };
  /** A config's entries as a sync gives them to the sizing: an entry that tracks SOUL's price with its price now. */
  const pricedAt = (cfg: HostedBotConfig, price: string): HostedBotConfig => ({ ...cfg, offers: cfg.offers.map((w) => (w.track ? { ...w, price } : w)) });
  /** The record of a listing of bid entry `w`, as the kit keeps it: listed at `price` (a following bid: the board's first price), its follow settings with it. */
  const recordOf = (id: number, w: BotOffer, total: string, price: string, at: number, closed: number | null = null): LocalOffer => ({
    ...bidRecord(id, { symbol: w.symbol, min: w.min, price }, total, at, closed),
    follow: w.follow ? { offsetBps: w.follow.offsetBps, limitPrice: String(raw(w.follow.limitPrice)) } : null
  }) as LocalOffer;

  test('review R3-3: a bid that tracks SOUL\'s price, or follows the reference price, counts a closed listing at its limit, as it counts a listing now and what a closed one had left: listed again after a sale, or listed afresh after the price step pulled it, the next looks leave the C bid as they found it, whatever price its records keep and whichever bid comes first', () => {
    // Two SOUL sales of 30 USDC (no fee), at 00:10 and 00:20, kept to buy SOUL. 160 USDC: 60 kept, 100 shared, all of
    // which C listing #2 holds (125 C at 0.80, made at 00:05).
    const sales = [811, 812].map((id, k) => tradeOf({ id, offerId: 40, usdc: '30000000', feeShown: 0, secretSentAt: T0 + (10 + 10 * k) * MIN, endedAt: T0 + (10 + 10 * k) * MIN, status: 'done' }));
    const cBid = listing(2, 'C', '125', '125', { at: T0 + 5 * MIN });
    const cRec = bidRecord(2, C_80, '125', T0 + 5 * MIN);
    for (const soul of [SOUL_TRACKS, SOUL_FOLLOWS, SOUL_30]) {
      for (const soulFirst of [true, false]) {
        const cfg = pricedAt(onMainnet({ bids: soulFirst ? [soul, C_80] : [C_80, soul], sizeFromBalances: true, rebuy: SOUL_ONLY }), '0.0025');
        const w = cfg.offers[soulFirst ? 0 : 1]!;
        const both = <T>(s: T, c: T): T[] => (soulFirst ? [s, c] : [c, s]);
        const brackets = bracketsOf(cfg, sales);
        assert.equal(brackets[0]!.left, 60_000_000n);
        // SOUL listing #1, 10,000 SOUL (30 USDC at the limit), was made at 00:12 from the first sale's USDC. Its record
        // keeps the price it was listed at: 0.0025 (the fixed bid: 0.0030).
        const at = 'price' in soul ? '0.0030' : '0.0025';
        const why = `${'track' in soul ? 'tracks' : 'follow' in soul ? 'follows' : 'fixed'}, ${soulFirst ? 'SOUL' : 'C'} first`;
        // The look after the second sale, at 00:21, at the SOUL bid alone: it lists it again at its total, 60 USDC (the 30
        // of #1, and the second sale's 30).
        const one = listing(1, 'SOUL', '10000', '10000', { at: T0 + 12 * MIN });
        const after = plan(cfg, { usdc: '160', trades: sales, brackets, listed: both(one, cBid), look: both(true, false), kept: [recordOf(1, w, '10000', at, T0 + 12 * MIN), cRec], now: T0 + 21 * MIN });
        assert.deepEqual(totals(after), both('20000', 'keep'), why);
        // #1 closed at 00:21 and #3 listed 5 seconds later: the next timed look, and a look at the C bid alone, keep both.
        const three = listing(3, 'SOUL', '20000', '20000', { at: T0 + 21 * MIN + 5_000 });
        const kept = [recordOf(1, w, '10000', at, T0 + 12 * MIN, T0 + 21 * MIN), recordOf(3, w, '20000', at, T0 + 21 * MIN + 5_000), cRec];
        for (const look of [both(true, true), both(false, true)]) {
          const p = plan(cfg, { usdc: '160', trades: sales, brackets, listed: both(three, cBid), look, kept, now: T0 + 80 * MIN });
          assert.deepEqual(totals(p), ['keep', 'keep'], `${why}, a look at ${look[0] && look[1] ? 'both' : 'C alone'}`);
          assert.deepEqual(p.rebuy, [{ key: 'SOUL', buys: 'SOUL', left: 60_000_000n, covered: 60_000_000n }], why);
        }
        // Instead the price step pulled #1 at 00:30, and the same sync lists the bid afresh 20 seconds later: 20,000 SOUL,
        // 30 USDC in #1's place and the 30 kept since, and the C bid keeps its 100.
        const pulled = recordOf(1, w, '10000', at, T0 + 12 * MIN, T0 + 30 * MIN);
        const afresh = plan(cfg, { usdc: '160', trades: sales, brackets, listed: both(null, cBid), kept: [pulled, cRec], now: T0 + 30 * MIN + 20_000 });
        assert.deepEqual(totals(afresh), both('20000', 'keep'), `${why}, after a pull`);
        const four = listing(4, 'SOUL', '20000', '20000', { at: T0 + 30 * MIN + 20_000 });
        const later = [pulled, recordOf(4, w, '20000', at, T0 + 30 * MIN + 20_000), cRec];
        for (const look of [both(true, true), both(false, true)]) {
          assert.deepEqual(totals(plan(cfg, { usdc: '160', trades: sales, brackets, listed: both(four, cBid), look, kept: later, now: T0 + 90 * MIN })), ['keep', 'keep'], `${why}, after a pull`);
        }
      }
    }
  });

  test('review R3-10: over flows with bids that track SOUL\'s price or follow the reference price, whose records keep the price they were listed or repriced at (under their limit, or at it), tracked listings repriced, and pulled by the price step and listed afresh: a look made again at once changes nothing, and the price those records keep changes no plan, as such a bid is sized at its limit (400 flows of each, with rebuy and without; R3-3)', () => {
    const repeats: string[] = [];
    const differ: string[] = [];
    const seen = new Map<string, number>();
    let flows = 0;
    let compared = 0;
    for (let seed = 0; seed < 400; seed++) {
      for (const withRebuy of [false, true]) {
        for (const pulls of [false, true]) {
          const s = flowOf(seed, withRebuy, true, pulls, { moving: true });
          if (!s) continue;
          flows++;
          const name = `seed ${seed}, ${withRebuy ? 'with' : 'without'} rebuy${pulls ? ', with pulls' : ''}`;
          repeats.push(...s.repeats.map((r) => `${name}: ${r}`));
          // Two bids whose listings the records cannot tell apart (one of them tracks a price, say): a closed listing of
          // either counts at its record's price, as no entry is known for it.
          if (twinBids(s.cfg)) continue;
          // The same flow, with those records at their limit: every plan the same.
          const limits = flowOf(seed, withRebuy, true, pulls, { moving: true, atLimit: true })!;
          compared++;
          const k = s.trace.findIndex((t, n) => t !== limits.trace[n]);
          if (k >= 0 || s.trace.length !== limits.trace.length) differ.push(`${name}: plan ${k}: ${s.trace[k]} with the records' prices, ${limits.trace[k]} with the limits`);
          if (withRebuy) for (const [what, n] of s.counts) if (n > 0) seen.set(what, (seen.get(what) ?? 0) + 1);
        }
      }
    }
    assert.ok(flows > 1000, `${flows} flows ran`);
    assert.ok(compared > 500, `${compared} flows compared`);
    assert.deepEqual(repeats.slice(0, 5), []);
    assert.deepEqual(differ.slice(0, 5), []);
    // What the flows with rebuy reach, so that a change to the generator cannot leave a path out unseen.
    const least: Record<string, number> = {
      'a bid whose price moves listed again': 160, 'a tracked listing pulled': 40, 'a tracked listing repriced': 90, 'a listing whose price moves filled': 150
    };
    for (const [what, n] of Object.entries(least)) assert.ok((seen.get(what) ?? 0) >= n, `${what}: in ${seen.get(what) ?? 0} flows, fewer than ${n}`);
  });
});

/** Tokens, and prices a config may give them (USDC per whole token), for the random inputs of the sizing. */
const GEN_TOKENS = ['C', 'RA', 'TAZ', 'SOUL', 'KCAL'] as const;
const GEN_PRICES: Readonly<Record<string, readonly string[]>> = {
  C: ['0.98', '1.03', '1', '0.9712', '0.8'],
  RA: ['0.95', '1.10', '2', '1.234567'],
  TAZ: ['1.08', '0.5', '3.25'],
  SOUL: ['0.0028', '0.003', '0.0025', '2', '0.012345'],
  KCAL: ['1.5', '0.05', '0.0123']
};

/** Draws with `rnd`: a whole number from lo to hi, one of `xs`, true with chance p, and raw units up to about 10^k whole ones. */
function draws(rnd: () => number) {
  const int = (lo: number, hi: number): number => lo + Math.trunc(rnd() * (hi - lo + 1));
  const pick = <T>(xs: readonly T[]): T => xs[Math.trunc(rnd() * xs.length)]!;
  const chance = (p: number): boolean => rnd() < p;
  const units = (decimals: number, k: number): bigint => {
    const whole = BigInt(Math.trunc(10 ** (rnd() * k)));
    const frac = BigInt(Math.trunc(rnd() * 10 ** Math.min(decimals, 6))) * 10n ** BigInt(Math.max(0, decimals - 6));
    return whole * 10n ** BigInt(decimals) + frac;
  };
  return { int, pick, chance, units };
}

/**
 * One random input of planSizes, and brackets for it that keep nothing (P4). It varies what the sizing reads: bids
 * and sells at their prices, totals and smallest trades, some following the reference price (with an amount per day
 * or not) and some SOUL bids tracking a price; listings with what is left or not, paused, a take waiting, looked at or
 * not, listed at various times; entries blocked; balances read or not, with the SOUL and KCAL a seller keeps, and the
 * KCAL and ETH a buyer needs, or not; recurring orders; the bot's own trades still running; holdBack. The brackets
 * mostly buy a bid's token, and have credits at various times. The bot's records of its offers are whole (R3-10):
 * each listing's own, at the price it was listed at (an entry that tracks a price or follows the reference price:
 * under its limit, or at it), closed listings of the bids, some within a minute of the look, and when the look is made.
 */
function randomSizing(rnd: () => number, network: Network): { x: SizeInput; brackets: RebuyBracket[] } {
  const { int, pick, chance, units } = draws(rnd);
  const offers: BotOffer[] = [];
  for (let n = int(1, 6); n > 0; n--) {
    const side = chance(0.65) ? 'buy' : 'sell';
    const symbol = pick(GEN_TOKENS);
    const decimals = Math.min(tokenOf(symbol)!.decimals, 2);
    const price = pick(GEN_PRICES[symbol]!);
    const totalN = 1 + rnd() * (chance(0.5) ? 200 : 50_000);
    const minN = Math.min(totalN, 1 + rnd() * (chance(0.7) ? 5 : 50));
    const [min, maxN, totalT] = [minN, minN + rnd() * (totalN - minN), totalN].map((v) => v.toFixed(decimals)) as [string, string, string];
    const max = tokenToRaw(symbol, maxN) < tokenToRaw(symbol, min) ? min : maxN;
    const total = tokenToRaw(symbol, totalT) < tokenToRaw(symbol, max) ? max : totalT;
    const shape = chance(0.2) ? 'follow' : symbol === 'SOUL' && chance(0.3) ? 'track' : 'price';
    offers.push(shape === 'follow'
      ? { side, symbol, total, min, max, follow: { offsetBps: int(-300, 300), limitPrice: price, ...(chance(0.5) ? { dailyMax: (1 + rnd() * (Number(total) - 1)).toFixed(decimals) } : {}) } }
      : { side, symbol, total, min, max, price, ...(shape === 'track' ? { track: { source: 'coinpaprika', sources: ['coinpaprika'], marginPct: 1, marginBps: 100, limitPrice: pick(GEN_PRICES.SOUL!) } } : {}) });
  }
  const listed = offers.map((w, i): SizedListing | null => {
    if (chance(0.45)) return null;
    const cap = tokenToRaw(w.symbol, w.total);
    const total = chance(0.3) ? cap : (cap * BigInt(int(1, 1000))) / 1000n || 1n;
    const left = chance(0.15) ? null : chance(0.3) ? total : (total * BigInt(int(0, 1000))) / 1000n;
    const at = chance(0.2) ? undefined : chance(0.2) ? 0 : T0 + int(-10, 70) * MIN;
    return { id: 100 + i, total, left, hold: pick([null, null, null, null, 'take', 'paused'] as const), ...(at === undefined ? {} : { at }) };
  });
  const look = offers.map(() => chance(0.7));
  const blocked = offers.map(() => (chance(0.12) ? 'it has no price now' : null));
  const balance = (symbol: string): bigint => {
    if (symbol === 'KCAL') return chance(0.12) ? BigInt(int(0, 29)) * 10n ** 9n : units(10, 4) + 3n * 10n ** 10n;
    if (symbol === 'SOUL') return chance(0.1) ? BigInt(int(0, 109_999_999)) : units(8, 5) + 110_000_000n;
    return chance(0.15) ? 0n : units(tokenOf(symbol)!.decimals, 5);
  };
  const pha: PhaBalances | null = chance(0.08) ? null : new Map(GEN_TOKENS.map((s) => [s, { raw: balance(s), decimals: tokenOf(s)!.decimals }]));
  const usdc = chance(0.1) ? 0n : chance(0.2) ? units(6, 5) : units(6, 3);
  const base = chance(0.08) ? null : { usdc, eth: chance(0.08) ? 0n : 10n ** 15n };
  const take: TakeOrder[] = [];
  for (let k = int(0, 3); k > 0; k--) {
    const symbol = pick(GEN_TOKENS);
    take.push({ side: chance(0.6) ? 'buy' : 'sell', symbol, amount: (1 + rnd() * 29).toFixed(2), limit: pick(GEN_PRICES[symbol]!), everyS: 60 });
  }
  const trades: LocalTrade[] = [];
  for (let k = int(0, 5); k > 0; k--) {
    const symbol = pick(GEN_TOKENS);
    trades.push({
      id: 500 + k, network, offerId: chance(0.5) ? 100 + int(0, offers.length - 1) : 900, role: chance(0.5) ? 'S' : 'B', maker: chance(0.6), symbol,
      taz: units(tokenOf(symbol)!.decimals, 2).toString(), usdc: units(6, 2).toString(), price: '1000000',
      myPha: chance(0.9) ? ADDR.pha : newPha(), myBase: chance(0.9) ? ADDR.base.toLowerCase() : newBase().toLowerCase(),
      txs: chance(0.3) ? { baseLock: `0x${'22'.repeat(32)}` } : {}, status: pick([undefined, 'requested', 'accepted', 'pha_locked', 'base_locked', 'done'] as const),
      ...(chance(0.25) ? { endedAt: T0 } : {}), ...(chance(0.3) ? { h: `0x${'11'.repeat(32)}` } : {}), ...(chance(0.3) ? { t1: 5 } : {}),
      createdAt: T0, updatedAt: T0
    });
  }
  /** The modes of the records of offer #900 (some trades are on it) and of #100, drawn here so that the draws after them stay as they were. */
  const modes: Array<'instant' | 'standard'> = [chance(0.5) ? 'instant' : 'standard', chance(0.3) ? 'instant' : 'standard'];
  const holdBack: Record<string, string> = {};
  if (chance(0.4)) holdBack.USDC = chance(0.2) ? '0' : (rnd() * 60).toFixed(2);
  for (const s of GEN_TOKENS) if (chance(0.15)) holdBack[s] = chance(0.2) ? '0' : (rnd() * 100).toFixed(2);
  const bids = offers.filter((w) => w.side === 'buy').map((w) => w.symbol);
  const brackets: RebuyBracket[] = [];
  for (let k = int(1, 4); k > 0; k--) {
    const credits = Array.from({ length: int(0, 3) }, (_, c) => ({ id: 800 + c, at: T0 + int(0, 60) * MIN, usdc: units(6, 2) })).sort((a, b) => a.at - b.at || a.id - b.id);
    brackets.push({ key: pick(GEN_TOKENS), buys: bids.length > 0 && chance(0.75) ? pick(bids) : pick(GEN_TOKENS), bps: int(1, 10_000), left: 0n, credits, counted: { sales: credits.length, buys: 0 } });
  }
  // The records, drawn last (R3-10): when the look is made, then each listing's record, #100 closed when entry 0 has
  // no listing, #900 closed (an offer of no entry), and closed listings of the bids, some closed within a minute of the look.
  const now = chance(0.2) ? undefined : T0 + int(0, 80) * MIN;
  const recordOf = (id: number, w: BotOffer, total: bigint, createdAt: number, closedAt: number | null, mode: 'instant' | 'standard' = 'standard'): LocalOffer => {
    const limit = w.track?.limitPrice ?? w.follow?.limitPrice;
    const price = limit === undefined ? usdcToRaw(w.price!) : (usdcToRaw(limit) * BigInt(int(60, 100))) / 100n || 1n;
    return {
      id, network, side: w.side, symbol: w.symbol, tazTotal: total.toString(), tazMin: tokenToRaw(w.symbol, w.min).toString(), tazMax: total.toString(), price: price.toString(),
      follow: w.follow ? { offsetBps: w.follow.offsetBps, limitPrice: usdcToRaw(w.follow.limitPrice).toString(), ...(w.follow.dailyMax !== undefined ? { dailyMax: tokenToRaw(w.symbol, w.follow.dailyMax).toString() } : {}) } : null,
      mode, createdAt, closedAt
    } as unknown as LocalOffer;
  };
  const when = (): number => T0 + int(-10, 60) * MIN;
  const kept: LocalOffer[] = [];
  offers.forEach((w, i) => {
    const l = listed[i];
    if (l) kept.push(recordOf(100 + i, w, l.total, l.at ?? T0, null, i === 0 ? modes[1] : 'standard'));
    else if (i === 0) {
      const at = when();
      kept.push(recordOf(100, w, tokenToRaw(w.symbol, w.total), at, at + int(0, 30) * MIN, modes[1]));
    }
  });
  const other = { side: chance(0.5) ? 'buy' : 'sell', symbol: pick(GEN_TOKENS), total: '1', min: '1', max: '1', price: '1' } as BotOffer;
  const otherAt = when();
  kept.push(recordOf(900, other, tokenToRaw(other.symbol, '10'), otherAt, otherAt + int(0, 30) * MIN, modes[0]));
  offers.forEach((w, i) => {
    if (w.side !== 'buy' || !chance(0.5)) return;
    const total = (tokenToRaw(w.symbol, w.total) * BigInt(int(1, 1000))) / 1000n || 1n;
    const closedAt = now !== undefined && chance(0.5) ? now - int(0, 90) * 1000 : when() + int(0, 20) * MIN;
    kept.push(recordOf(200 + i, w, total, closedAt - int(0, 30) * MIN, closedAt));
  });
  return {
    x: { network, offers, blocked, take, listed, look, pha, base, trades, kept, address: ADDR, holdBack, usdcSymbol: network === 'mainnet' ? 'USDC' : 'mUSDC', ...(now === undefined ? {} : { now }) },
    brackets
  };
}

/**
 * One random input for P5, and its brackets: bids at fixed prices only, parsed as a config (so the kit lists each at
 * any size from its smallest trade up), recurring buy orders, holdBack, the bot's own buys still running, and brackets
 * that keep USDC, from credits at various times. Every listing is looked at with what is left known, and nothing is
 * paused, waiting, per day or blocked. Most listings are what a look a moment before listed (since then a sale may have
 * come in, takes filled some, the USDC moved); the others are made up. null: the config drawn is not one the kit takes.
 */
function poolSizing(rnd: () => number, network: Network): { x: SizeInput; brackets: RebuyBracket[] } | null {
  const { int, pick, chance, units } = draws(rnd);
  /** The smallest amount of `symbol` the kit lets one trade take at `price`, rounded up to hundredths. */
  const least = (symbol: string, price: string): bigint => {
    const t = tokenOf(symbol)!;
    const unit = 10n ** BigInt(t.decimals);
    const step = unit / 100n;
    const p = usdcToRaw(price);
    const worth = ((1_000_000n * unit + p - 1n) / p + step - 1n) / step * step;
    return worth > t.min ? worth : t.min;
  };
  const bids = Array.from({ length: int(1, 5) }, () => {
    const symbol = pick(GEN_TOKENS);
    const t = tokenOf(symbol)!;
    const price = pick(GEN_PRICES[symbol]!);
    const min = least(symbol, price) * BigInt(int(1, 4));
    const max = min * BigInt(int(1, 20));
    const total = max * BigInt(int(1, 10)) + (chance(0.3) ? (10n ** BigInt(t.decimals) / 100n) * BigInt(int(1, 99)) : 0n);
    return { symbol, total: plainAmount(total, t.decimals), min: plainAmount(min, t.decimals), max: plainAmount(max, t.decimals), price };
  });
  const take = Array.from({ length: int(0, 2) }, () => {
    const symbol = chance(0.6) ? pick(bids).symbol : pick(GEN_TOKENS);
    const price = pick(GEN_PRICES[symbol]!);
    return { symbol, amount: plainAmount(least(symbol, price) * BigInt(int(1, 8)), tokenOf(symbol)!.decimals), maxPrice: price, everyS: 60 };
  });
  let cfg: HostedBotConfig;
  try {
    cfg = parseHostedConfig({ network, bids, take, sizeFromBalances: true, holdBack: chance(0.4) ? { USDC: (rnd() * 40).toFixed(2) } : {} }, { apiKey: false });
  } catch {
    return null;
  }
  const tokens = cfg.offers.map((w) => w.symbol);
  const brackets = Array.from({ length: int(1, 4) }, (): RebuyBracket => {
    const credits = Array.from({ length: int(1, 3) }, (_, c) => ({ id: 800 + c, at: T0 + int(0, 60) * MIN, usdc: units(6, 2) })).sort((a, b) => a.at - b.at || a.id - b.id);
    const sum = credits.reduce((a, c) => a + c.usdc, 0n);
    const left = chance(0.15) ? 0n : chance(0.4) ? sum : (sum * BigInt(int(0, 100))) / 100n;
    return { key: pick(GEN_TOKENS), buys: chance(0.75) ? pick(tokens) : pick(GEN_TOKENS), bps: 10_000, left, credits, counted: { sales: credits.length, buys: 0 } };
  });
  const trades = Array.from({ length: int(0, 2) }, (_, k): LocalTrade => ({
    id: 600 + k, network, offerId: 1, role: 'B', maker: true, symbol: pick(tokens), taz: '1', usdc: units(6, 1).toString(), price: '1',
    myPha: ADDR.pha, myBase: ADDR.base.toLowerCase(), txs: {}, status: pick(['requested', 'accepted', 'pha_locked'] as const), createdAt: T0, updatedAt: T0
  }));
  const need = cfg.offers.reduce((a, w) => a + usdcFor(tokenToRaw(w.symbol, w.total), usdcToRaw(w.price!), w.symbol), 0n) + brackets.reduce((a, b) => a + b.left, 0n);
  const input = (usdc: bigint, listed: ReadonlyArray<SizedListing | null>): SizeInput => ({
    network, offers: cfg.offers, take: cfg.take, listed, look: cfg.offers.map(() => true), pha: new Map(P2P_TOKENS.map((t) => [t.symbol, { raw: 10n ** 13n, decimals: t.decimals }])),
    base: { usdc, eth: 10n ** 15n }, trades, kept: [], address: ADDR, holdBack: cfg.holdBack, usdcSymbol: network === 'mainnet' ? 'USDC' : 'mUSDC'
  });
  const usdc = (need * BigInt(int(0, 130))) / 100n;
  const first = planSizes({ ...input(usdc, cfg.offers.map(() => null)), brackets });
  const listed = first.steps.map((st, i): SizedListing | null => {
    const at = chance(0.15) ? undefined : chance(0.1) ? 0 : T0 + int(-10, 70) * MIN;
    const made = (total: bigint): SizedListing => ({ id: 100 + i, total, left: chance(0.5) ? total : (total * BigInt(int(0, 1000))) / 1000n, hold: null, ...(at === undefined ? {} : { at }) });
    const w = cfg.offers[i]!;
    if (st.do === 'list' && chance(0.85)) return made(tokenToRaw(w.symbol, st.offer.total));
    if (!chance(0.35)) return null;
    const cap = tokenToRaw(w.symbol, w.total);
    return made(chance(0.3) ? cap : (cap * BigInt(int(1, 1000))) / 1000n || 1n);
  });
  const moved = chance(0.3) ? usdc : usdc + (usdc * BigInt(int(-30, 30))) / 100n + (chance(0.3) ? units(6, 2) : 0n);
  return { x: input(moved > 0n ? moved : 0n, listed), brackets };
}

/**
 * The bids' pool and its parts, worked out from the spec's rules apart from planSizes: the USDC less what the bot's
 * own buys still take; each bracket's part as far as that covers it, in their order (covered); then one order of each
 * recurring buy order from the parts kept for its token first, and then from the shared rest, as far as they cover it
 * (an order never spends what is kept to buy other tokens). The pool is the USDC less what those orders hold back;
 * poolWhole, the USDC less one whole order of each, as without rebuy.
 */
function partsModel(x: SizeInput, brackets: readonly RebuyBracket[]): { pool: bigint; shared: bigint; parts: bigint[]; covered: bigint[]; poolWhole: bigint } {
  const pos = (v: bigint) => (v > 0n ? v : 0n);
  const all = pos(x.base!.usdc - usdcStillOwed(x.trades, x.address.base.toLowerCase()));
  let shared = all;
  const parts = brackets.map((b) => {
    const p = b.left < shared ? b.left : shared;
    shared -= p;
    return p;
  });
  const covered = [...parts];
  let orders = 0n;
  let wholeOrders = 0n;
  for (const o of x.take) {
    if (o.side !== 'buy') continue;
    let a = usdcFor(tokenToRaw(o.symbol, o.amount), usdcToRaw(o.limit), o.symbol);
    wholeOrders += a;
    brackets.forEach((b, j) => {
      if (b.buys !== o.symbol) return;
      const t = a < parts[j]! ? a : parts[j]!;
      parts[j] = parts[j]! - t;
      orders += t;
      a -= t;
    });
    const t = a < shared ? a : shared;
    shared -= t;
    orders += t;
  }
  return { pool: pos(all - orders), shared, parts, covered, poolWhole: pos(all - wholeOrders) };
}

/** A generator with a fixed seed (mulberry32): the same numbers on every run. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** A copy of `xs` in another order (Fisher-Yates, with `rnd`). */
function shuffled<T>(xs: readonly T[], rnd: () => number): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

// ── The runner: trade() on a fake kit, in virtual time ──────────────────────

/** A real wait, for the runner's own steps (all on promises here) to settle between two virtual ticks. */
const settle = (ms = 8) => new Promise<void>((r) => setTimeout(r, ms));

/** Virtual time, as test/examples.test.ts keeps it: a wait lasts until advance() reaches it, or its signal aborts. */
class VTime {
  ms: number;
  #timers: Array<{ at: number; done: () => void }> = [];

  constructor(start: number) {
    this.ms = start;
  }

  now = (): number => this.ms;

  /** A wait of the runner, or of a fake read. A wait of 0 ends at once, as the kit's own does (src/board.ts sleep). */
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

  /** Moves the clock on by `ms`: every wait due on the way ends at its own time, in order. */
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

  /** Moves the clock on to `at` (ms). */
  async to(at: number): Promise<void> {
    assert.ok(at >= this.ms, `the clock is at ${this.ms}, past ${at}`);
    await this.advance(at - this.ms);
  }
}

/** Awaits `p` while virtual time moves on, a second at a time. */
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

/**
 * The part of a Kit the runner and the dry run use, recording every call: test/examples.test.ts's FakeKit, on
 * mainnet. The board says every listing has its total left, and no take waits on it unless `taking` names it. run()
 * lasts until its signal aborts, and keeps the Policy it was given.
 */
class RebuyKit {
  readonly address = { pha: newPha(), base: newBase() };
  offers: LocalOffer[] = [];
  trades: LocalTrade[] = [];
  calls: Array<{ fn: string; arg?: unknown; at: number }> = [];
  running = false;
  policy: Policy | undefined;
  /** Raw units of every token on Phantasma, and raw USDC on Base. */
  tokens = 10n ** 13n;
  usdc = 0n;
  /** Raw units of one token, where it holds another amount than `tokens`. */
  held = new Map<string, bigint>();
  /** The board's public list (board.offers): what a dry run reads of the listings. */
  book: Offer[] = [];
  /** The calls that fail while named here: 'balances', 'readFunds'. */
  failing = new Set<string>();
  /** How often the balances, and the board's word on an offer, were read. */
  reads = { balances: 0, readFunds: 0, heartbeat: 0 };
  /** How long a Base read takes to answer (virtual ms). */
  readFundsMs = 0;
  /** The offers (by id) on which the board shows a take waiting for the bot's answer. */
  taking = new Set<number>();
  #next = 1;

  constructor(readonly vt: VTime, readonly network: Network = 'mainnet') {}

  /** The price the board lists an offer at, where it is not the record's yet. */
  boardPrice = new Map<number, string>();

  #call(fn: string, arg?: unknown): void {
    this.calls.push({ fn, arg, at: this.vt.now() });
  }

  /** As the store's patchOffer: a price joins the history, unless it is the last one there already. */
  #record(o: LocalOffer, price: string): void {
    o.price = price;
    if (o.priceHistory.at(-1)?.price !== price) o.priceHistory = [...o.priceHistory, { price, at: this.vt.now() }];
  }

  count(fn: string): number {
    return this.calls.filter((c) => c.fn === fn).length;
  }

  readonly board = {
    api: 'https://apiops.saturnx.cc',
    offers: async (): Promise<Offer[]> => this.book,
    recent: async () => ({ trades: [], next: null }),
    reference: async () => { throw new Error('no reference on the fake kit'); },
    heartbeat: async (id: number, _token: string) => {
      this.reads.heartbeat++;
      const o = this.offers.find((x) => x.id === id);
      if (!o || o.closedAt != null) throw new BoardError('CLOSED', 409, false);
      return { offer: { id, status: 'open', price: this.boardPrice.get(id) ?? o.price, remaining: o.tazTotal, follow: null } as unknown as Offer, trades: (this.taking.has(id) ? [{ id: 0, status: 'requested' }] : []) as unknown as Trade[], waited: false };
    }
  };

  readonly store = {
    listOffers: async () => this.offers.map((o) => ({ ...o })),
    listTrades: async () => this.trades.map((t) => ({ ...t })),
    /** A new price in the record alone: the board goes on listing the one it had. */
    patchOffer: async (id: number, patch: { price?: string }): Promise<LocalOffer> => {
      const o = this.offers.find((x) => x.id === id)!;
      if (!this.boardPrice.has(id)) this.boardPrice.set(id, o.price);
      this.#record(o, patch.price!);
      return { ...o };
    },
    listPending: async () => []
  };

  readonly pha = {
    balances: async () => {
      this.reads.balances++;
      if (this.failing.has('balances')) throw new Error('the fake node is away');
      return new Map(P2P_TOKENS.map((t) => [t.symbol, { raw: this.held.get(t.symbol) ?? this.tokens, decimals: t.decimals }]));
    }
  };

  readonly base = {
    readFunds: async () => {
      this.reads.readFunds++;
      if (this.readFundsMs > 0) await this.vt.sleep(this.readFundsMs);
      if (this.failing.has('readFunds')) throw new Error('the fake node is away');
      return { usdc: this.usdc, allowance: 0n, eth: 10n ** 18n };
    }
  };

  async postOffer(o: OfferInput): Promise<LocalOffer> {
    this.#call('postOffer', o);
    const raw = (v: string) => tokenToRaw(o.symbol, v).toString();
    const rec: LocalOffer = {
      id: this.#next++, network: this.network, side: o.side, symbol: o.symbol, makerPha: this.address.pha, makerBase: this.address.base.toLowerCase(),
      tazTotal: raw(o.total), tazMin: raw(o.min), tazMax: raw(o.max), price: usdcToRaw(o.price!).toString(),
      makerToken: 'ab'.repeat(32), tokenSource: 'client', priceHistory: [], follow: null,
      acceptOnTheirOwn: o.acceptOnTheirOwn !== false, mode: o.mode ?? 'standard', createdAt: this.vt.now(), closedAt: null
    };
    this.offers.push(rec);
    return rec;
  }

  async cancelOffer(id: number): Promise<void> {
    this.#call('cancelOffer', id);
    const o = this.offers.find((x) => x.id === id);
    assert.ok(o, `cancel of an offer the kit does not keep (#${id})`);
    o.closedAt = this.vt.now();
  }

  /** As the kit: a fixed price for a kept offer, which joins its record and price history; the board takes it. */
  async repriceOffer(id: number, change: { price: string }): Promise<void> {
    this.#call('repriceOffer', { id, ...change });
    const o = this.offers.find((x) => x.id === id && x.closedAt == null);
    assert.ok(o, `reprice of an offer the kit does not keep open (#${id})`);
    this.#record(o, usdcToRaw(change.price).toString());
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

describe('rebuy: the runner (trade() on a fake kit, in virtual time)', () => {
  /** The runs start an hour after `since`; `at(s)` is `s` seconds after that. A run's syncs come at its start, then every 60 s. */
  const START = T0 + 60 * MIN;
  const at = (s: number): number => START + s * 1000;
  /** The owner's market bot on mainnet (spec 6.1): a SOUL sell offer, then a C bid and a SOUL bid, sized from the balances. */
  const owner = (rebuy: unknown, o: Record<string, unknown> = {}): HostedBotConfig =>
    parseHostedConfig({ network: 'mainnet', offers: [SELL_SOUL], bids: [BUY_C, BUY_SOUL], sizeFromBalances: true, holdBack: { SOUL: '2' }, rebuy, ...o }, { apiKey: false });
  /** A SOUL sell offer and a SOUL bid alone: every bid is listed, so no short bid is tried again every 5 minutes. */
  const soulOnly = (): HostedBotConfig => owner({ SOUL: SOUL_ENTRY }, { bids: [BUY_SOUL] });
  /** A kit holding `usdc` USDC, and the SOUL to list the sell offer at its total exactly (50,000, with the 2 held back and the 1.1 every seller keeps free). */
  const kitOf = (vt: VTime, usdc: string): RebuyKit => {
    const kit = new RebuyKit(vt);
    kit.usdc = usdcToRaw(usdc);
    kit.held.set('SOUL', tokenToRaw('SOUL', '50003.1'));
    return kit;
  };
  /**
   * Trade #id on the bot's sell offer #1: 10,050.251 SOUL at 0.0030 for 30,150,753 raw USDC, 30 USDC after the fee of
   * 50 bps. Its SOUL is locked (h), its secret left `sent`; it ended at `ended` (null: not yet, its USDC is on its way).
   */
  const soldOn = (kit: RebuyKit, id: number, sent: number, ended: number | null): LocalTrade => ({
    id, network: kit.network, offerId: 1, role: 'S', maker: true, symbol: 'SOUL', taz: '1005025100000', usdc: '30150753', price: '3000', feeShown: 50,
    myPha: kit.address.pha, myBase: kit.address.base.toLowerCase(), h: `0x${'11'.repeat(32)}`, txs: {}, secretSentAt: sent, createdAt: sent - MIN, updatedAt: ended ?? sent,
    ...(ended === null ? { status: 'base_locked' as const } : { status: 'done' as const, endedAt: ended })
  });
  /** A hosted session of the runner on `kit`, with the host's kept sizing time (`saved`) and each look's sentence (`said`). */
  const hostedRun = (kit: RebuyKit, cfg: HostedBotConfig, saved: number[] = [], said: string[] = []) => {
    const out = sink();
    const end = new AbortController();
    const sized = { load: () => saved.at(-1) ?? null, save: (t: number, line?: string) => { saved.push(t); said.push(line ?? ''); } };
    const p = trade(kit as unknown as BotKit, cfg, { say: out.out, usdc: 'USDC', now: kit.vt.now, sleep: kit.vt.sleep, signals: new EventEmitter(), session: { until: end.signal, sized } });
    return { lines: out.lines, end, p, saved, said };
  };
  const stop = async (vt: VTime, s: { end: AbortController; p: Promise<number> }) => {
    s.end.abort();
    assert.equal(await drive(vt, s.p), SESSION_PAUSED);
  };
  const posts = (kit: RebuyKit) => kit.calls.filter((c) => c.fn === 'postOffer').map((c) => c.arg as OfferInput);
  const cancels = (kit: RebuyKit) => kit.calls.filter((c) => c.fn === 'cancelOffer').map((c) => [c.arg, c.at]);

  // The bot's lines, word for word.
  const LISTED_SELL = 'Listed offer #1: sell 50000 SOUL (1000 to 20000 per trade) at 0.0030 USDC.';
  const listedC = (id: number, total: string) => `Listed offer #${id}: buy ${total} C (2 to ${total} per trade) at 0.98 USDC (what its USDC covers; the config allows up to 1000 C).`;
  const listedSoul = (id: number, total: string, max = total) => `Listed offer #${id}: buy ${total} SOUL (1000 to ${max} per trade) at 0.0028 USDC (what its USDC covers; the config allows up to 200000 SOUL).`;
  const SOUL_SHORT = 'Not listing buy 200000 SOUL (1000 to 20000 per trade) at 0.0028 USDC now: this bot\'s Base address holds 100 USDC, of which 0.0008 USDC are free for this offer, less than the smallest trade needs (2.8 USDC).';
  const sold = (id: number, kept: string) => `Trade #${id} sold 10,050.251 SOUL for 30 USDC after the fee: rebuy keeps that USDC to buy SOUL (${kept} USDC kept from SOUL sales now).`;
  const waitsForSale = (offer: number, id: number) => `Offer #${offer} is not sized now: the USDC of trade #${id}, a SOUL sale that rebuy keeps, is on its way to this bot. The bot looks again at the next sync.`;
  const bidsWait = (id: number) => `Bids without a listing are not listed now: the USDC of trade #${id}, a SOUL sale that rebuy keeps, is on its way to this bot; they are listed once it has come in, within 10 minutes.`;
  const relisted = (id: number, left: string) => `Offer #${id} cancelled to list it again at what its USDC covers (it had ${left} left).`;
  const SIZING_TWO = 'Sizes its offers from the balances, looking every 3600 s: each offer lists what the bot holds (a buy offer: what its USDC covers), at most its total; it holds back 2 SOUL; it keeps the USDC of its SOUL sales to buy SOUL, and the USDC of its C sales to buy C (rebuy).';
  const WARN_C = 'rebuy.C: the config sells no C (no entry in offers and no sell order in take), so no new sale adds to it; what it kept from earlier sales is still kept to buy C.';
  const C_POST = (total: string) => ({ side: 'buy', symbol: 'C', total, min: '2', max: total, price: '0.98', acceptOnTheirOwn: true });
  const SELL_POST = { side: 'sell', symbol: 'SOUL', total: '50000', min: '1000', max: '20000', price: '0.0030', acceptOnTheirOwn: true };

  test('R1: the owner\'s case end to end (6.1): no bid is listed or sized while a sale\'s USDC is on its way; once it is in, the SOUL bid is listed with it at the next sync, and the timed look leaves both bids as they are', async () => {
    const vt = new VTime(START);
    const kit = kitOf(vt, '100');
    const s = hostedRun(kit, owner({ SOUL: SOUL_ENTRY }));
    await settle();
    // 1. The start, with 100 USDC: nothing is kept yet. C lists 102.04 C (99.9992 USDC), and the SOUL bid is short.
    assert.deepEqual(s.saved, [START], 'the first look is made at the start');
    assert.deepEqual(posts(kit), [SELL_POST, C_POST('102.04')]);
    assert.deepEqual(s.lines, [LISTED_SELL, listedC(2, '102.04'), SOUL_SHORT, 'Sized the offers from the balances: 2 listed. Kept for rebuy: nothing now. The next look is in 3600 s.']);
    // 2. Trade #812 sells 10,050.251 SOUL on offer #1: its secret leaves, and its 30 USDC are on their way. The SOUL bid,
    // short, is not tried at its 5 minutes (3300 s): nothing is read, listed or cancelled.
    await vt.to(at(3290));
    kit.trades.push(soldOn(kit, 812, vt.now(), null));
    const reads = { ...kit.reads };
    let n = s.lines.length;
    await vt.to(at(3590));
    assert.deepEqual(kit.reads, reads);
    assert.equal(s.lines.length, n);
    // The timed look while the trade has not ended: C waits as it is listed, and the SOUL bid is not listed.
    await vt.to(at(3600));
    assert.deepEqual(s.lines.slice(n), [
      waitsForSale(2, 812), bidsWait(812),
      'Sized the offers from the balances: 1 left as listed, 1 waiting for a sale\'s USDC. Kept for rebuy: 30 USDC from SOUL sales, to buy SOUL. The next look is in 300 s (not every offer could be decided now).'
    ]);
    assert.equal(kit.count('postOffer'), 2);
    assert.equal(kit.count('cancelOffer'), 0);
    // 3. The trade ends, and its 30 USDC are in: the next sync says the sale, and lists the SOUL bid with them. C stays.
    Object.assign(kit.trades.find((r) => r.id === 812)!, { status: 'done', endedAt: vt.now(), updatedAt: vt.now() });
    kit.usdc = usdcToRaw('130');
    n = s.lines.length;
    await vt.to(at(3660));
    assert.deepEqual(s.lines.slice(n), [sold(812, '30'), listedSoul(3, '10714.57'), 'Every offer is sized now. The next look is in 3540 s.']);
    assert.deepEqual(posts(kit)[2], { side: 'buy', symbol: 'SOUL', total: '10714.57', min: '1000', max: '10714.57', price: '0.0028', acceptOnTheirOwn: true });
    assert.equal(kit.calls.filter((c) => c.fn === 'postOffer')[2]!.at, at(3660));
    assert.equal(kit.count('cancelOffer'), 0);
    // 4. The next timed look leaves both bids as they are; the sentence kept for the host says what rebuy keeps.
    n = s.lines.length;
    await vt.to(at(7200));
    const look = 'Sized the offers from the balances: 3 left as listed. Kept for rebuy: 30 USDC from SOUL sales, to buy SOUL. The next look is in 3600 s.';
    assert.deepEqual(s.lines.slice(n), [look]);
    assert.equal(s.said.at(-1), look);
    assert.deepEqual(s.saved, [START, at(300), at(3600), at(7200)]);
    assert.equal(kit.count('postOffer'), 3);
    assert.equal(kit.count('cancelOffer'), 0);
    await stop(vt, s);
  });

  test('R2: the same without rebuy, as before: the SOUL bid is listed at its short try, and the timed look lists C again at 132.65 C and cancels the SOUL bid (the sale\'s USDC buys C)', async () => {
    const vt = new VTime(START);
    const kit = kitOf(vt, '100');
    const s = hostedRun(kit, owner({}));
    await settle();
    assert.deepEqual(s.lines, [LISTED_SELL, listedC(2, '102.04'), SOUL_SHORT, 'Sized the offers from the balances: 2 listed. The next look is in 3600 s.']);
    await vt.to(at(3290));
    kit.trades.push(soldOn(kit, 812, vt.now(), null));
    let n = s.lines.length;
    await vt.to(at(3600));
    assert.deepEqual(s.lines.slice(n), ['Sized the offers from the balances: 2 left as listed. The next look is in 3600 s.']);
    Object.assign(kit.trades.find((r) => r.id === 812)!, { status: 'done', endedAt: vt.now(), updatedAt: vt.now() });
    kit.usdc = usdcToRaw('130');
    n = s.lines.length;
    await vt.to(at(3900));
    assert.deepEqual(s.lines.slice(n), [listedSoul(3, '10714.57')], 'no sale is said; the SOUL bid is listed at its short try, 5 minutes after the last');
    assert.equal(kit.calls.filter((c) => c.fn === 'postOffer')[2]!.at, at(3900));
    n = s.lines.length;
    await vt.to(at(7200));
    assert.deepEqual(s.lines.slice(n), [
      relisted(2, '102.04 C'), listedC(4, '132.65'),
      'Offer #3 cancelled: this bot\'s Base address holds 130 USDC, of which 0.003 USDC are free for this offer, less than the smallest trade needs (2.8 USDC).',
      'Sized the offers from the balances: 1 listed again, 1 cancelled, 1 left as listed. The next look is in 3600 s.'
    ]);
    assert.deepEqual(posts(kit)[3], C_POST('132.65'));
    assert.deepEqual(cancels(kit), [[2, at(7200)], [3, at(7200)]]);
    await stop(vt, s);
  });

  test('R3: a session\'s start reads nothing for a sale that ended more than 3 minutes before it; one that ended within 3 minutes is said by that session, and its bid looked at', async () => {
    const vt = new VTime(START);
    const kit = kitOf(vt, '100');
    const saved: number[] = [];
    const s1 = hostedRun(kit, soulOnly(), saved);
    await settle();
    assert.deepEqual(s1.lines, [LISTED_SELL, listedSoul(2, '35714.28', '20000'), 'Sized the offers from the balances: 2 listed. Kept for rebuy: nothing now. The next look is in 3600 s.']);
    await stop(vt, s1);
    // Trade #812 ends between two sessions, 10 minutes before the next one starts.
    kit.trades.push(soldOn(kit, 812, at(100), at(200)));
    kit.usdc = usdcToRaw('130');
    await vt.to(at(800));
    const reads = { ...kit.reads };
    const s2 = hostedRun(kit, soulOnly(), saved);
    await settle();
    await vt.to(at(1000));
    assert.equal(kit.count('run'), 2);
    assert.deepEqual(kit.reads, reads, 'no balance is read, and the board is asked about no offer');
    assert.deepEqual(s2.lines, [], 'and the sale is not said');
    await stop(vt, s2);
    // Trade #813 ends 60 s before the next session starts: that session says it, and looks at the SOUL bid at once.
    kit.trades.push(soldOn(kit, 813, at(1500), at(1540)));
    kit.usdc = usdcToRaw('160');
    await vt.to(at(1600));
    const s3 = hostedRun(kit, soulOnly(), saved);
    await settle();
    assert.deepEqual(s3.lines, [sold(813, '60'), relisted(2, '35,714.28 SOUL'), listedSoul(3, '57142.85', '20000')]);
    assert.deepEqual(cancels(kit), [[2, at(1600)]]);
    assert.deepEqual(saved, [START], 'the bid looked at for a sale is no timed look');
    await stop(vt, s3);
  });

  test('R4: a listed bid is looked at for a sale at the next sync, and for another sale not before 5 minutes (sizeAgainMs) after that look; each sale is said at the sync after its end', async () => {
    const vt = new VTime(START);
    const kit = kitOf(vt, '100');
    const s = hostedRun(kit, soulOnly());
    await settle();
    assert.deepEqual(posts(kit).map((o) => o.total), ['50000', '35714.28']);
    await vt.to(at(130));
    kit.trades.push(soldOn(kit, 812, at(100), at(130)));
    kit.usdc = usdcToRaw('130');
    let n = s.lines.length;
    await vt.to(at(180));
    assert.deepEqual(s.lines.slice(n), [sold(812, '30'), relisted(2, '35,714.28 SOUL'), listedSoul(3, '46428.57', '20000')]);
    // Trade #813 ends 60 s after #812.
    await vt.to(at(190));
    kit.trades.push(soldOn(kit, 813, at(160), at(190)));
    kit.usdc = usdcToRaw('160');
    n = s.lines.length;
    await vt.to(at(240));
    assert.deepEqual(s.lines.slice(n), [sold(813, '60')]);
    const reads = { ...kit.reads };
    await vt.to(at(479));
    assert.deepEqual(kit.reads, reads, 'nothing is read for the bid in between');
    n = s.lines.length;
    await vt.to(at(480));
    assert.deepEqual(s.lines.slice(n), [relisted(3, '46,428.57 SOUL'), listedSoul(4, '57142.85', '20000')]);
    assert.deepEqual(cancels(kit), [[2, at(180)], [3, at(480)]]);
    await stop(vt, s);
  });

  test('R5: a bid without a listing that a sale\'s USDC is kept for is tried at the next sync after the sale, not at the end of the 5 minutes after its last short try', async () => {
    for (const rebuy of [{ SOUL: SOUL_ENTRY }, {}]) {
      const vt = new VTime(START);
      const kit = kitOf(vt, '100');
      const s = hostedRun(kit, owner(rebuy));
      await settle();
      assert.equal(s.lines[2], SOUL_SHORT);
      await vt.to(at(300));
      assert.equal(kit.reads.readFunds, 2, 'the short SOUL bid was tried again at 300 s');
      // The sale ends 30 s after that try.
      await vt.to(at(330));
      kit.trades.push(soldOn(kit, 812, at(310), at(330)));
      kit.usdc = usdcToRaw('130');
      const n = s.lines.length;
      await vt.to(at(600));
      const listed = kit.calls.filter((c) => c.fn === 'postOffer').slice(2);
      assert.deepEqual(listed.map((c) => [(c.arg as OfferInput).total, c.at]), [['10714.57', 'SOUL' in rebuy ? at(360) : at(600)]], JSON.stringify(rebuy));
      assert.deepEqual(s.lines.slice(n), 'SOUL' in rebuy ? [sold(812, '30'), listedSoul(3, '10714.57')] : [listedSoul(3, '10714.57')]);
      await stop(vt, s);
    }
  });

  test('R6: a sale whose USDC has been on its way for more than 10 minutes holds nothing back: the timed look sizes the bids, with what rebuy keeps', async () => {
    const vt = new VTime(START);
    const kit = kitOf(vt, '100');
    const s = hostedRun(kit, owner({ SOUL: SOUL_ENTRY }));
    await settle();
    await vt.to(at(3590));
    // Its secret left 11 minutes and 10 seconds before the timed look, and the trade has not ended.
    kit.trades.push(soldOn(kit, 812, at(2930), null));
    const n = s.lines.length;
    await vt.to(at(3600));
    assert.deepEqual(s.lines.slice(n), [
      relisted(2, '102.04 C'), listedC(3, '71.42'), listedSoul(4, '10717.28'),
      'Sized the offers from the balances: 1 listed again, 1 listed, 1 left as listed. Kept for rebuy: 30 USDC from SOUL sales, to buy SOUL. The next look is in 3600 s.'
    ]);
    assert.deepEqual(cancels(kit), [[2, at(3600)]]);
    await stop(vt, s);
  });

  test('R7: a listed bid waits for a sale\'s USDC for three minutes at most (WAIT_MS), then is decided on the figures of the moment', async () => {
    const vt = new VTime(START);
    const kit = kitOf(vt, '100');
    const s = hostedRun(kit, owner({ SOUL: SOUL_ENTRY }));
    await settle();
    await vt.to(at(3590));
    kit.trades.push(soldOn(kit, 812, at(3590), null));
    let n = s.lines.length;
    await vt.to(at(3600));
    assert.deepEqual(s.lines.slice(n), [
      waitsForSale(2, 812), bidsWait(812),
      'Sized the offers from the balances: 1 left as listed, 1 waiting for a sale\'s USDC. Kept for rebuy: 30 USDC from SOUL sales, to buy SOUL. The next look is in 300 s (not every offer could be decided now).'
    ]);
    // C is looked at again at each sync: it waits at 3660 s and 3720 s, the second and third look in a row.
    n = s.lines.length;
    await vt.to(at(3720));
    assert.deepEqual(s.lines.slice(n), [], 'the notes are said once');
    assert.equal(kit.count('cancelOffer'), 0);
    await vt.to(at(3780));
    assert.deepEqual(s.lines.slice(n), [relisted(2, '102.04 C'), listedC(3, '71.42'), 'Every offer is sized now. The next look is in 3420 s.']);
    assert.deepEqual(cancels(kit), [[2, at(3780)]]);
    assert.equal(kit.count('postOffer'), 3, 'the SOUL bid is still not listed: the sale\'s USDC is on its way');
    await stop(vt, s);
  });

  test('6.2 at a timed look: a capped SOUL bid listed after the sale holds the sale\'s USDC, so the C bid after it keeps its share and stays as listed', async () => {
    const vt = new VTime(START);
    const kit = kitOf(vt, '130');
    // Trade #811 ended before the run: 30 USDC are kept for SOUL.
    kit.trades.push(soldOn(kit, 811, T0 + 20 * MIN, T0 + 21 * MIN));
    const capped = { symbol: 'SOUL', total: '10714.57', min: '1000', max: '10714.57', price: '0.0028' };
    const s = hostedRun(kit, owner({ SOUL: SOUL_ENTRY }, { bids: [capped, BUY_C] }));
    await settle();
    // SOUL lists its total from the 30 kept and 796 raw shared; C lists 102.04 C from the rest.
    assert.deepEqual(posts(kit).slice(1).map((o) => o.total), ['10714.57', '102.04']);
    const n = s.lines.length;
    await vt.to(at(3600));
    assert.deepEqual(s.lines.slice(n), ['Sized the offers from the balances: 3 left as listed. Kept for rebuy: 30 USDC from SOUL sales, to buy SOUL. The next look is in 3600 s.']);
    assert.equal(kit.count('cancelOffer'), 0);
    await stop(vt, s);
  });

  test('R8: a recurring buy order spends none of the USDC kept to buy other tokens: it is lowered, or takes nothing, also when the USDC cannot be read; an order for a token rebuy keeps USDC for runs as written, with no read of its own', async () => {
    const vt = new VTime(START);
    const kit = kitOf(vt, '70');
    // No bid: the sizing reads no USDC, so every Base read is the C order's.
    const cfg = owner({ SOUL: SOUL_ENTRY }, {
      bids: [], take: [{ symbol: 'C', amount: '100', maxPrice: '0.98', everyS: 60 }, { symbol: 'SOUL', amount: '4000', maxPrice: '0.0028', everyS: 60 }]
    });
    kit.trades.push(soldOn(kit, 811, T0 + 20 * MIN, T0 + 21 * MIN));
    const s = hostedRun(kit, cfg);
    await settle();
    const buys = () => kit.calls.filter((c) => c.fn === 'buyUpTo').map((c) => c.arg);
    const SOUL_ORDER = { symbol: 'SOUL', amount: '4000', maxPrice: '0.0028' };
    // 70 USDC, 30 of them kept for SOUL: the C order takes 40 USDC's worth at most, 40.81 C.
    assert.deepEqual(buys(), [{ symbol: 'C', amount: '40.81', maxPrice: '0.98' }, SOUL_ORDER]);
    assert.ok(s.lines.includes('The order to buy 100 C takes at most 40.81 C now: rebuy keeps 30 USDC to buy SOUL.'), s.lines.join('\n'));
    // A buy of the bot's own still takes 10 USDC: 30.61 C.
    kit.trades.push({
      id: 900, network: 'mainnet', offerId: 77, role: 'B', maker: false, symbol: 'C', taz: '10204081', usdc: '10000000', price: '980000',
      myPha: kit.address.pha, myBase: kit.address.base.toLowerCase(), txs: {}, status: 'accepted', createdAt: vt.now(), updatedAt: vt.now()
    });
    await vt.to(at(60));
    assert.deepEqual(buys().slice(2), [{ symbol: 'C', amount: '30.61', maxPrice: '0.98' }, SOUL_ORDER]);
    assert.ok(s.lines.includes('The order to buy 100 C takes at most 30.61 C now: rebuy keeps 30 USDC to buy SOUL.'), s.lines.join('\n'));
    // That buy has ended, and the bot holds 30 USDC, all kept for SOUL: the C order takes nothing.
    Object.assign(kit.trades.find((r) => r.id === 900)!, { status: 'done', endedAt: vt.now() });
    kit.usdc = usdcToRaw('30');
    await vt.to(at(120));
    assert.deepEqual(buys().slice(4), [SOUL_ORDER]);
    assert.ok(s.lines.includes('The order to buy 100 C takes nothing now: rebuy keeps 30 USDC to buy SOUL, and the rest of this bot\'s USDC buys no C at 0.98 USDC; looking again every 60 s.'), s.lines.join('\n'));
    // The USDC cannot be read: the C order takes nothing.
    kit.usdc = usdcToRaw('70');
    kit.failing.add('readFunds');
    await vt.to(at(180));
    assert.deepEqual(buys().slice(5), [SOUL_ORDER]);
    assert.ok(s.lines.includes('The order to buy 100 C takes nothing now: this bot\'s USDC balance could not be read (the fake node is away), and rebuy keeps 30 USDC to buy SOUL; looking again every 60 s.'), s.lines.join('\n'));
    assert.equal(kit.reads.readFunds, 4, 'one Base read per run of the C order, none for the SOUL order');
    // Read again: lowered again, and said again.
    kit.failing.delete('readFunds');
    const n = s.lines.length;
    await vt.to(at(240));
    assert.deepEqual(buys().slice(6), [{ symbol: 'C', amount: '40.81', maxPrice: '0.98' }, SOUL_ORDER]);
    assert.equal(s.lines.slice(n)[0], 'The order to buy 100 C takes at most 40.81 C now: rebuy keeps 30 USDC to buy SOUL.');
    await stop(vt, s);
  });

  test('R10: the dry run says what rebuy keeps, a sale on its way and an order it would lower, then the plan made with the brackets; it sends nothing; a kept listing counts from when it was listed', async () => {
    const vt = new VTime(START);
    const kit = kitOf(vt, '100');
    const cfg = owner({ SOUL: SOUL_ENTRY, C: { buy: { C: 100 }, since: SINCE } }, { take: [{ symbol: 'C', amount: '50', maxPrice: '0.98', everyS: 60 }] });
    // Trade #811 has ended; the USDC of trade #812 is on its way. Each kept 30 USDC for SOUL; the bot holds 100 USDC.
    kit.trades.push(soldOn(kit, 811, T0 + 20 * MIN, T0 + 21 * MIN), soldOn(kit, 812, START - 2 * MIN, null));
    const out = sink();
    const dry = { say: out.out, usdc: 'USDC', blocking: [], refused: () => ({ boardWrites: 0, chainSends: 0 }), now: vt.now };
    assert.equal(await dryRunRest(kit as unknown as BotKit, cfg, dry), 0);
    const first = out.lines.indexOf(SIZING_TWO);
    assert.ok(first >= 0, out.lines.join('\n'));
    assert.deepEqual(out.lines.slice(first), [
      SIZING_TWO,
      WARN_C,
      'Rebuy: 60 USDC kept from SOUL sales since 2026-12-07T00:00:00Z, to buy SOUL (2 sales counted, no buy charged).',
      'Rebuy: 0 USDC kept from C sales since 2026-12-07T00:00:00Z, to buy C (no sale counted, no buy charged).',
      // Review R3-4: until when a start would hold the bids (10 minutes after #812's secret), not "10 minutes at most".
      'Rebuy: the USDC of trade #812, a SOUL sale, is on its way to this bot; a start lists no bid until it has come in (until 2026-12-07T01:08:00Z at the latest), and leaves a listed bid as it is for 3 minutes at most, then sizes it on the figures of the moment.',
      'Rebuy: the order to buy 50 C would take at most 40.81 C now: rebuy keeps 60 USDC to buy SOUL.',
      'Would list: sell 50000 SOUL (1000 to 20000 per trade) at 0.0030 USDC.',
      'Would not list buy 1000 C (2 to 200 per trade) at 0.98 USDC yet: this bot\'s Base address holds 100 USDC, of which 0 USDC are free for this offer (rebuy keeps 60 USDC to buy SOUL), less than the smallest trade needs (1.96 USDC).',
      // The C order holds back the 40 USDC it may spend, not its 49: the SOUL bid lists all 60 kept for SOUL.
      'Would list: buy 21428.57 SOUL (1000 to 20000 per trade) at 0.0028 USDC (what its USDC covers; the config allows up to 200000 SOUL).',
      'Would buy up to 50 C every 60 s, at most 0.98 USDC per C.',
      'Dry run done: nothing was sent (board writes refused: 0, chain sends refused: 0).'
    ]);
    assert.deepEqual(kit.calls, [], 'nothing is listed, cancelled or bought');
    assert.equal(kit.reads.heartbeat, 0, 'not even a heartbeat');

    // 6.2 and 6.3: a capped SOUL bid listed after the sale holds the sale's USDC, and C keeps its 102.04; listed
    // before the sale, it holds 30 USDC of the shared USDC, and C would be listed again smaller.
    const CAPPED = { symbol: 'SOUL', total: '10714.57', min: '1000', max: '10714.57', price: '0.0028' };
    for (const after of [true, false]) {
      const k = kitOf(vt, '130');
      k.trades.push(soldOn(k, 811, T0 + 20 * MIN, T0 + 21 * MIN));
      vt.ms = after ? START : T0 + 10 * MIN;
      const soul = await k.postOffer({ side: 'buy', ...CAPPED });
      vt.ms = START;
      const c = await k.postOffer({ side: 'buy', symbol: 'C', total: '102.04', min: '2', max: '102.04', price: '0.98' });
      k.calls.length = 0;
      k.book = [soul, c].map((o) => ({ id: o.id, symbol: o.symbol, side: o.side, price: o.price, remaining: o.tazTotal })) as unknown as Offer[];
      const o2 = sink();
      assert.equal(await dryRunRest(k as unknown as BotKit, owner({ SOUL: SOUL_ENTRY }, { bids: [CAPPED, BUY_C] }), { ...dry, say: o2.out }), 0);
      assert.ok(o2.lines.includes('Would keep offer #1 listed: buy 10714.57 SOUL (1000 to 10714.57 per trade) at 0.0028 USDC.'), o2.lines.join('\n'));
      assert.ok(o2.lines.includes(after
        ? 'Would keep offer #2 listed: buy 102.04 C (2 to 102.04 per trade) at 0.98 USDC.'
        : 'Would cancel offer #2, which has 102.04 C left, and list it again at what its USDC covers: buy 71.42 C (2 to 71.42 per trade) at 0.98 USDC (what its USDC covers; the config allows up to 1000 C).'), o2.lines.join('\n'));
      assert.deepEqual(k.calls, []);
    }
  });

  test('R11: a start on a machine says the sizing words, with what rebuy keeps, then the warning; a host\'s session says neither', async () => {
    const vt = new VTime(START);
    const cfg = owner({ SOUL: SOUL_ENTRY, C: { buy: { C: 100 }, since: SINCE } });
    const kit = kitOf(vt, '100');
    const out = sink();
    const signals = new EventEmitter();
    const p = trade(kit as unknown as BotKit, cfg, { say: out.out, usdc: 'USDC', now: vt.now, sleep: vt.sleep, signals });
    await settle();
    assert.deepEqual(out.lines.slice(0, 2), [SIZING_TWO, WARN_C]);
    signals.emit('SIGTERM');
    assert.equal(await drive(vt, p), 0);
    assert.equal(out.lines.filter((l) => l === WARN_C).length, 1, 'said once');
    const s = hostedRun(kitOf(vt, '100'), cfg);
    await settle();
    assert.ok(s.lines.length > 0);
    assert.ok(!s.lines.some((l) => l.startsWith('Sizes its offers') || l.startsWith('rebuy.')), s.lines.join('\n'));
    await stop(vt, s);
  });

  test('A2: the accept guard holds a take on a bid while it would spend USDC kept to buy other tokens, with one note per take; a take inside the rest, or on a bid of the token kept for, passes; a Base read that fails or takes over 3 s holds', async () => {
    const vt = new VTime(START);
    const kit = kitOf(vt, '130');
    // Trade #811 ended before the run: 30 USDC are kept for SOUL. The look lists C from the other 100, SOUL from the 30.
    kit.trades.push(soldOn(kit, 811, T0 + 20 * MIN, T0 + 21 * MIN));
    const s = hostedRun(kit, owner({ SOUL: SOUL_ENTRY }));
    await settle();
    assert.deepEqual(s.lines, [LISTED_SELL, listedC(2, '102.04'), listedSoul(3, '10714.57'), 'Sized the offers from the balances: 3 listed. Kept for rebuy: 30 USDC from SOUL sales, to buy SOUL. The next look is in 3600 s.']);
    const policy = kit.policy!;
    assert.ok(policy.accept);
    // Then 20 USDC leave the bot's Base address (a withdrawal): 110 USDC, of which rebuy keeps 30.
    kit.usdc = usdcToRaw('110');
    let next = 900;
    /** Asks the policy about a take of `usdc` USDC on offer `offerId`, whose record the kit keeps first (requested), as the kit does. */
    const ask = async (offerId: number, usdc: string, id = next++): Promise<boolean> => {
      const offer = kit.offers.find((o) => o.id === offerId)!;
      if (!kit.trades.some((r) => r.id === id)) {
        kit.trades.push({
          id, network: 'mainnet', offerId, role: offer.side === 'buy' ? 'B' : 'S', maker: true, symbol: offer.symbol,
          taz: ((usdcToRaw(usdc) * 10n ** BigInt(tokenOf(offer.symbol)!.decimals)) / BigInt(offer.price)).toString(), usdc: usdcToRaw(usdc).toString(), price: offer.price,
          myPha: kit.address.pha, myBase: kit.address.base.toLowerCase(), txs: {}, status: 'requested', createdAt: vt.now(), updatedAt: vt.now()
        });
      }
      const t = { id, offerId, symbol: offer.symbol, usdc: usdcToRaw(usdc).toString(), status: 'requested' } as unknown as Trade;
      return policy.accept!(t, { offer, checks: { ok: true } });
    };
    /** The take ended without an accept (the board cancelled it). */
    const ended = (id: number) => Object.assign(kit.trades.find((r) => r.id === id)!, { status: 'cancelled', endedAt: vt.now(), updatedAt: vt.now() });
    const held = (id: number, offer = 2) => `Take #${id} on offer #${offer} waits: rebuy keeps 30 USDC of this bot's USDC to buy SOUL.`;
    const unread = (id: number, why: string) => `Take #${id} on offer #2 waits: this bot's USDC balance could not be read (${why}), and rebuy keeps 30 USDC to buy SOUL.`;
    const times = (line: string) => s.lines.filter((l) => l === line).length;

    // A take of 90 USDC on the C bid would spend 10 of the 30 kept for SOUL: held, and said once however often asked.
    let r = kit.reads.readFunds;
    assert.equal(await ask(2, '90', 901), false);
    assert.equal(await ask(2, '90', 901), false);
    assert.equal(times(held(901)), 1);
    assert.equal(kit.reads.readFunds, r + 2, 'the guard reads the USDC each time');
    ended(901);
    // The rest is 80 USDC: a take of 80 passes, one of 80.000001 is held.
    assert.equal(await ask(2, '80', 902), true);
    assert.equal(await ask(2, '80.000001', 903), false);
    assert.equal(times(held(903)), 1);
    ended(902);
    ended(903);
    // Another buy of the bot's own still takes 10 USDC (its lock not sent yet): the rest is 70.
    kit.trades.push({
      id: 950, network: 'mainnet', offerId: 77, role: 'B', maker: false, symbol: 'C', taz: '10204081', usdc: '10000000', price: '980000',
      myPha: kit.address.pha, myBase: kit.address.base.toLowerCase(), txs: {}, status: 'accepted', createdAt: vt.now(), updatedAt: vt.now()
    });
    assert.equal(await ask(2, '70', 904), true);
    assert.equal(await ask(2, '70.000001', 905), false);
    for (const id of [904, 905, 950]) ended(id);
    // A take on the SOUL bid may spend the USDC kept for SOUL, and a take on the sell offer is no buy: no Base read for either.
    r = kit.reads.readFunds;
    assert.equal(await ask(3, '30.000796', 906), true);
    assert.equal(await ask(1, '30', 907), true);
    assert.equal(kit.reads.readFunds, r);
    for (const id of [906, 907]) ended(id);
    // While no bracket keeps anything, a take on the C bid is not read for either.
    const sale = kit.trades.find((x) => x.id === 811)!;
    kit.trades = kit.trades.filter((x) => x !== sale);
    assert.equal(await ask(2, '99.9992', 908), true);
    assert.equal(kit.reads.readFunds, r);
    kit.trades.push(sale);
    ended(908);
    // A Base read that fails holds the take; so does one that gives no answer within 3 s.
    kit.failing.add('readFunds');
    assert.equal(await ask(2, '1', 909), false);
    assert.equal(times(unread(909, 'the fake node is away')), 1);
    kit.failing.delete('readFunds');
    kit.readFundsMs = 5_000;
    let answer: boolean | null = null;
    const slow = ask(2, '1', 910).then((v) => { answer = v; });
    // The guard reads the trades first: its wait starts once that is done, at this same virtual time.
    await settle();
    await vt.advance(2_999);
    assert.equal(answer, null, 'the guard waits for the read');
    await vt.advance(1);
    assert.equal(answer, false, 'and holds the take once 3 s have passed');
    assert.equal(times(unread(910, 'no answer within 3 s')), 1);
    // The read answers later, to nobody.
    await vt.advance(2_000);
    await slow;
    kit.readFundsMs = 0;
    for (const id of [909, 910]) ended(id);
    // A held take that passes later loses its note: held again, it is said again.
    assert.equal(await ask(2, '90', 911), false);
    kit.usdc = usdcToRaw('120');
    assert.equal(await ask(2, '90', 911), true);
    kit.usdc = usdcToRaw('110');
    assert.equal(await ask(2, '90', 911), false);
    assert.equal(times(held(911)), 2);
    ended(911);
    // The note of a held take stays while the take waits for its answer, and goes at the first sync after it ended.
    assert.equal(await ask(2, '90', 912), false);
    assert.equal(kit.count('cancelOffer'), 0, 'the listings stay as they are');
    // (K5: the board shows that take waiting on offer #2, so the look the held takes ask for at 60 s waits for it.)
    kit.taking.add(2);
    await vt.to(at(60));
    assert.equal(await ask(2, '90', 912), false);
    assert.equal(times(held(912)), 1);
    ended(912);
    kit.taking.delete(2);
    await vt.to(at(120));
    assert.equal(await ask(2, '90', 912), false);
    assert.equal(times(held(912)), 2);
    ended(912);
    // K5: the guard cancels nothing itself; the C bid, whose listing holds more than the 80 USDC that are not kept, is
    // looked at for the takes it held, and once no take waits on it, it is listed again at those 80 (81.63 C).
    assert.deepEqual(cancels(kit), [[2, at(120)]]);
    assert.ok(s.lines.includes(listedC(4, '81.63')), s.lines.join('\n'));
    await stop(vt, s);
  });

  test('A2: the guards compose in botPolicy (the price guard first, then rebuy\'s; both must pass); without a guard the accept rule is the kit\'s own, as it was', async () => {
    const calls: string[] = [];
    const guard = (name: string, v: boolean) => async () => { calls.push(name); return v; };
    const ctx = (ok: boolean) => ({ offer: {} as LocalOffer, checks: ok ? { ok: true as const } : { ok: false as const, problem: { check: 17, code: 'ACCEPT_REFUSED', text: 'no', retry: true } } });
    const cfg = { acceptAfterS: null, claimWatchS: null };
    const decide = async (stopping: boolean, ok: boolean, tracked?: boolean, rebuy?: boolean) => {
      calls.length = 0;
      const p = botPolicy(cfg, () => stopping, tracked === undefined ? undefined : guard('tracked', tracked), rebuy === undefined ? undefined : guard('rebuy', rebuy));
      return { yes: await p.accept!({} as Trade, ctx(ok)), asked: [...calls] };
    };
    assert.deepEqual(await decide(false, true, true, true), { yes: true, asked: ['tracked', 'rebuy'] });
    assert.deepEqual(await decide(false, true, false, true), { yes: false, asked: ['tracked'] }, 'a hold by the price guard asks rebuy nothing');
    assert.deepEqual(await decide(false, true, true, false), { yes: false, asked: ['tracked', 'rebuy'] });
    assert.deepEqual(await decide(false, true, undefined, false), { yes: false, asked: ['rebuy'] });
    assert.deepEqual(await decide(false, true, undefined, true), { yes: true, asked: ['rebuy'] });
    assert.deepEqual(await decide(true, true, true, true), { yes: false, asked: [] }, 'no while the bot stops');
    assert.deepEqual(await decide(false, false, true, true), { yes: false, asked: [] }, 'no when the checks fail');
    // The bot starts to stop while a guard reads: still no.
    let stopping = false;
    const late = botPolicy(cfg, () => stopping, undefined, async () => { stopping = true; return true; });
    assert.equal(await late.accept!({} as Trade, ctx(true)), false);
    // Without a guard: the kit's own rule, answered at once (no promise).
    const plain = botPolicy(cfg, () => false);
    assert.equal(plain.accept!({} as Trade, ctx(true)), true);
    assert.equal(plain.accept!({} as Trade, ctx(false)), false);
    // The runner with a sizing config without rebuy gives run() that same rule.
    for (const rebuy of [undefined, {}]) {
      const vt = new VTime(START);
      const kit = kitOf(vt, '100');
      const s = hostedRun(kit, owner(rebuy));
      await settle();
      const offer = kit.offers.find((o) => o.side === 'buy')!;
      assert.equal(kit.policy!.accept!({ id: 1, offerId: offer.id, symbol: offer.symbol, usdc: '1000000' } as unknown as Trade, { offer, checks: { ok: true } }), true);
      assert.equal(kit.reads.readFunds, 1, 'only the look read the USDC');
      await stop(vt, s);
    }
  });

  /** The record the kit keeps of a take of `usdc` USDC on the bot's offer `offerId` (requested) before it asks the policy about it. */
  const takeOn = (kit: RebuyKit, id: number, offerId: number, usdc: string, o: Partial<LocalTrade> = {}): LocalTrade => {
    const offer = kit.offers.find((x) => x.id === offerId)!;
    const r: LocalTrade = {
      id, network: 'mainnet', offerId, role: offer.side === 'buy' ? 'B' : 'S', maker: true, symbol: offer.symbol,
      taz: ((usdcToRaw(usdc) * 10n ** BigInt(tokenOf(offer.symbol)!.decimals)) / BigInt(offer.price)).toString(), usdc: usdcToRaw(usdc).toString(), price: offer.price,
      myPha: kit.address.pha, myBase: kit.address.base.toLowerCase(), txs: {}, status: 'requested', createdAt: kit.vt.now(), updatedAt: kit.vt.now(), ...o
    };
    kit.trades.push(r);
    return r;
  };
  /** Asks the policy run() was given about the take of record `id`, as the board shows it (its price: the record's, or `price`). */
  const askAbout = (kit: RebuyKit, id: number, price?: string): Promise<boolean> | boolean => {
    const r = kit.trades.find((x) => x.id === id)!;
    const offer = kit.offers.find((o) => o.id === r.offerId)!;
    const t = { id, offerId: r.offerId, symbol: r.symbol, taz: r.taz, usdc: r.usdc, price: price ?? r.price, status: 'requested' } as unknown as Trade;
    return kit.policy!.accept!(t, { offer, checks: { ok: true } });
  };
  /** The kit keeps a new status of the take of record `id`: accepted, or ended without an accept (the board cancelled it). */
  const acceptedAt = (kit: RebuyKit, id: number) => Object.assign(kit.trades.find((r) => r.id === id)!, { status: 'accepted', updatedAt: kit.vt.now() });
  const endedAt = (kit: RebuyKit, id: number) => Object.assign(kit.trades.find((r) => r.id === id)!, { status: 'cancelled', endedAt: kit.vt.now(), updatedAt: kit.vt.now() });
  /** rebuy's note of a held take on offer #2, the C bid. */
  const heldNote = (id: number, offer = 2) => `Take #${id} on offer #${offer} waits: rebuy keeps 30 USDC of this bot's USDC to buy SOUL.`;
  /** The owner's bot with 30 USDC kept for SOUL (trade #811 ended before the run), after a withdrawal: 110 USDC, so the takes on the C bid share 80. */
  const withdrawn = async (vt: VTime, cfg: HostedBotConfig = owner({ SOUL: SOUL_ENTRY })) => {
    const kit = kitOf(vt, '130');
    kit.trades.push(soldOn(kit, 811, T0 + 20 * MIN, T0 + 21 * MIN));
    const s = hostedRun(kit, cfg);
    await settle();
    kit.usdc = usdcToRaw('110');
    return { kit, s };
  };

  test('K1: takes on the bids that wait at once are asked about one by one, each counting another only once it is accepted, as the kit\'s own check does: of two that each fit but not both, the first is accepted and the second held; two that both fit are both accepted; a take of the bot\'s own counts at once', async () => {
    const vt = new VTime(START);
    const { kit, s } = await withdrawn(vt);
    assert.deepEqual(s.lines.slice(0, 3), [LISTED_SELL, listedC(2, '102.04'), listedSoul(3, '10714.57')]);
    const times = (line: string) => s.lines.filter((l) => l === line).length;
    // Two takes of 50 USDC on the C bid come in together: the kit keeps both records, then asks about each in turn.
    takeOn(kit, 901, 2, '50');
    takeOn(kit, 902, 2, '50');
    assert.equal(await askAbout(kit, 901), true, 'the other take waits for its answer: it is not counted');
    acceptedAt(kit, 901);
    assert.equal(await askAbout(kit, 902), false, 'the first is accepted now: 50 more would spend 20 of the 30 kept');
    assert.equal(times(heldNote(902)), 1);
    assert.equal(times(heldNote(901)), 0);
    endedAt(kit, 901);
    endedAt(kit, 902);
    // Two takes of 40 USDC fit together: both are accepted, the second counting the first.
    takeOn(kit, 903, 2, '40');
    takeOn(kit, 904, 2, '40');
    assert.equal(await askAbout(kit, 903), true);
    acceptedAt(kit, 903);
    assert.equal(await askAbout(kit, 904), true);
    acceptedAt(kit, 904);
    endedAt(kit, 903);
    endedAt(kit, 904);
    // The same in the other order: whichever the kit asks about first is accepted.
    takeOn(kit, 905, 2, '50');
    takeOn(kit, 906, 2, '50');
    assert.equal(await askAbout(kit, 906), true);
    acceptedAt(kit, 906);
    assert.equal(await askAbout(kit, 905), false);
    endedAt(kit, 905);
    endedAt(kit, 906);
    // A take of the bot's own (a recurring order) waiting for its answer counts at once, as the kit counts it: 10 USDC.
    // A record of a take on its bids with no status seen yet does not, as the kit does not count it.
    takeOn(kit, 950, 2, '10', { offerId: 77, maker: false });
    takeOn(kit, 951, 2, '50', { status: undefined });
    takeOn(kit, 907, 2, '70.000001');
    takeOn(kit, 908, 2, '70');
    assert.equal(await askAbout(kit, 907), false);
    assert.equal(await askAbout(kit, 908), true);
    assert.equal(kit.count('cancelOffer'), 0);
    await stop(vt, s);
  });

  test('K3: with an entry that tracks SOUL\'s price beside rebuy, trade() gives run() both guards: the price guard first, then rebuy\'s, each with its own note; either one holds the take', async () => {
    const vt = new VTime(START);
    const TRACKED = { symbol: 'SOUL', total: '200000', min: '1000', max: '20000', track: { source: 'kucoin', marginPct: 3, limitPrice: '0.0025' } };
    const { kit, s } = await withdrawn(vt, owner({ SOUL: SOUL_ENTRY }, { bids: [BUY_C, BUY_SOUL, TRACKED] }));
    const times = (line: string) => s.lines.filter((l) => l === line).length;
    // The bids are listed as without the tracked one, which has no price (no source is read on the fake kit).
    assert.deepEqual(posts(kit).map((o) => [o.symbol, o.total]), [['SOUL', '50000'], ['C', '102.04'], ['SOUL', '10714.57']]);
    // A take on the C bid at its price, inside the 80 USDC that are not kept: both guards pass.
    let r = kit.reads.readFunds;
    takeOn(kit, 901, 2, '80');
    assert.equal(await askAbout(kit, 901), true);
    assert.equal(kit.reads.readFunds, r + 1, 'rebuy\'s guard read the USDC');
    endedAt(kit, 901);
    // At another price than the C entry's: the price guard holds it with its own note, and rebuy's guard is not asked.
    r = kit.reads.readFunds;
    takeOn(kit, 902, 2, '10');
    assert.equal(await askAbout(kit, 902, '970000'), false);
    assert.equal(times('Take #902 on offer #2 waits: its price 0.97 USDC is not the entry\'s price 0.98 USDC.'), 1);
    assert.equal(kit.reads.readFunds, r, 'no Base read');
    assert.equal(times(heldNote(902)), 0);
    endedAt(kit, 902);
    // At the C entry's price, spending USDC kept for SOUL: the price guard passes it, and rebuy's guard holds it.
    takeOn(kit, 903, 2, '90');
    assert.equal(await askAbout(kit, 903), false);
    assert.equal(times(heldNote(903)), 1);
    assert.ok(!s.lines.some((l) => l.startsWith('Take #903') && l !== heldNote(903)), s.lines.join('\n'));
    endedAt(kit, 903);
    await stop(vt, s);
  });

  test('K5: a take the guard holds for the USDC kept has its bid looked at at the next sync, at most once every 5 minutes for each bid; while the take waits the listing waits too (three minutes at most), then it is listed again at what its USDC covers; a hold for an unread balance asks for no look', async () => {
    const vt = new VTime(START);
    const { kit, s } = await withdrawn(vt);
    // A take of 90 USDC on the C bid at 30 s: held. The board shows it waiting on offer #2.
    await vt.to(at(30));
    takeOn(kit, 901, 2, '90');
    assert.equal(await askAbout(kit, 901), false);
    kit.taking.add(2);
    let n = s.lines.length;
    const reads = { ...kit.reads };
    // The sync at 60 s looks at the C bid, and only at it: the take waits, so the listing waits.
    await vt.to(at(60));
    assert.deepEqual(s.lines.slice(n), ['Offer #2 is not sized now: a take on it waits for its answer (a cancel would cancel that take), or a lock of the bot\'s own is on its way. The bot looks again at the next sync.']);
    assert.equal(kit.reads.readFunds, reads.readFunds + 1);
    assert.equal(kit.count('cancelOffer'), 0);
    // It waits at 120 s too. The board cancels the take, unanswered, at 150 s; the look at 180 s lists the C bid again at
    // what its USDC covers: the 80 that are not kept (81.63 C).
    await vt.to(at(120));
    assert.equal(kit.count('cancelOffer'), 0);
    await vt.to(at(150));
    endedAt(kit, 901);
    kit.taking.delete(2);
    n = s.lines.length;
    await vt.to(at(180));
    assert.deepEqual(s.lines.slice(n), [relisted(2, '102.04 C'), listedC(4, '81.63')]);
    assert.deepEqual(cancels(kit), [[2, at(180)]]);
    // Another 10 USDC leave the bot: 70 are not kept. A take of 75 USDC on the new listing is held at 200 s. The bid was
    // looked at for a held take at 60 s, so the next look for one comes at 360 s, not before. The board cancels that
    // take at 320 s, and the look lists the C bid again at the 70 (71.42 C).
    await vt.to(at(200));
    kit.usdc = usdcToRaw('100');
    takeOn(kit, 902, 4, '75');
    assert.equal(await askAbout(kit, 902), false);
    kit.taking.add(4);
    const before = { ...kit.reads };
    n = s.lines.length;
    await vt.to(at(320));
    assert.deepEqual(kit.reads, before, 'nothing is read before 360 s');
    assert.deepEqual(s.lines.slice(n), []);
    endedAt(kit, 902);
    kit.taking.delete(4);
    await vt.to(at(360));
    assert.deepEqual(s.lines.slice(n), [relisted(4, '81.63 C'), listedC(5, '71.42')]);
    assert.deepEqual(cancels(kit), [[2, at(180)], [4, at(360)]]);
    // A take held because the balance could not be read asks for no look.
    await vt.to(at(700));
    kit.failing.add('readFunds');
    takeOn(kit, 903, 5, '1');
    assert.equal(await askAbout(kit, 903), false);
    kit.failing.delete('readFunds');
    const after = { ...kit.reads };
    await vt.to(at(1300));
    assert.deepEqual(kit.reads, after);
    await stop(vt, s);
  });

  test('K5: the look a held take asks for waits for that take for three minutes at most (WAIT_MS), then sizes the bid on the figures of the moment', async () => {
    const vt = new VTime(START);
    const { kit, s } = await withdrawn(vt);
    await vt.to(at(30));
    takeOn(kit, 901, 2, '90');
    assert.equal(await askAbout(kit, 901), false);
    kit.taking.add(2);
    const n = s.lines.length;
    // The take is never answered here, and the board shows it waiting: the C bid waits at 60, 120 and 180 s.
    await vt.to(at(180));
    assert.equal(kit.count('cancelOffer'), 0);
    // At 240 s it is decided on the figures of the moment, the waiting take's 90 USDC still owed: nothing is free for
    // C, and its listing is cancelled (with the take).
    await vt.to(at(240));
    assert.deepEqual(s.lines.slice(n), [
      'Offer #2 is not sized now: a take on it waits for its answer (a cancel would cancel that take), or a lock of the bot\'s own is on its way. The bot looks again at the next sync.',
      'Offer #2 cancelled: this bot\'s Base address holds 110 USDC, of which 0 USDC are free for this offer (rebuy keeps 20 USDC to buy SOUL), less than the smallest trade needs (1.96 USDC).'
    ]);
    assert.deepEqual(cancels(kit), [[2, at(240)]]);
    await stop(vt, s);
  });

  test('K4 and K7: the dry run reads rebuy at its own time: when the USDC cannot be read, a recurring buy order of another token would take nothing, and says why; a sale whose USDC has been on its way for more than 10 minutes is not said, as a start would not wait for it', async () => {
    const vt = new VTime(START);
    const kit = kitOf(vt, '100');
    const cfg = owner({ SOUL: SOUL_ENTRY, C: { buy: { C: 100 }, since: SINCE } }, { take: [{ symbol: 'C', amount: '50', maxPrice: '0.98', everyS: 60 }] });
    kit.trades.push(soldOn(kit, 811, T0 + 20 * MIN, T0 + 21 * MIN), soldOn(kit, 812, START - 2 * MIN, null));
    const dryAt = async (now: number) => {
      const out = sink();
      assert.equal(await dryRunRest(kit as unknown as BotKit, cfg, { say: out.out, usdc: 'USDC', blocking: [], refused: () => ({ boardWrites: 0, chainSends: 0 }), now: () => now }), 0);
      return out.lines;
    };
    const ON_ITS_WAY = 'Rebuy: the USDC of trade #812, a SOUL sale, is on its way to this bot; a start lists no bid until it has come in (until 2026-12-07T01:08:00Z at the latest), and leaves a listed bid as it is for 3 minutes at most, then sizes it on the figures of the moment.';
    kit.failing.add('readFunds');
    const unread = await dryAt(START);
    assert.ok(unread.includes('Rebuy: the order to buy 50 C would take nothing now: this bot\'s USDC balance could not be read (the fake node is away), and rebuy keeps 60 USDC to buy SOUL.'), unread.join('\n'));
    assert.ok(unread.includes(ON_ITS_WAY), unread.join('\n'));
    kit.failing.delete('readFunds');
    // Its secret left at START − 2 min: a start holds the bids until START + 8 min, and not from then on (review R3-4:
    // as syncSized holds them, so no longer said at START + 8 min itself).
    assert.ok((await dryAt(START + 8 * MIN - 1)).includes(ON_ITS_WAY));
    const later = await dryAt(START + 8 * MIN);
    assert.ok(!later.some((l) => l.includes('on its way')), later.join('\n'));
    assert.ok(later.includes('Rebuy: 60 USDC kept from SOUL sales since 2026-12-07T00:00:00Z, to buy SOUL (2 sales counted, no buy charged).'), 'its USDC is still kept');
    assert.deepEqual(kit.calls, []);
  });

  test('review R3-4: the dry run says a sale on its way only while a start made then would hold the bids: until 10 minutes after the first of sales that follow each other; once, naming the sale a start names, with that time', async () => {
    const W = START;
    const cfg = owner({ SOUL: SOUL_ENTRY });
    type Sale = [id: number, sent: number, ended: number | null];
    const cases: Array<{ name: string; usdc: string; sales: Sale[]; holds: { until: number; names: number; said: string } | null }> = [
      // A: #811's secret left at W − 12 min and its trade ended at W − 5.5 min; #812's left at W − 6 min, before #811
      // ended, and its trade has not ended. One wait, from #811's secret: it was over at W − 2 min.
      { name: 'A', usdc: '130', sales: [[811, W - 12 * MIN, W - 5.5 * MIN], [812, W - 6 * MIN, null]], holds: null },
      // B: #811's secret at W − 8 min and #812's at W − 1 min, neither ended: a start holds the bids until W + 2 min.
      {
        name: 'B', usdc: '100', sales: [[811, W - 8 * MIN, null], [812, W - 1 * MIN, null]],
        holds: { until: W + 2 * MIN, names: 811, said: 'Rebuy: the USDC of trade #811, a SOUL sale, is on its way to this bot; a start lists no bid until it has come in (until 2026-12-07T01:02:00Z at the latest), and leaves a listed bid as it is for 3 minutes at most, then sizes it on the figures of the moment.' }
      },
      // C: #811's secret at W − 11 min and #812's at W − 3 min, neither ended: the wait from #811's secret was over at W − 1 min.
      { name: 'C', usdc: '100', sales: [[811, W - 11 * MIN, null], [812, W - 3 * MIN, null]], holds: null }
    ];
    for (const c of cases) {
      const make = (vt: VTime): RebuyKit => {
        const kit = kitOf(vt, c.usdc);
        for (const [id, sent, ended] of c.sales) kit.trades.push(soldOn(kit, id, sent, ended));
        return kit;
      };
      // The dry run at W.
      const dryKit = make(new VTime(W));
      const out = sink();
      assert.equal(await dryRunRest(dryKit as unknown as BotKit, cfg, { say: out.out, usdc: 'USDC', blocking: [], refused: () => ({ boardWrites: 0, chainSends: 0 }), now: () => W }), 0);
      assert.deepEqual(out.lines.filter((l) => l.includes('on its way')), c.holds ? [c.holds.said] : [], `${c.name}: ${out.lines.join('\n')}`);
      assert.deepEqual(dryKit.calls, []);
      const wouldList = out.lines.filter((l) => l.startsWith('Would list: buy'));
      assert.equal(wouldList.length, 2, `${c.name}: ${out.lines.join('\n')}`);
      // A start at W, on a host: it holds the bids as the dry run said, and then lists what the dry run said it would.
      const vt = new VTime(W);
      const kit = make(vt);
      const s = hostedRun(kit, cfg);
      await settle();
      const bidsAt = () => kit.calls.filter((x) => x.fn === 'postOffer' && (x.arg as OfferInput).side === 'buy').map((x) => x.at);
      if (c.holds) {
        assert.deepEqual(bidsAt(), [], `${c.name}: held at the start`);
        assert.deepEqual(s.lines.filter((l) => l.startsWith('Bids without a listing')), [bidsWait(c.holds.names)], c.name);
        await vt.to(c.holds.until - 1);
        assert.deepEqual(bidsAt(), [], `${c.name}: held until ${c.holds.until}`);
        await vt.to(c.holds.until + 60_000);
        assert.deepEqual(bidsAt(), [c.holds.until, c.holds.until], `${c.name}: listed at the sync at that time`);
      } else {
        assert.deepEqual(bidsAt(), [W, W], `${c.name}: both bids listed at once`);
        assert.ok(!s.lines.some((l) => l.startsWith('Bids without a listing')), `${c.name}: ${s.lines.join('\n')}`);
      }
      // With no sale ended meanwhile, the start lists the totals the dry run said.
      const totals = posts(kit).filter((o) => o.side === 'buy').map((o) => `${o.symbol} ${o.total}`);
      assert.deepEqual(totals, wouldList.map((l) => { const m = /^Would list: buy (\S+) (\S+) /.exec(l)!; return `${m[2]} ${m[1]}`; }), c.name);
      await stop(vt, s);
    }
  });

  for (const edit of ['amounts', 'price'] as const) {
    const how = edit === 'amounts'
      ? 'edits the amounts of a bid whose sales\' USDC is kept, the first look plans with the old listing closed, as the next look reads it: the new listing takes its place'
      : 'moves the price of a bid whose sales\' USDC is kept, the first look reprices it in place and plans with it at its new price: it is listed again at what its USDC covers';
    test(`review R3-6: after the owner ${how}, and the next look, with nothing changed, keeps both bids; a dry run made before the start says the same`, async () => {
      const vt = new VTime(T0 + 4 * MIN);
      const kit = kitOf(vt, '190');
      // Before the edit: C bid #1, 125 C at 0.80 (100 USDC), and SOUL bid #2, 10,000 SOUL at 0.0030 (30 USDC), both
      // listed before two SOUL sales (on an offer of earlier days) that keep 60 USDC for SOUL. 190 USDC now.
      await kit.postOffer({ side: 'buy', symbol: 'C', total: '125', min: '2', max: '125', price: '0.80' });
      vt.ms = T0 + 5 * MIN;
      await kit.postOffer({ side: 'buy', symbol: 'SOUL', total: '10000', min: '1000', max: '10000', price: '0.0030' });
      kit.trades.push(...[800, 801].map((id, n) => ({ ...soldOn(kit, id, T0 + (10 + 10 * n) * MIN, T0 + (11 + 10 * n) * MIN), offerId: 40 })));
      kit.calls.length = 0;
      vt.ms = START;
      // The owner moved the SOUL bid's price from 0.0030 to 0.0031, and (the first case) its min from 1,000 to 1,500.
      const min = edit === 'amounts' ? '1500' : '1000';
      const cfg = owner({ SOUL: SOUL_ENTRY }, { offers: [], bids: [{ symbol: 'SOUL', total: '20000', min, max: '20000', price: '0.0031' }, { symbol: 'C', total: '1000', min: '2', max: '200', price: '0.80' }] });
      // A dry run made then, with the board listing both offers in full, says what the start below does: the offer it
      // would cancel is closed in the records its plan reads, as the start's records have it after its cancel (with #2
      // read as open, it said 160 C); the one it would reprice is there at its new price.
      kit.book = kit.offers.map((o) => ({ id: o.id, symbol: o.symbol, side: o.side, price: o.price, remaining: o.tazTotal })) as unknown as Offer[];
      const dry = sink();
      assert.equal(await dryRunRest(kit as unknown as BotKit, cfg, { say: dry.out, usdc: 'USDC', blocking: [], refused: () => ({ boardWrites: 0, chainSends: 0 }), now: () => START }), 0);
      kit.book = [];
      assert.deepEqual(dry.lines.filter((l) => l.startsWith('Would')), [
        ...(edit === 'amounts'
          ? ['Would cancel offer #2: the config no longer lists it.', 'Would list: buy 20000 SOUL (1500 to 20000 per trade) at 0.0031 USDC.']
          : ['Would reprice offer #2 from 0.003 to 0.0031 USDC.', 'Would cancel offer #2, which has 10,000 SOUL left, and list it again at what its USDC covers: buy 20000 SOUL (1000 to 20000 per trade) at 0.0031 USDC.']),
        'Would cancel offer #1, which has 125 C left, and list it again at what its USDC covers: buy 123.75 C (2 to 123.75 per trade) at 0.80 USDC (what its USDC covers; the config allows up to 1000 C).'
      ], dry.lines.join('\n'));
      assert.equal(kit.calls.length, 0, 'the dry run sends nothing');
      const s = hostedRun(kit, cfg);
      await settle();
      // The start cancels #2, which the config no longer lists (or reprices it, then cancels it as it covers more now),
      // then lists the SOUL bid in its place: 20,000 SOUL (62 USDC: #2's 10,000 SOUL at the new price, 31 of the shared
      // USDC, then 31 of the 60 kept), and C again at what the rest of the shared USDC covers (99 USDC; with the old
      // listing read as open: 160 C, cut at the next look).
      assert.deepEqual(kit.calls.filter((c) => c.fn === 'repriceOffer').map((c) => c.arg), edit === 'price' ? [{ id: 2, price: '0.0031' }] : []);
      assert.deepEqual(cancels(kit), [[2, START], [1, START]], s.lines.join('\n'));
      assert.deepEqual(posts(kit).map((o) => `${o.symbol} ${o.total}`), ['SOUL 20000', 'C 123.75'], s.lines.join('\n'));
      // The next look, with nothing changed, changes nothing.
      const n = kit.calls.length;
      await vt.to(START + 3600_000 + 60_000);
      assert.deepEqual(s.saved, [START, START + 3600_000], 'the timed look was made');
      assert.deepEqual(kit.calls.slice(n).filter((c) => ['postOffer', 'cancelOffer', 'repriceOffer'].includes(c.fn)), [], s.lines.join('\n'));
      await stop(vt, s);
    });
  }

  test('K8: an entry whose since is still to come is said at a start on a machine and by the dry run, with its time, after the sizing words; once that time has passed, nothing is said of it', async () => {
    const SOON = '2026-12-07T02:00:00Z';
    const cfg = owner({ SOUL: { buy: { SOUL: 100 }, since: SOON } });
    const SOON_WARN = `rebuy.SOUL: its since (${SOON}) is still to come: no SOUL sale counts before it.`;
    const SIZING_SOUL = 'Sizes its offers from the balances, looking every 3600 s: each offer lists what the bot holds (a buy offer: what its USDC covers), at most its total; it holds back 2 SOUL; it keeps the USDC of its SOUL sales to buy SOUL (rebuy).';
    for (const [now, said] of [[START, true], [Date.parse(SOON), false]] as const) {
      const vt = new VTime(now);
      const out = sink();
      const signals = new EventEmitter();
      const p = trade(kitOf(vt, '100') as unknown as BotKit, cfg, { say: out.out, usdc: 'USDC', now: vt.now, sleep: vt.sleep, signals });
      await settle();
      assert.deepEqual(out.lines.slice(0, said ? 2 : 1), said ? [SIZING_SOUL, SOON_WARN] : [SIZING_SOUL]);
      if (!said) assert.ok(!out.lines.some((l) => l.startsWith('rebuy.')), out.lines.join('\n'));
      signals.emit('SIGTERM');
      assert.equal(await drive(vt, p), 0);
      const dry = sink();
      assert.equal(await dryRunRest(kitOf(vt, '100') as unknown as BotKit, cfg, { say: dry.out, usdc: 'USDC', blocking: [], refused: () => ({ boardWrites: 0, chainSends: 0 }), now: vt.now }), 0);
      const from = dry.lines.indexOf(SIZING_SOUL);
      assert.ok(from >= 0, dry.lines.join('\n'));
      assert.equal(dry.lines[from + 1] === SOON_WARN, said, dry.lines.join('\n'));
      assert.equal(dry.lines.includes(SOON_WARN), said);
    }
    // A host's session says neither: its check-config and dry run do.
    const vt = new VTime(START);
    const s = hostedRun(kitOf(vt, '100'), cfg);
    await settle();
    assert.ok(!s.lines.includes(SOON_WARN), s.lines.join('\n'));
    await stop(vt, s);
  });

  // ── Review round 1: the guard and the recurring buy orders, and sales that follow each other ──

  /** Trade #id: C sold on an offer of the bot's, with no fee shown: it brings `usdc` USDC. Its secret left at 00:10, and it ended at 00:11. */
  const cSoldOn = (kit: RebuyKit, id: number, usdc: string): LocalTrade => ({
    ...soldOn(kit, id, T0 + 10 * MIN, T0 + 11 * MIN), offerId: 9, symbol: 'C', taz: String(tokenToRaw('C', usdc)), usdc: String(usdcToRaw(usdc)), feeShown: 0
  });
  /** The amounts the recurring buy orders asked kit.buyUpTo for, in order. */
  const bought = (kit: RebuyKit) => kit.calls.filter((c) => c.fn === 'buyUpTo').map((c) => (c.arg as { symbol: string; amount: string }).amount);

  test('review R1-1: a take on a bid that waits for its answer is in neither what is kept nor what is owed, for the guard as for a recurring buy order: a take on another bid, or an order of another token, still spends none of the USDC kept for it', async () => {
    let vt = new VTime(START);
    const { kit, s } = await withdrawn(vt);
    // 110 USDC, 30 kept for SOUL. A take of 30 USDC on the SOUL bid (#3) waits for its answer: a take of 100 on the C
    // bid would spend 20 of the 30 kept, and is held.
    takeOn(kit, 902, 3, '30');
    takeOn(kit, 901, 2, '100');
    assert.equal(await askAbout(kit, 901), false);
    assert.equal(s.lines.filter((l) => l === heldNote(901)).length, 1);
    // Three takes of 10 on the SOUL bid waiting at once change nothing: a take of 110 on the C bid is held too.
    for (const id of [903, 904, 905]) takeOn(kit, id, 3, '10');
    takeOn(kit, 906, 2, '110');
    assert.equal(await askAbout(kit, 906), false);
    for (const id of [901, 903, 904, 905, 906]) endedAt(kit, id);
    // The SOUL take is accepted: it spends what is kept for SOUL, and is owed. Nothing is kept for another token now: a
    // take of 80 on the C bid is the kit's own check's, with no read.
    assert.equal(await askAbout(kit, 902), true);
    acceptedAt(kit, 902);
    const r = kit.reads.readFunds;
    takeOn(kit, 907, 2, '80');
    assert.equal(await askAbout(kit, 907), true);
    assert.equal(kit.reads.readFunds, r);
    await stop(vt, s);

    // A take the guard holds is not charged either. SOUL sales kept 30 USDC to buy SOUL, then C sales 20 to buy C; the
    // bot holds 50. A take of 40 on the SOUL bid is held (it would spend 10 of the 20 kept for C), and so is a take of 40
    // on the C bid then (it would spend 20 of the 30 kept for SOUL).
    vt = new VTime(START);
    const two = kitOf(vt, '50');
    two.trades.push(soldOn(two, 811, T0 + 20 * MIN, T0 + 21 * MIN), cSoldOn(two, 812, '20'));
    const t = hostedRun(two, owner({ SOUL: SOUL_ENTRY, C: { buy: { C: 100 }, since: SINCE } }));
    await settle();
    takeOn(two, 903, 3, '40');
    assert.equal(await askAbout(two, 903), false);
    takeOn(two, 904, 2, '40');
    assert.equal(await askAbout(two, 904), false);
    assert.deepEqual(t.lines.filter((l) => l.startsWith('Take #')), [
      'Take #903 on offer #3 waits: rebuy keeps 20 USDC of this bot\'s USDC to buy C.',
      'Take #904 on offer #2 waits: rebuy keeps 30 USDC of this bot\'s USDC to buy SOUL.'
    ]);
    await stop(vt, t);

    // A recurring order to buy 100 C at 1.00 at most, beside a SOUL bid: 110 USDC, 30 kept for SOUL. Each run takes 80
    // C, also while a take on the SOUL bid (#2) waits for its answer. Once that take is accepted it has spent what is
    // kept for SOUL: the order is the kit's own again, whole.
    vt = new VTime(START);
    const order = kitOf(vt, '110');
    order.trades.push(soldOn(order, 811, T0 + 20 * MIN, T0 + 21 * MIN));
    const orderCfg = owner({ SOUL: SOUL_ENTRY }, { bids: [BUY_SOUL], take: [{ symbol: 'C', amount: '100', maxPrice: '1.00', everyS: 60 }] });
    const o = hostedRun(order, orderCfg);
    await settle();
    assert.deepEqual(bought(order), ['80']);
    await vt.to(at(30));
    takeOn(order, 902, 2, '30');
    await vt.to(at(60));
    assert.deepEqual(bought(order), ['80', '80']);
    // A dry run made now counts the same way.
    const out = sink();
    assert.equal(await dryRunRest(order as unknown as BotKit, orderCfg, { say: out.out, usdc: 'USDC', blocking: [], refused: () => ({ boardWrites: 0, chainSends: 0 }), now: vt.now }), 0);
    assert.ok(out.lines.includes('Rebuy: the order to buy 100 C would take at most 80 C now: rebuy keeps 30 USDC to buy SOUL.'), out.lines.join('\n'));
    assert.deepEqual(bought(order), ['80', '80']);
    acceptedAt(order, 902);
    await vt.to(at(120));
    assert.deepEqual(bought(order), ['80', '80', '100']);
    await stop(vt, o);
  });

  test('review R1-5: while a buy order of the bot\'s is being placed, or a take the bot sent got no answer here and may exist, the guard holds a take on a bid that would draw on the USDC, without a read: their buys are not all in the records yet', async () => {
    const vt = new VTime(START);
    const kit = kitOf(vt, '130');
    kit.trades.push(soldOn(kit, 811, T0 + 20 * MIN, T0 + 21 * MIN));
    // Each run of the order waits in kit.buyUpTo until it is let go.
    let gated = true;
    const gates: Array<() => void> = [];
    kit.buyUpTo = async (arg: unknown): Promise<LocalTrade[]> => {
      kit.calls.push({ fn: 'buyUpTo', arg, at: vt.now() });
      if (gated) await new Promise<void>((r) => gates.push(r));
      return [];
    };
    const s = hostedRun(kit, owner({ SOUL: SOUL_ENTRY }, { take: [{ symbol: 'C', amount: '20', maxPrice: '1.00', everyS: 60 }] }));
    await settle();
    // The look listed the C bid from the 100 shared less one order of 20 (81.63 C), and the order's first run is being
    // placed. Then 20 USDC leave the bot: 110, 30 of them kept for SOUL.
    assert.ok(s.lines.includes(listedC(2, '81.63')), s.lines.join('\n'));
    assert.deepEqual(bought(kit), ['20']);
    kit.usdc = usdcToRaw('110');
    const r = kit.reads.readFunds;
    takeOn(kit, 901, 2, '79.99');
    assert.equal(await askAbout(kit, 901), false);
    assert.ok(s.lines.includes('Take #901 on offer #2 waits: a buy order of this bot\'s is being placed, and rebuy keeps 30 USDC to buy SOUL.'), s.lines.join('\n'));
    assert.equal(kit.reads.readFunds, r, 'no Base read');
    // A take on the SOUL bid may spend what is kept for SOUL: not held.
    takeOn(kit, 902, 3, '10');
    assert.equal(await askAbout(kit, 902), true);
    endedAt(kit, 902);
    // The run is placed, its take in the records (20 USDC, accepted): the take of 79.99 is decided on the figures, and
    // held, as 110 less the 20 owed and the 30 kept leave 60. One of 60 passes.
    kit.trades.push({
      id: 950, network: 'mainnet', offerId: 77, role: 'B', maker: false, symbol: 'C', taz: '20000000', usdc: '20000000', price: '1000000',
      myPha: kit.address.pha, myBase: kit.address.base.toLowerCase(), txs: {}, status: 'accepted', createdAt: vt.now(), updatedAt: vt.now()
    });
    gates.shift()!();
    await settle();
    assert.equal(await askAbout(kit, 901), false);
    assert.ok(s.lines.includes(heldNote(901)), s.lines.join('\n'));
    endedAt(kit, 901);
    takeOn(kit, 903, 2, '60');
    assert.equal(await askAbout(kit, 903), true);
    endedAt(kit, 903);
    // A take the bot sent a moment ago got no answer here and may exist on the board: held the same way, until run()
    // has settled it.
    const pending: unknown[] = [{ kind: 'take', sentAt: vt.now() - 10_000 }];
    (kit.store as { listPending: () => Promise<unknown[]> }).listPending = async () => pending;
    takeOn(kit, 904, 2, '1');
    assert.equal(await askAbout(kit, 904), false);
    assert.ok(s.lines.includes('Take #904 on offer #2 waits: a take this bot sent a moment ago got no answer here and may exist on the board, and rebuy keeps 30 USDC to buy SOUL.'), s.lines.join('\n'));
    pending.length = 0;
    assert.equal(await askAbout(kit, 904), true);
    gated = false;
    for (const g of gates.splice(0)) g();
    await stop(vt, s);
  });

  test('review R1-6: with less USDC than is kept, the guard and a recurring buy order count what the USDC covers of what is kept for other tokens, in the order of rebuy, as the look does: a take on a bid listed for its own bracket\'s USDC passes, and an order of its token takes that USDC', async () => {
    // C sales kept 20 USDC to buy C, then SOUL sales 30 to buy SOUL. The bot holds 30: the look covers the 20 kept for C,
    // then 10 of SOUL's 30, and lists the C bid for 20 (20.4 C) and the SOUL bid for 10.
    const rebuy = { C: { buy: { C: 100 }, since: SINCE }, SOUL: SOUL_ENTRY };
    let vt = new VTime(START);
    const kit = kitOf(vt, '30');
    kit.trades.push(cSoldOn(kit, 810, '20'), soldOn(kit, 811, T0 + 20 * MIN, T0 + 21 * MIN));
    const s = hostedRun(kit, owner(rebuy));
    await settle();
    assert.ok(s.lines.includes(listedC(2, '20.4')), s.lines.join('\n'));
    // Takes on the C bid share what its USDC covers: 30 less the 10 of SOUL's that the USDC covers.
    takeOn(kit, 901, 2, '1.96');
    assert.equal(await askAbout(kit, 901), true);
    endedAt(kit, 901);
    takeOn(kit, 902, 2, '20');
    assert.equal(await askAbout(kit, 902), true);
    endedAt(kit, 902);
    takeOn(kit, 903, 2, '20.000001');
    assert.equal(await askAbout(kit, 903), false);
    assert.ok(s.lines.includes('Take #903 on offer #2 waits: rebuy keeps 10 USDC of this bot\'s USDC to buy SOUL.'), s.lines.join('\n'));
    await stop(vt, s);

    // C 50 and SOUL 30 kept, 60 USDC: the C bid is listed for 50 (51.02 C), and a take of 45 on it passes.
    vt = new VTime(START);
    const more = kitOf(vt, '60');
    more.trades.push(cSoldOn(more, 810, '50'), soldOn(more, 811, T0 + 20 * MIN, T0 + 21 * MIN));
    const m = hostedRun(more, owner(rebuy));
    await settle();
    assert.ok(m.lines.includes(listedC(2, '51.02')), m.lines.join('\n'));
    takeOn(more, 901, 2, '45');
    assert.equal(await askAbout(more, 901), true);
    await stop(vt, m);

    // A recurring order to buy 100 C at 0.98, beside the SOUL bid, with 30 USDC: it takes the 20 kept for C (20.4 C),
    // not the 10 of SOUL's that the USDC covers.
    vt = new VTime(START);
    const order = kitOf(vt, '30');
    order.trades.push(cSoldOn(order, 810, '20'), soldOn(order, 811, T0 + 20 * MIN, T0 + 21 * MIN));
    const orderCfg = owner(rebuy, { bids: [BUY_SOUL], take: [{ symbol: 'C', amount: '100', maxPrice: '0.98', everyS: 60 }] });
    const o = hostedRun(order, orderCfg);
    await settle();
    assert.deepEqual(bought(order), ['20.4']);
    assert.ok(o.lines.includes('The order to buy 100 C takes at most 20.4 C now: rebuy keeps 10 USDC to buy SOUL.'), o.lines.join('\n'));
    // A dry run says the same.
    const out = sink();
    assert.equal(await dryRunRest(order as unknown as BotKit, orderCfg, { say: out.out, usdc: 'USDC', blocking: [], refused: () => ({ boardWrites: 0, chainSends: 0 }), now: vt.now }), 0);
    assert.ok(out.lines.includes('Rebuy: the order to buy 100 C would take at most 20.4 C now: rebuy keeps 10 USDC to buy SOUL.'), out.lines.join('\n'));
    await stop(vt, o);
  });

  test('review R1-9: sales whose USDC is on its way one after another hold the bids 10 minutes at most from the first: a bid without a listing is then listed with what the bot holds, though more of their USDC is still coming in', async () => {
    const vt = new VTime(START);
    const kit = kitOf(vt, '100');
    const s = hostedRun(kit, owner({ SOUL: SOUL_ENTRY }));
    await settle();
    assert.deepEqual(posts(kit), [SELL_POST, C_POST('102.04')], 'the SOUL bid is short: nothing is kept yet');
    // Sale k: its secret leaves at 120 + 300k s, and its trade ends 360 s later, when its 30 USDC are in. From 120 s on,
    // the USDC of one sale or another is always on its way.
    const sales = Array.from({ length: 5 }, (_, k) => ({ id: 900 + k, sent: at(120 + 300 * k), ended: at(480 + 300 * k) }));
    for (let t = 10; t <= 1500; t += 10) {
      for (const x of sales) {
        if (x.sent === at(t)) kit.trades.push(soldOn(kit, x.id, x.sent, null));
        if (x.ended === at(t)) {
          Object.assign(kit.trades.find((r) => r.id === x.id)!, { status: 'done', endedAt: x.ended, updatedAt: x.ended });
          kit.usdc += usdcToRaw('30');
        }
      }
      await vt.to(at(t));
    }
    // The SOUL bid is listed at 720 s, 10 minutes after the first secret, while trade #901's USDC is on its way: with the
    // 30 USDC the C bid leaves of the 130 the bot holds. Each sale's USDC in, it is listed again with it.
    const soul = kit.calls.filter((c) => c.fn === 'postOffer' && (c.arg as OfferInput).symbol === 'SOUL' && (c.arg as OfferInput).side === 'buy');
    assert.deepEqual(soul.map((c) => [c.at, (c.arg as OfferInput).total]), [[at(720), '10714.57'], [at(1020), '21428.85'], [at(1320), '32143.14']]);
    assert.ok(s.lines.includes(listedSoul(3, '10714.57')), s.lines.join('\n'));
    await stop(vt, s);
  });

  // ── Review round 2: the guard, the recurring buy orders, the wait for a sale's USDC, and the dry run ──

  test('review R2-2: when the bot\'s own buys use up its USDC (a USDC lock of its own that landed while its record does not say so yet counts twice), the guard holds a take on a bid that would draw on the USDC, and a recurring buy order of another token takes nothing', async () => {
    let vt = new VTime(START);
    const { kit, s } = await withdrawn(vt);
    // 110 USDC, 30 kept for SOUL: take #901 of 80 on the C bid passes and is accepted. Its USDC lock lands: the bot
    // holds 30 USDC, while its record still says pha_locked (the board has not kept the lock's report yet).
    takeOn(kit, 901, 2, '80');
    assert.equal(await askAbout(kit, 901), true);
    const a = Object.assign(kit.trades.find((r) => r.id === 901)!, { status: 'pha_locked', txs: { baseLock: `0x${'33'.repeat(32)}` }, updatedAt: vt.now() });
    kit.usdc = usdcToRaw('30');
    // Take #902 of 10 on the C bid is held: the 30 USDC left are kept for SOUL.
    takeOn(kit, 902, 2, '10');
    assert.equal(await askAbout(kit, 902), false);
    assert.ok(s.lines.includes(heldNote(902)), s.lines.join('\n'));
    // The report is kept: still held. 20 USDC come in: it passes.
    Object.assign(a, { status: 'base_locked', updatedAt: vt.now() });
    assert.equal(await askAbout(kit, 902), false);
    kit.usdc = usdcToRaw('50');
    assert.equal(await askAbout(kit, 902), true);
    await stop(vt, s);

    // A recurring order to buy 30 C at 1.00 at most, beside the SOUL bid: 30 USDC, kept for SOUL, after a run of the
    // order whose lock of 100 USDC landed while its record still says pha_locked. It takes nothing, at 0 s and at 60 s.
    vt = new VTime(START);
    const order = kitOf(vt, '30');
    const run: LocalTrade = {
      id: 950, network: 'mainnet', offerId: 77, role: 'B', maker: false, symbol: 'C', taz: '100000000', usdc: '100000000', price: '1000000',
      myPha: order.address.pha, myBase: order.address.base.toLowerCase(), txs: { baseLock: `0x${'44'.repeat(32)}` }, status: 'pha_locked', createdAt: START - MIN, updatedAt: START - MIN
    };
    order.trades.push(soldOn(order, 811, T0 + 20 * MIN, T0 + 21 * MIN), run);
    const o = hostedRun(order, owner({ SOUL: SOUL_ENTRY }, { bids: [BUY_SOUL], take: [{ symbol: 'C', amount: '30', maxPrice: '1.00', everyS: 60 }] }));
    await settle();
    await vt.to(at(60));
    assert.deepEqual(bought(order), []);
    assert.equal(o.lines.filter((l) => l === 'The order to buy 30 C takes nothing now: rebuy keeps 30 USDC to buy SOUL, and the rest of this bot\'s USDC buys no C at 1.00 USDC; looking again every 60 s.').length, 1, o.lines.join('\n'));
    // Its report kept, and 30 USDC more: the order runs as written.
    Object.assign(run, { status: 'base_locked', updatedAt: vt.now() });
    order.usdc = usdcToRaw('60');
    await vt.to(at(120));
    assert.deepEqual(bought(order), ['30']);
    await stop(vt, o);
  });

  test('review R2-3: a take the guard has passed counts as an accepted one while the kit accepts it (its record still says requested), for another take and for a recurring buy order; a guard that reads while a buy order starts holds its take, also when the order is placed before the read ends', async () => {
    const vt = new VTime(START);
    const kit = kitOf(vt, '130');
    kit.trades.push(soldOn(kit, 811, T0 + 20 * MIN, T0 + 21 * MIN));
    const s = hostedRun(kit, owner({ SOUL: SOUL_ENTRY }, { take: [{ symbol: 'C', amount: '20', maxPrice: '1.00', everyS: 60 }] }));
    await settle();
    assert.deepEqual(bought(kit), ['20']);
    // 110 USDC, 30 kept for SOUL. At 50 s take #901 of 80 on the C bid passes; the kit is accepting it.
    kit.usdc = usdcToRaw('110');
    await vt.to(at(50));
    takeOn(kit, 901, 2, '80');
    assert.equal(await askAbout(kit, 901), true);
    // A take of 10 on the C bid is held: the 80 count.
    takeOn(kit, 902, 2, '10');
    assert.equal(await askAbout(kit, 902), false);
    endedAt(kit, 902);
    // The order comes due at 60 s: it takes nothing.
    await vt.to(at(60));
    assert.deepEqual(bought(kit), ['20']);
    assert.ok(s.lines.includes('The order to buy 20 C takes nothing now: rebuy keeps 30 USDC to buy SOUL, and the rest of this bot\'s USDC buys no C at 1.00 USDC; looking again every 60 s.'), s.lines.join('\n'));
    // Take #901 ends without an accept (the board cancelled it): at 120 s the order runs as written again.
    endedAt(kit, 901);
    // At 119 s a take of 1 USDC on the C bid is asked about; its Base read takes 2.5 s. The order starts at 120 s and is
    // placed at once: the guard holds the take, as the order's buy may not be in what it read.
    await vt.to(at(119));
    const read = kit.base.readFunds;
    let slow = true;
    (kit.base as { readFunds: typeof read }).readFunds = async () => {
      if (slow) {
        slow = false;
        await vt.sleep(2_500);
      }
      return read();
    };
    takeOn(kit, 903, 2, '1');
    const asked = askAbout(kit, 903);
    await settle();
    await vt.to(at(122));
    assert.equal(await asked, false);
    assert.deepEqual(bought(kit), ['20', '20']);
    assert.ok(s.lines.includes('Take #903 on offer #2 waits: a buy order of this bot\'s is being placed, and rebuy keeps 30 USDC to buy SOUL.'), s.lines.join('\n'));
    // Asked again: it passes.
    assert.equal(await askAbout(kit, 903), true);
    await stop(vt, s);
  });

  test('review R2-3: takes asked about side by side, as the kit\'s instant lane asks about its takes, are let through one at a time: of two that each fit but not both, the first passes and the second waits, as when they are asked in turn', async () => {
    const vt = new VTime(START);
    // 110 USDC, 30 kept for SOUL: the takes on the C bid share 80. Two takes of 50 come in, and both are asked about at once.
    const { kit, s } = await withdrawn(vt);
    takeOn(kit, 901, 2, '50');
    takeOn(kit, 902, 2, '50');
    const both = Promise.all([askAbout(kit, 901), askAbout(kit, 902)]);
    await settle();
    assert.deepEqual(await both, [true, false]);
    assert.ok(s.lines.includes(heldNote(902)), s.lines.join('\n'));
    assert.ok(!s.lines.includes(heldNote(901)), s.lines.join('\n'));
    // Two that both fit both pass.
    takeOn(kit, 903, 2, '10');
    takeOn(kit, 904, 2, '10');
    assert.deepEqual(await Promise.all([askAbout(kit, 903), askAbout(kit, 904)]), [true, true]);
    await stop(vt, s);
  });

  test('review R3-1: a take the guard begins to look at while a buy order of the bot\'s is being placed waits, even when the order is placed and done before the guard\'s reads end; a take the bot sent that run() settles while the guard reads is in one of its two reads', async () => {
    /** The guard's next read of the trades lists them at once (as a FileStore lists its folder) and answers 2 s later. */
    const slowNextRead = (kit: RebuyKit): void => {
      const list = kit.store.listTrades;
      (kit.store as { listTrades: typeof list }).listTrades = async () => {
        (kit.store as { listTrades: typeof list }).listTrades = list;
        const now = await list();
        await kit.vt.sleep(2_000);
        return now;
      };
    };
    // 1. 110 USDC, 30 kept for SOUL. At 60 s the order to buy 20 C is being placed (its leg is not stored yet) when take
    // #901 of 80 on the C bid is asked about. The order's leg, #950 of 20 USDC, is stored and the order is done while the
    // guard reads the trades: the guard holds the take, as that leg is not in what it read.
    {
      const vt = new VTime(START);
      const { kit, s } = await withdrawn(vt, owner({ SOUL: SOUL_ENTRY }, { take: [{ symbol: 'C', amount: '20', maxPrice: '1.00', everyS: 60 }] }));
      let open = (): void => {};
      const gate = new Promise<void>((r) => { open = r; });
      (kit as { buyUpTo: (o: unknown) => Promise<LocalTrade[]> }).buyUpTo = async (o: unknown) => {
        kit.calls.push({ fn: 'buyUpTo', arg: o, at: vt.now() });
        await gate;
        const leg: LocalTrade = {
          id: 950, network: 'mainnet', offerId: 77, role: 'B', maker: false, symbol: 'C', taz: tokenToRaw('C', '20').toString(), usdc: usdcToRaw('20').toString(), price: usdcToRaw('1').toString(),
          myPha: kit.address.pha, myBase: kit.address.base.toLowerCase(), txs: {}, status: 'requested', createdAt: vt.now(), updatedAt: vt.now()
        };
        kit.trades.push(leg);
        return [leg];
      };
      await vt.to(at(60));
      assert.equal(kit.count('buyUpTo'), 2, 'the order is being placed');
      slowNextRead(kit);
      takeOn(kit, 901, 2, '80');
      const asked = askAbout(kit, 901);
      await settle();
      open();
      await settle();
      assert.ok(s.lines.includes('Bought 20 C in 1 trade(s): #950 at 1 USDC. run() carries them on.'), s.lines.join('\n'));
      await vt.advance(2_000);
      assert.equal(await asked, false);
      assert.ok(s.lines.includes('Take #901 on offer #2 waits: a buy order of this bot\'s is being placed, and rebuy keeps 30 USDC to buy SOUL.'), s.lines.join('\n'));
      // Asked with #950 in the records, a take of 80 is held too: 110 − 20 − 30 = 60 USDC are free for it.
      takeOn(kit, 902, 2, '80');
      assert.equal(await askAbout(kit, 902), false);
      assert.ok(s.lines.includes(heldNote(902)), s.lines.join('\n'));
      await stop(vt, s);
    }
    // 2. A take the bot sent 70 s ago (of a sell offer: it pays USDC) has had no answer, and take #901 of 60 on the C bid is
    // asked about. While the guard reads the trades, run() keeps that take's trade, #951 of 30 USDC, and drops its entry:
    // the guard read the entry first, so it holds the take (with #951: 110 − 30 − 30 = 50 USDC are free for it).
    {
      const vt = new VTime(START);
      const { kit, s } = await withdrawn(vt);
      const pending: unknown[] = [{ kind: 'take', sentAt: vt.now() - 70_000, seen: { side: 'sell', makerPha: newPha(), makerBase: newBase() } }];
      (kit.store as { listPending: () => Promise<unknown[]> }).listPending = async () => [...pending];
      slowNextRead(kit);
      takeOn(kit, 901, 2, '60');
      const asked = askAbout(kit, 901);
      await settle();
      kit.trades.push({
        id: 951, network: 'mainnet', offerId: 78, role: 'B', maker: false, symbol: 'C', taz: tokenToRaw('C', '30').toString(), usdc: usdcToRaw('30').toString(), price: usdcToRaw('1').toString(),
        myPha: kit.address.pha, myBase: kit.address.base.toLowerCase(), txs: {}, status: 'requested', createdAt: vt.now(), updatedAt: vt.now()
      });
      pending.length = 0;
      await vt.advance(2_000);
      assert.equal(await asked, false);
      assert.ok(s.lines.includes('Take #901 on offer #2 waits: a take this bot sent a moment ago got no answer here and may exist on the board, and rebuy keeps 30 USDC to buy SOUL.'), s.lines.join('\n'));
      takeOn(kit, 902, 2, '60');
      assert.equal(await askAbout(kit, 902), false);
      assert.ok(s.lines.includes(heldNote(902)), s.lines.join('\n'));
      await stop(vt, s);
    }
  });

  test('review R2-10: a take the bot sent of a buy offer (a sale of its own, which spends no USDC) that got no answer here holds no take on its bids; one of a sell offer, or one whose record does not say, still does', async () => {
    const vt = new VTime(START);
    const { kit, s } = await withdrawn(vt);
    const pending: unknown[] = [{ kind: 'take', sentAt: vt.now() - 10_000, seen: { side: 'buy', makerPha: newPha(), makerBase: newBase() } }];
    (kit.store as { listPending: () => Promise<unknown[]> }).listPending = async () => pending;
    takeOn(kit, 901, 2, '10');
    assert.equal(await askAbout(kit, 901), true);
    endedAt(kit, 901);
    const held = (id: number) => `Take #${id} on offer #2 waits: a take this bot sent a moment ago got no answer here and may exist on the board, and rebuy keeps 30 USDC to buy SOUL.`;
    pending.push({ kind: 'take', sentAt: vt.now() - 10_000, seen: { side: 'sell', makerPha: newPha(), makerBase: newBase() } });
    takeOn(kit, 902, 2, '10');
    assert.equal(await askAbout(kit, 902), false);
    assert.ok(s.lines.includes(held(902)), s.lines.join('\n'));
    endedAt(kit, 902);
    pending.splice(1, 1, { kind: 'take', sentAt: vt.now() - 10_000 });
    takeOn(kit, 903, 2, '10');
    assert.equal(await askAbout(kit, 903), false);
    assert.ok(s.lines.includes(held(903)), s.lines.join('\n'));
    await stop(vt, s);
  });

  test('review R2-4: the 10 minutes that sales whose USDC is on its way hold the bids count from the trade records: cut into sessions of 6 minutes, as a host runs the bot, the flow of review R1-9 lists the SOUL bid at 720 s, as one run does; the wait is said once, though the sales that make it change', async () => {
    let vt = new VTime(START);
    let kit = kitOf(vt, '100');
    const cfg = owner({ SOUL: SOUL_ENTRY });
    const saved: number[] = [];
    let s = hostedRun(kit, cfg, saved);
    await settle();
    // The sales of review R1-9: sale k's secret leaves at 120 + 300k s, and its trade ends 360 s later. A session ends
    // every 6 minutes, and the next starts at once (each a new trade() with nothing in memory, as on a host).
    const sales = Array.from({ length: 5 }, (_, k) => ({ id: 900 + k, sent: at(120 + 300 * k), ended: at(480 + 300 * k) }));
    const starts: number[] = [];
    for (let t = 10; t <= 1500; t += 10) {
      for (const x of sales) {
        if (x.sent === at(t)) kit.trades.push(soldOn(kit, x.id, x.sent, null));
        if (x.ended === at(t)) {
          Object.assign(kit.trades.find((r) => r.id === x.id)!, { status: 'done', endedAt: x.ended, updatedAt: x.ended });
          kit.usdc += usdcToRaw('30');
        }
      }
      await vt.to(at(t));
      if (t % 360 === 350) {
        await vt.to(at(t + 9));
        await stop(vt, s);
        starts.push(vt.now());
        s = hostedRun(kit, cfg, saved);
        await settle();
      }
    }
    assert.deepEqual(starts, [at(360), at(720), at(1080), at(1440)]);
    // The session that starts at 720 s lists the SOUL bid at once, 10 minutes after the first secret, as one run does
    // (review R1-9), with the 30 USDC the C bid leaves. (After that, a session looks at a bid when it says a sale's end,
    // without the 5 minutes one run leaves between two such looks: it lists the bid again sooner than one run does.)
    const soul = kit.calls.filter((c) => c.fn === 'postOffer' && (c.arg as OfferInput).symbol === 'SOUL' && (c.arg as OfferInput).side === 'buy');
    assert.deepEqual(soul.slice(0, 1).map((c) => [c.at, (c.arg as OfferInput).total]), [[at(720), '10714.57']]);
    await stop(vt, s);

    // One run that looks every 300 s. Trade #812's USDC is on its way from 590 s; trade #813's sets out at 700 s, before
    // #812's comes in at 750 s, and comes in at 1000 s: one wait, said at the look at 600 s and not again at 900 s.
    vt = new VTime(START);
    kit = kitOf(vt, '100');
    s = hostedRun(kit, owner({ SOUL: SOUL_ENTRY }, { sizeEveryS: 300 }));
    await settle();
    const events: Array<[number, () => void]> = [
      [590, () => { kit.trades.push(soldOn(kit, 812, at(590), null)); }],
      [700, () => { kit.trades.push(soldOn(kit, 813, at(700), null)); }],
      [750, () => { Object.assign(kit.trades.find((r) => r.id === 812)!, { status: 'done', endedAt: at(750), updatedAt: at(750) }); kit.usdc += usdcToRaw('30'); }],
      [1000, () => { Object.assign(kit.trades.find((r) => r.id === 813)!, { status: 'done', endedAt: at(1000), updatedAt: at(1000) }); kit.usdc += usdcToRaw('30'); }]
    ];
    for (const [t, act] of events) {
      await vt.to(at(t));
      act();
    }
    await vt.to(at(1200));
    assert.deepEqual(s.lines.filter((l) => l.startsWith('Bids without a listing')), [bidsWait(812)]);
    // The look at 900 s still held the SOUL bid back (trade #813's USDC was on its way); it is listed at the sync after
    // that USDC came in.
    assert.ok(s.lines.includes('Sized the offers from the balances: 2 left as listed. Kept for rebuy: 60 USDC from SOUL sales, to buy SOUL. The next look is in 300 s.'), s.lines.join('\n'));
    assert.deepEqual(kit.calls.filter((c) => c.fn === 'postOffer' && (c.arg as OfferInput).symbol === 'SOUL' && (c.arg as OfferInput).side === 'buy').map((c) => c.at)[0], at(1020));
    await stop(vt, s);
  });

  test('review R2-5: a buy whose USDC lock never landed (its journal says the lock was not sent, or failed), at refunding and not ended, gives back what it took from what is kept, as a buy never locked does; a lock that was confirmed, or a store without journals, keeps it charged', async () => {
    const cases: Array<[string | null, string[]]> = [
      ['not_sent', ['50000', '102.04', '10714.57']], ['failed', ['50000', '102.04', '10714.57']], ['confirmed', ['50000', '132.65']], [null, ['50000', '132.65']]
    ];
    for (const [outcome, listed] of cases) {
      const vt = new VTime(START);
      const kit = kitOf(vt, '130');
      // SOUL sale #812 kept 30 USDC for SOUL; take #821 of 30 USDC on an earlier SOUL bid of the bot's was accepted, the
      // seller locked, and the board refunds the seller: #821 is refunding, not ended, with no refund of the bot's sent.
      // Its journal says whether the bot's lock of 30 USDC landed. The bot holds 130 USDC in each case.
      kit.trades.push(soldOn(kit, 812, T0 + 20 * MIN, T0 + 21 * MIN), {
        id: 821, network: 'mainnet', offerId: 70, role: 'B', maker: true, symbol: 'SOUL', taz: '1071457000000', usdc: '30000000', price: '2800',
        myPha: kit.address.pha, myBase: kit.address.base.toLowerCase(), h: `0x${'55'.repeat(32)}`, txs: { baseLock: `0x${'66'.repeat(32)}` }, status: 'refunding',
        createdAt: T0 + 30 * MIN, updatedAt: T0 + 40 * MIN
      });
      const asked: number[] = [];
      if (outcome !== null) {
        (kit.store as { getJournal?: (id: number) => Promise<unknown> }).getJournal = async (id: number) => {
          asked.push(id);
          return { tradeId: id, network: 'mainnet', intents: [{ id: 'l1', kind: 'baseLock', at: T0 + 35 * MIN, txHash: `0x${'66'.repeat(32)}`, outcome }] };
        };
      }
      const s = hostedRun(kit, owner({ SOUL: SOUL_ENTRY }));
      await settle();
      assert.deepEqual(posts(kit).map((x) => x.total), listed, `${outcome}`);
      assert.deepEqual([...new Set(asked)], outcome === null ? [] : [821], 'only the buy whose lock is in doubt is read');
      await stop(vt, s);
    }
  });

  test('review R2-7: a recurring buy order lowered under the least one take can buy (the token\'s smallest trade, or the board\'s smallest trade in USDC at its limit) takes nothing, and says so; one lowered that gets nothing says that no ask sells that little', async () => {
    let vt = new VTime(START);
    const cfg = owner({ SOUL: SOUL_ENTRY }, { bids: [BUY_SOUL], take: [{ symbol: 'C', amount: '100', maxPrice: '0.98', everyS: 60 }] });
    // 30.5 USDC, 30 kept for SOUL: 0.5 USDC buy 0.51 C at 0.98, under the 1 USDC of the board's smallest trade.
    const kit = kitOf(vt, '30.5');
    kit.trades.push(soldOn(kit, 811, T0 + 20 * MIN, T0 + 21 * MIN));
    const s = hostedRun(kit, cfg);
    await settle();
    assert.deepEqual(bought(kit), []);
    assert.ok(s.lines.includes('The order to buy 100 C takes nothing now: rebuy keeps 30 USDC to buy SOUL, and the rest of this bot\'s USDC buys less than one trade of C at 0.98 USDC; looking again every 60 s.'), s.lines.join('\n'));
    const out = sink();
    assert.equal(await dryRunRest(kit as unknown as BotKit, cfg, { say: out.out, usdc: 'USDC', blocking: [], refused: () => ({ boardWrites: 0, chainSends: 0 }), now: vt.now }), 0);
    assert.ok(out.lines.includes('Rebuy: the order to buy 100 C would take nothing now: rebuy keeps 30 USDC to buy SOUL, and the rest of this bot\'s USDC buys less than one trade of C at 0.98 USDC.'), out.lines.join('\n'));
    await stop(vt, s);

    // 40 USDC: it takes at most 10.2 C, and the kit finds no ask that sells that little.
    vt = new VTime(START);
    const more = kitOf(vt, '40');
    more.trades.push(soldOn(more, 811, T0 + 20 * MIN, T0 + 21 * MIN));
    const m = hostedRun(more, cfg);
    await settle();
    assert.deepEqual(bought(more), ['10.2']);
    assert.ok(m.lines.includes('The order to buy 100 C takes at most 10.2 C now: rebuy keeps 30 USDC to buy SOUL.'), m.lines.join('\n'));
    assert.ok(m.lines.includes('The order to buy 100 C took nothing: no ask for C at or under 0.98 USDC sells as little as 10.2 C right now, the most it takes now (rebuy keeps 30 USDC to buy SOUL); looking again every 60 s.'), m.lines.join('\n'));
    assert.ok(!m.lines.some((l) => l.startsWith('No asks')), m.lines.join('\n'));
    await stop(vt, m);
  });

  test('review R2-11: while a take on the SOUL bid waits for the bot\'s answer, the dry run and a look say what it is charged of what is kept, beside what the guard and the orders count as kept', async () => {
    const vt = new VTime(START);
    const cfg = owner({ SOUL: SOUL_ENTRY }, { bids: [BUY_SOUL], take: [{ symbol: 'C', amount: '100', maxPrice: '0.98', everyS: 60 }] });
    const kit = kitOf(vt, '110');
    kit.trades.push(soldOn(kit, 811, T0 + 20 * MIN, T0 + 21 * MIN));
    const bid = await kit.postOffer({ side: 'buy', symbol: 'SOUL', total: '10714.57', min: '1000', max: '10714.57', price: '0.0028' });
    kit.calls.length = 0;
    kit.book = [{ id: bid.id, symbol: 'SOUL', side: 'buy', price: bid.price, remaining: bid.tazTotal }] as unknown as Offer[];
    takeOn(kit, 901, bid.id, '30');
    const out = sink();
    assert.equal(await dryRunRest(kit as unknown as BotKit, cfg, { say: out.out, usdc: 'USDC', blocking: [], refused: () => ({ boardWrites: 0, chainSends: 0 }), now: vt.now }), 0);
    const charged = ' Takes on this bot\'s bids that wait for its answer are charged 30 USDC of what SOUL sales kept to buy SOUL; until they are accepted, other takes and the recurring buy orders count that USDC as kept.';
    assert.ok(out.lines.includes(`Rebuy: 0 USDC kept from SOUL sales since 2026-12-07T00:00:00Z, to buy SOUL (1 sale counted, 1 buy charged).${charged}`), out.lines.join('\n'));
    assert.ok(out.lines.includes('Rebuy: the order to buy 100 C would take at most 81.63 C now: rebuy keeps 30 USDC to buy SOUL.'), out.lines.join('\n'));
    // A look says the same: what is kept now, and what the waiting take is charged of it.
    const s = hostedRun(kit, cfg);
    await settle();
    assert.ok(s.lines.some((l) => l.startsWith('Sized the offers from the balances') && l.includes(` Kept for rebuy: nothing now.${charged}`)), s.lines.join('\n'));
    assert.ok(s.lines.includes('The order to buy 100 C takes at most 81.63 C now: rebuy keeps 30 USDC to buy SOUL.'), s.lines.join('\n'));
    await stop(vt, s);
  });

  test('review R2-6: the dry run says, after its lines per bracket, when two entries keep USDC to buy the same token; with one entry, or entries that buy other tokens, it says nothing of it', async () => {
    const vt = new VTime(START);
    const dryOf = async (rebuy: Record<string, unknown>): Promise<string[]> => {
      const out = sink();
      assert.equal(await dryRunRest(kitOf(vt, '100') as unknown as BotKit, owner(rebuy), { say: out.out, usdc: 'USDC', blocking: [], refused: () => ({ boardWrites: 0, chainSends: 0 }), now: vt.now }), 0);
      return out.lines;
    };
    const lines = await dryOf({ SOUL: SOUL_ENTRY, C: { buy: { C: 50, SOUL: 50 }, since: SINCE } });
    const shared = 'Rebuy: the entries SOUL and C both keep USDC to buy SOUL. A buy of SOUL is charged to them in the order of rebuy, SOUL first. So moving the since of SOUL, or removing it, can change what C keeps, while moving the since of C, or removing it, leaves what SOUL keeps as it is. Changing their order can change what both keep. To start them again from 0, move the since of both together, and compare a dry run before and after.';
    const at = lines.indexOf(shared);
    assert.ok(at > 0, lines.join('\n'));
    assert.deepEqual(lines.slice(at - 3, at), [
      'Rebuy: 0 USDC kept from SOUL sales since 2026-12-07T00:00:00Z, to buy SOUL (no sale counted, no buy charged).',
      'Rebuy: 0 USDC kept from C sales since 2026-12-07T00:00:00Z, to buy C (no sale counted, no buy charged).',
      'Rebuy: 0 USDC kept from C sales since 2026-12-07T00:00:00Z, to buy SOUL (no sale counted, no buy charged).'
    ]);
    for (const rebuy of [{ SOUL: SOUL_ENTRY }, { SOUL: SOUL_ENTRY, C: { buy: { C: 100 }, since: SINCE } }]) {
      const other = await dryOf(rebuy);
      assert.ok(other.some((l) => l.startsWith('Rebuy: 0 USDC kept from SOUL sales')), other.join('\n'));
      assert.ok(!other.some((l) => l.includes('the entries')), other.join('\n'));
    }
  });
});

describe('rebuy: the documents', () => {
  const read = (path: string): Promise<string> => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
  /** A text with each run of spaces and line breaks as one space: a sentence is found across the wrap. */
  const flat = (t: string): string => t.replace(/\s+/g, ' ');
  /** The section of a Markdown text under the heading `head`, up to the next heading of its level. */
  const sectionOf = (md: string, head: string): string => {
    const at = md.indexOf(`\n${head}\n`);
    assert.ok(at >= 0, `${head} is there`);
    const level = head.slice(0, head.indexOf(' ') + 1);
    const end = md.indexOf(`\n${level}`, at + head.length + 2);
    return md.slice(at + head.length + 2, end < 0 ? md.length : end);
  };

  test('examples/README.md: its config table\'s row, right after holdBack; the section, between the sizing and the offers that track SOUL\'s price, with the accept guard (A2); every example in it is a config rebuy takes, and every sentence it quotes is the bot\'s own', async () => {
    const ex = await read('examples/README.md');
    const rows = ex.split('\n').filter((l) => l.startsWith('| `'));
    const r = rows.findIndex((l) => l.startsWith('| `rebuy` |'));
    assert.ok(r > 0, 'the table has a rebuy row');
    assert.ok(rows[r - 1]!.startsWith('| `holdBack` |'), 'right after holdBack');
    assert.match(rows[r]!, /^\| `rebuy` \| `\{\}` \| With `sizeFromBalances`: by token sold, the percent of each sale's USDC kept to buy each token, and the time its sales count from: /);
    assert.deepEqual(parseRebuy(JSON.parse(/`(\{"SOUL": .*?\}\})`/.exec(rows[r]!)![1]!)), { SOUL: { buy: { SOUL: 10_000 }, since: SINCE } });
    const heads = [...ex.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
    const i = heads.indexOf('Keeping a sale\'s USDC for chosen bids (rebuy)');
    assert.ok(i > 0, 'the section is there');
    assert.deepEqual([heads[i - 1], heads[i + 1]], ['Offers sized from the balances', 'Offers that track SOUL\'s price']);
    assert.ok(flat(sectionOf(ex, '## Offers sized from the balances')).includes('`rebuy` keeps a part of the USDC of the sales you name for the bids of the tokens you name instead ("Keeping a sale\'s USDC for chosen bids", below).'));
    const section = sectionOf(ex, '## Keeping a sale\'s USDC for chosen bids (rebuy)');
    const text = flat(section);
    // A2: a take on a bid is held while it would spend USDC kept for other tokens, and never declined.
    for (const s of [
      'A take on one of the bot\'s bids is held while it would spend USDC kept for other tokens.',
      'A held take is never declined: the kit asks about it again a few seconds later, the board cancels a take left unanswered for 2 minutes, and an unanswered take is not a no-show.',
      'A take on a bid of a token that `rebuy` keeps USDC for may spend that USDC.',
      // K1: takes that come in together (R2-3: the bot decides on one at a time, also when the kit asks about several at once).
      'Another take on its bids counts once it is accepted: the bot decides on one take at a time, also when the kit asks about several at once, so of two that come in together and do not both fit, the first is accepted and the second waits.',
      // K5: the look a held take asks for.
      'A take held for what is kept has its bid looked at at the next sync (in one run, a bid at most once every 5 minutes for this), as the bid\'s listing holds more than the USDC that is not kept; while a take waits on it, the bid waits too, three minutes at most, as for any take.'
    ]) assert.ok(text.includes(s), s);
    assert.doesNotMatch(ex, /not a limit on accepts/);
    // K2: what is kept is counted from the trades, and can be more than the bot holds; the bids never draw on more.
    for (const s of [
      'What is kept is never below 0. It is counted from the trades, not read from the balance, so it can be more than the bot holds: when the USDC falls for another reason (you move some out, say), it stays kept. The bids still never draw on more than the bot holds.',
      'each look\'s sentence says how much of what is kept the bot holds. USDC that comes in later covers what is kept first.'
    ]) assert.ok(text.includes(s), s);
    assert.doesNotMatch(text, /never more than the bot holds/);
    // K6: a recurring buy order is held back only as far as it may spend.
    assert.ok(text.includes('All the bids together never list more than the bot could fill. One order of a recurring buy order is held back from what is kept for its token first, then from the shared USDC, and never from what is kept to buy other tokens, which the order cannot spend: that USDC stays with their bids.'));
    assert.doesNotMatch(text, /never list more than they could without/);
    // The example written out, then the other forms (their `since` left out as "...").
    assert.deepEqual(parseRebuy(JSON.parse(/^ {4}"rebuy": (\{.*\})$/m.exec(section)![1]!)), { SOUL: { buy: { SOUL: 10_000 }, since: SINCE } });
    const forms = [...section.matchAll(/^- `("[A-Z]+": \{"buy": \{[^}]*\}), \.\.\.\}`/gm)].map((m) => parseRebuy(JSON.parse(`{${m[1]}, "since": "${SINCE}"}}`)));
    assert.deepEqual(forms, [
      { SOUL: { buy: { RA: 5_000, C: 5_000 }, since: SINCE } },
      { C: { buy: { C: 2_500, RA: 2_500, SOUL: 2_500, KCAL: 2_500 }, since: SINCE } },
      { TAZ: { buy: { TAZ: 6_000 }, since: SINCE } }
    ]);
    // What the bot says, quoted: a SOUL sale of 10,050.251 SOUL for 30,150,753 raw USDC (30 USDC after a fee of 50 bps).
    const at = T0 + 20 * MIN;
    const sold: LocalTrade = {
      id: 812, network: 'mainnet', offerId: 40, role: 'S', maker: true, symbol: 'SOUL', taz: '1005025100000', usdc: '30150753', price: '3000', feeShown: 50,
      myPha: ADDR.pha, myBase: ADDR.base.toLowerCase(), secretSentAt: at, txs: {}, status: 'done', createdAt: at - MIN, updatedAt: at + MIN, endedAt: at + MIN
    };
    const rebuy = parseRebuy({ SOUL: SOUL_ENTRY });
    const l = rebuyLedger({ network: 'mainnet', rebuy, trades: [sold], address: ADDR });
    const kept = l.brackets.map((b) => ({ key: b.key, buys: b.buys, left: b.left, covered: null }));
    const [soon, ...more] = rebuyWarnings({ offers: [{ side: 'sell', symbol: 'SOUL' }], take: [], rebuy: parseRebuy({ SOUL: { buy: { SOUL: 100 }, since: '2026-12-08T00:00:00Z' } }) }, T0);
    assert.ok(soon !== undefined && more.length === 0);
    for (const s of [
      saleWords(l.sales[0]!, l),
      keptClause(kept).trim(),
      keptClause([]).trim(),
      rebuyDryRunLine(l.brackets[0]!, SINCE, null),
      // The rebuy guard's note, word for word as the runner's tests have it.
      'Take #N on offer #M waits: rebuy keeps 30 USDC of this bot\'s USDC to buy SOUL.',
      // K8: an entry whose since is still to come.
      soon
    ]) assert.ok(text.includes(`"${s}"`), s);
    // The dry run says what it prints with rebuy.
    // Review R3-4 changed this sentence on purpose: the dry run names the sale a start would wait for, and until when.
    assert.ok(flat(sectionOf(ex, '## Dry run')).includes('with `rebuy` also what is kept for each token, with what it counted, the sale whose USDC a start made now would wait for (and until when), and how far a recurring buy order would be lowered.'));
  });

  test('cloudflare/README.md and CHANGELOG.md: rebuy in status, in the deploys that look at once, and in the changelog\'s bullet, with the accept guard', async () => {
    const cf = flat(await read('cloudflare/README.md'));
    assert.ok(cf.includes('the last and the next look at its balances (with `sizeFromBalances`; with `rebuy`, what it keeps)'));
    assert.ok(cf.includes('after a deploy that changed an offer, `holdBack` or `rebuy`, looks at the balances at once.'));
    assert.ok(cf.includes('With `rebuy` (`../examples/README.md`, "Keeping a sale\'s USDC for chosen bids (rebuy)")'));
    assert.ok(cf.includes('a take on a bid that would spend USDC kept for other tokens waits, and has that bid looked at at the next sync, as on a machine.'));
    const log = await read('CHANGELOG.md');
    const unreleased = sectionOf(log, '## Unreleased');
    const from = unreleased.indexOf('\n- The runner: `rebuy`');
    assert.ok(from >= 0, 'the bullet is under Unreleased');
    const sized = unreleased.indexOf('\n- The runner: `sizeFromBalances`');
    assert.ok(sized >= 0 && sized < from, 'after the sizeFromBalances bullet');
    const ends = [unreleased.indexOf('\n- ', from + 1), unreleased.indexOf('\n\n', from + 1)].filter((e) => e > 0);
    const bullet = flat(unreleased.slice(from + 1, ends.length ? Math.min(...ends) : unreleased.length));
    assert.ok(bullet.includes('A take on a bid that would spend USDC kept for other tokens is held, never declined (the board cancels a take left unanswered for 2 minutes).'));
    assert.ok(bullet.includes('Such a take has its bid looked at at the next sync.'));
    assert.ok(bullet.includes('lowers a recurring buy order of another token to what is not kept, holding back no more than that for it at a look.'));
    assert.ok(bullet.includes('"Keeping a sale\'s USDC for chosen bids (rebuy)"'));
    assert.doesNotMatch(log, /not a limit on accepts/);
    const examples = [...bullet.matchAll(/`(\{"[A-Z]+": \{"buy": \{[^}]*\}, "since": "\.\.\."\}\})`/g)].map((m) => parseRebuy(JSON.parse(m[1]!.replace('"..."', `"${SINCE}"`))));
    assert.deepEqual(examples, [{ SOUL: { buy: { SOUL: 10_000 }, since: SINCE } }, { C: { buy: { C: 5_000, RA: 5_000 }, since: SINCE } }]);
  });

  test('review round 1: the rebuy section says what the fixes changed: a buy given back at refunding, the record that cannot say its USDC came back, holdBack after the orders, the keys, the wait from the first sale on its way, listings by when they were listed, what the USDC covers, and the holds without a read', async () => {
    const text = flat(sectionOf(await read('examples/README.md'), '## Keeping a sale\'s USDC for chosen bids (rebuy)'));
    for (const s of [
      'gives it back if the take ends, or the board says it is refunding, before the bot locks its USDC, or if its USDC is refunded.',
      'A buy whose USDC was locked and whose trade ended while the board could not be read stays charged, even when Saturn\'s keeper refunded its USDC: the bot\'s record does not say so.',
      '`holdBack.USDC` comes off what is left once one order of each recurring buy order is held back (below): off the shared USDC first, then off what is kept, the last first.',
      'Only the trades made with the bot\'s current keys count: after you change a key, the trades made with the old one count for nothing.',
      'This lasts 10 minutes at most from the first sale whose USDC is on its way: when another sale follows before the first one\'s trade has ended, the 10 minutes still count from the first.',
      'A bid that stays listed holds what was kept for its token before it was listed, less what was bought with it since; listings of one token share that by when each was listed, the oldest first.',
      'When the bot holds less than is kept, what is kept counts as far as its USDC covers it, in the order of `rebuy`, as at a look; a take on the bot\'s bids counts once it is accepted.',
      'less what that USDC covers of what is kept for other tokens (in the order of `rebuy`, as at a look), or when the balance cannot be read',
      'It holds the take without a read while a recurring buy order of the bot\'s is being placed, or while a take the bot sent has had no answer and may exist on the board: their buys are not all in its records yet.'
    ]) assert.ok(text.includes(s), s);
    for (const gone of [/holds the USDC it was listed with/, /\), for 10 minutes at most, a bid without a listing/, /less what is kept for other tokens, or when/]) assert.doesNotMatch(text, gone);
    assert.ok(flat(await read('CHANGELOG.md')).includes('Only the trades made with the bot\'s current keys count.'));
  });
  test('review round 2: the documents say what the fixes changed: a bid listed again keeps its listing\'s make-up, the wait counted from the records and said once, a lock that never landed, a move that starts from 0, the guard and the orders, what a waiting take is charged, and entries that buy the same token', async () => {
    const ex = await read('examples/README.md');
    const text = flat(sectionOf(ex, '## Keeping a sale\'s USDC for chosen bids (rebuy)'));
    for (const s of [
      // R2-1
      'A bid listed again keeps what its old listing held, of what is kept and of the shared USDC: only what it lists more draws on what is kept for its token first. So does a bid listed within a minute after its listing was closed (by a look, the price step or the board, or because the config no longer lists it: after you edit the bid, say).',
      'Two bids of one token with the same smallest trade are not told apart when they have the same price, follow the reference price the same way, or one of them tracks SOUL\'s price: a listing of either draws as a new one.',
      // R2-2
      'When the bot\'s own buys use up its USDC (a USDC lock of its own that landed and whose report the board has not kept yet counts twice), nothing is left for the take, and it waits.',
      'When the bot\'s own buys use up its USDC (a USDC lock of its own that landed and whose report the board has not kept yet counts twice), the order takes nothing.',
      // R2-3
      'It counts as soon as the bot has let it through, while the kit accepts it.',
      'A take waits too when a buy order of the bot\'s starts while the bot reads its USDC for that take.',
      // R2-4
      'The bot finds that time in its trade records, so a restart, or a new session on Cloudflare, ends the wait at the same time. It says the wait once, even when the sales that make it change.',
      // R2-5
      'A lock that the bot sent but that never landed (Base refused it, or it reverted, as the trade\'s journal says) counts as no lock.',
      // R2-6
      // Review R3-8 changed this paragraph on purpose: a change to the second entry leaves what the first keeps as it is.
      'A buy is charged to the entries that buy its token in the order of `rebuy`, the first entry first. So when two entries buy the same token, moving the `since` of the first, or removing it, can change what the second keeps, while moving the `since` of the second, or removing it, leaves what the first keeps as it is. Changing their order can change what both keep. To start them again from 0, move their `since` together, and compare a dry run before and after. A dry run, and `npm run check-config` on Cloudflare, say when two entries buy the same token.',
      // R2-7
      'Nor does an order lowered under one trade: the token\'s smallest trade, or what the board\'s smallest trade of 1 USDC buys at the order\'s limit.',
      'When a lowered order finds no ask that sells that little, the bot says that, not "No asks".',
      // R2-8
      // Review R3-5 changed this sentence on purpose: a dry run is for a stopped bot, so what is kept is read from the running bot.
      'A move to another host, or a new data folder, starts again from 0: the new store has none of the old trades. So before a move, read what each entry keeps in what the running bot says (each look\'s sentence says it: "Kept for rebuy: ..."; a dry run is for a stopped bot), let the bids spend it (or buy those tokens by hand), and after the move set each entry\'s `since` to the time of the move.',
      // R2-10
      'A take the bot sent of a buy offer does not hold it: that take sells, and spends no USDC.'
    ]) assert.ok(text.includes(s), s);
    // What the bot says, quoted word for word: a waiting take's charge (R2-11), as its tests have it, and an order lowered under one trade (R2-7).
    const charged = waitingClause([{ key: 'SOUL', buys: 'SOUL', debits: [{ id: 901, at: T0, usdc: 30_000_000n, offerId: 3, maker: true }] }], new Set([901])).trim();
    assert.equal(charged, 'Takes on this bot\'s bids that wait for its answer are charged 30 USDC of what SOUL sales kept to buy SOUL; until they are accepted, other takes and the recurring buy orders count that USDC as kept.');
    for (const s of [charged, 'The order to buy 100 C takes nothing now: rebuy keeps 30 USDC to buy SOUL, and the rest of this bot\'s USDC buys less than one trade of C at 0.98 USDC; looking again every 60 s.']) {
      assert.ok(text.includes(`"${s}"`), s);
    }
    assert.ok(text.includes('A dry run adds it to its line for that token.'));
    assert.ok(flat(sectionOf(ex, '## Dry run')).includes('and how far a recurring buy order would be lowered. When two entries of `rebuy` buy the same token, it says so.'));
    const cf = await read('cloudflare/README.md');
    // Review R3-5 changed this paragraph on purpose: before step 1 the bot still runs, and a dry run is for a stopped bot.
    assert.ok(flat(sectionOf(cf, '## Moving a bot here from another host')).includes('With `rebuy`, what the bot keeps starts again from 0 here: it is counted from the trades in the bot\'s store, and the store here has none of the old ones. So before step 1, read what each entry keeps in what the bot says where it runs now: each look\'s sentence says it, "Kept for rebuy: ..." (on another Worker, the last look in `status` says it too; a dry run is for a stopped bot). Let the bids spend it (or buy those tokens by hand). Here, set each entry\'s `since` to the time of the move.'));
    assert.ok(flat(cf).includes('While a sale\'s USDC is on its way, the 10 minutes that hold the bids count from the trade records, so a new session ends them when one run on a machine would.'));
    assert.ok(flat(cf).includes('`npm run check-config` also says when two entries of `rebuy` buy the same token.'));
    const log = flat(sectionOf(await read('CHANGELOG.md'), '## Unreleased'));
    for (const s of [
      'A move to another host, or a new data folder, starts what it keeps again from 0. A bid listed again keeps what its old listing held, and a buy whose USDC lock never landed (the trade\'s journal says so) is given back.',
      'A recurring buy order lowered under one trade takes nothing. A dry run, and `npm run check-config` on Cloudflare, also say when two entries buy the same token: a buy is charged to them in the order of `rebuy`.'
    ]) assert.ok(log.includes(s), s);
  });
  test('review round 3: the documents say what the fixes changed: a take begun while a buy order of the bot\'s is being placed waits, the dry run names the sale a start would wait for, a move reads what is kept from the running bot, and a change to one entry reaches only those after it', async () => {
    const ex = await read('examples/README.md');
    const text = flat(sectionOf(ex, '## Keeping a sale\'s USDC for chosen bids (rebuy)'));
    for (const s of [
      // R3-1
      'A take waits too when a buy order of the bot\'s starts while the bot reads its USDC for that take. So does a take the bot began to look at while a buy order of its own was being placed, even when the order is placed before the bot has decided.',
      // R3-5
      'So before a move, read what each entry keeps in what the running bot says (each look\'s sentence says it: "Kept for rebuy: ..."; a dry run is for a stopped bot)',
      // R3-8
      'moving the `since` of the first, or removing it, can change what the second keeps, while moving the `since` of the second, or removing it, leaves what the first keeps as it is.'
    ]) assert.ok(text.includes(s), s);
    for (const gone of [/run a dry run to see what each entry keeps/, /what the other keeps changes too/]) assert.doesNotMatch(text, gone);
    // R3-4
    assert.ok(flat(sectionOf(ex, '## Dry run')).includes('the sale whose USDC a start made now would wait for (and until when)'));
    assert.doesNotMatch(flat(sectionOf(ex, '## Dry run')), /each sale whose USDC is on its way/);
    // R3-5, on Cloudflare
    const cf = flat(await read('cloudflare/README.md'));
    assert.ok(cf.includes('a dry run is for a stopped bot'));
    assert.doesNotMatch(cf, /run a dry run where it runs now/);
  });
});
