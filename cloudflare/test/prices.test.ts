/**
 * src/prices.ts on its own: what a call for new prices may say, which of the
 * given prices still count with another bots.json, and the forms and rules
 * README.md gives for the call. How the fleet keeps them and hands them to a
 * running session: fleet.test.ts ("new prices by a call").
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseHostedConfig, type HostedBotConfig } from '../../examples/seller-bot.js';
import { givePrices, keptPrices, priceMoves, priceRows, standing, withPrices, PricesRefused, type GivenPrice } from '../src/prices.js';

const AT = Date.parse('2026-12-28T15:00:00Z');
const range = (min: string, max: string) => ({ priceRange: { min, max } });
const C = { symbol: 'C', total: '100', min: '5', max: '100', price: '1.05', ...range('1.00', '1.20') };
const RA = { symbol: 'RA', total: '100', min: '5', max: '100', price: '2.00', ...range('1.50', '2.50') };
const TAZ = { symbol: 'TAZ', total: '100', min: '5', max: '100', price: '1.10' };
const C_BID = { ...C, price: '0.97', ...range('0.80', '1.10') };
const config = (o: Record<string, unknown> = {}): HostedBotConfig => parseHostedConfig({ network: 'devnet', offers: [C, RA, TAZ], bids: [C_BID], ...o }, { apiKey: false });
const inShort = (cfg: HostedBotConfig, given: readonly GivenPrice[]) => priceRows(cfg, given).map((r) => `${r.entry} ${r.price} ${r.from}`);

/** The refusal of a call, by its status; it throws, so nothing of it counts. */
function refused(body: unknown, cfg: HostedBotConfig, status: 400 | 409, why: RegExp, given: readonly GivenPrice[] = []): void {
  const before = JSON.stringify(given);
  assert.throws(() => givePrices(body, cfg, given, AT), (e: unknown) => {
    assert.ok(e instanceof PricesRefused, String(e));
    assert.equal(e.status, status, e.message);
    assert.match(e.message, why);
    return true;
  });
  assert.equal(JSON.stringify(given), before);
}

describe('givePrices: what a call may say', () => {
  test('the named entries get their prices, the others keep theirs, null gives bots.json\'s back, and the config itself is never changed', () => {
    const cfg = config();
    const was = JSON.stringify(cfg);
    const one = givePrices({ offers: { C: '1.08' } }, cfg, [], AT);
    assert.deepEqual(one, [{ side: 'sell', symbol: 'C', n: 0, price: '1.08', at: AT }]);
    const two = givePrices({ offers: { RA: '2.10' }, bids: { C: '1.00' } }, cfg, one, AT + 1_000);
    assert.deepEqual(inShort(cfg, two), ['sell C 1.08 call', 'sell RA 2.10 call', 'sell TAZ 1.10 bots.json', 'buy C 1.00 call']);
    assert.deepEqual(withPrices(cfg, two).offers.map((w) => w.price), ['1.08', '2.10', '1.10', '1.00']);
    assert.deepEqual(priceMoves(cfg, one, two), ['sell RA from 2.00 to 2.10', 'buy C from 0.97 to 1.00']);
    const back = givePrices({ offers: { C: null, TAZ: null } }, cfg, two, AT + 2_000);
    assert.deepEqual(inShort(cfg, back), ['sell C 1.05 bots.json', 'sell RA 2.10 call', 'sell TAZ 1.10 bots.json', 'buy C 1.00 call'], 'null is good for an entry without a range too');
    assert.deepEqual(priceMoves(cfg, two, givePrices({ offers: { C: '1.0800' } }, cfg, two, AT)), [], 'the same price in other words is no other price');
    assert.equal(withPrices(cfg, []), cfg);
    assert.equal(JSON.stringify(cfg), was);
  });

  test('the ends of a range count as inside it; one step outside is refused', () => {
    const cfg = config({ bids: [] });
    for (const p of ['1.00', '1.20', '1.000000', '01.2']) assert.equal(givePrices({ offers: { C: p } }, cfg, [], AT).length, 1, p);
    for (const p of ['0.999999', '1.200001', '0.000001', '100000']) refused({ offers: { C: p } }, cfg, 409, /is outside its priceRange in bots\.json \(1\.00 to 1\.20\)/);
  });

  test('a body in another form is a 400: nothing but offers and bids, by token, with prices as text', () => {
    const cfg = config();
    for (const body of [undefined, null, 'C=1.08', 5, true, [], [{ offers: { C: '1.08' } }]]) refused(body, cfg, 400, /body names the new prices, as JSON/);
    for (const key of ['take', 'total', 'network', 'baseRpc', 'keys', 'holdBack', '__proto__', 'constructor']) {
      refused(JSON.parse(`{"offers": {"C": "1.08"}, "${key}": {"C": "1.08"}}`), cfg, 400, /unknown key .*\(allowed: offers, bids\)\. A call changes prices only/);
    }
    for (const v of [1.08, true, {}, { price: '1.08' }, '', ' 1.08', '1,08', '-1.08', '+1.08', '1e0', '0', '1.0800001', 'x'.repeat(5_000)]) {
      refused({ offers: { C: v } }, cfg, 400, /^The new price of sell C/);
    }
    refused({ offers: { ['T'.repeat(5_000)]: '1.08' } }, cfg, 409, /^bots\.json has no entry to sell "T{40}…" for this bot/);
    for (const symbol of ['c', 'USDC', '__proto__', 'toString']) refused(JSON.parse(`{"offers": {"${symbol}": "1.08"}}`), cfg, 409, /no entry to sell/);
  });

  test('a bid at or above the bot\'s own sell is refused, with the prices that count then; both moved in one call pass', () => {
    const cfg = config();
    refused({ bids: { C: '1.05' } }, cfg, 409, /The bot's bid for C at 1\.05 would stand at or above its own sell at 1\.05\. When both move, give both in one call\./);
    refused({ offers: { C: '1.01' } }, cfg, 409, /bid for C at 1\.02 would stand at or above its own sell at 1\.01/, givePrices({ bids: { C: '1.02' } }, cfg, [], AT));
    // Taking a given price back can bring the two together as well.
    refused({ offers: { C: null } }, cfg, 409, /bid for C at 1\.08 would stand at or above its own sell at 1\.05/, givePrices({ offers: { C: '1.15' }, bids: { C: '1.08' } }, cfg, [], AT));
    assert.equal(givePrices({ offers: { C: '1.15' }, bids: { C: '1.08' } }, cfg, [], AT).length, 2);
  });
});

describe('standing: which given prices still count with another bots.json', () => {
  const cfg = config();
  const given = givePrices({ offers: { C: '1.15', RA: '2.10' }, bids: { C: '1.02' } }, cfg, [], AT);
  const kept = keptPrices(cfg, given);
  const left = (now: HostedBotConfig) => standing(kept, now).given.map((g) => `${g.side} ${g.symbol}`);

  test('all of them, while no price in it is another one: the same file, other amounts, an entry more or less, a price in other words', () => {
    for (const now of [cfg, config({ offers: [{ ...C, total: '50', max: '50' }, RA, TAZ] }), config({ offers: [C, RA] }), config({ offers: [C, RA, TAZ, { ...TAZ, symbol: 'KCAL', price: '0.5' }] }), config({ offers: [{ ...C, price: '1.0500' }, RA, TAZ] })]) {
      assert.deepEqual(left(now), ['sell C', 'sell RA', 'buy C']);
      assert.deepEqual(standing(kept, now).gone, []);
    }
    assert.deepEqual(standing(null, cfg), { given: [], gone: [] });
  });

  test('none of them, once any price of the bot is another one, or its network is: each is named, with bots.json\'s price', () => {
    for (const now of [config({ offers: [C, RA, { ...TAZ, price: '1.11' }] }), config({ offers: [{ ...C, price: '1.15' }, RA, TAZ] }), config({ bids: [{ ...C_BID, price: '0.98' }] })]) {
      const s = standing(kept, now);
      assert.deepEqual(s.given, []);
      assert.deepEqual(s.gone.map((g) => g.entry), ['sell C', 'sell RA', 'buy C']);
      assert.ok(s.gone.every((g) => g.why === 'bots.json was deployed with other prices'));
    }
    assert.deepEqual(standing(kept, config({ offers: [C, RA, { ...TAZ, price: '1.11' }] })).gone[0], { entry: 'sell C', price: '1.15', botsJson: '1.05', why: 'bots.json was deployed with other prices' });
    const main = parseHostedConfig({ network: 'mainnet', offers: [C, RA, TAZ], bids: [C_BID] }, { apiKey: true });
    assert.deepEqual(left(main), []);
    assert.match(standing(kept, main).gone[0]!.why, /bots\.json has the bot on mainnet now/);
  });
});

describe('README.md, "New prices by a call"', () => {
  const md = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const at = md.indexOf('\n## New prices by a call\n');
  const section = md.slice(at, md.indexOf('\n## ', at + 5));
  const flat = section.replace(/\s+/g, ' ');

  test('its call and its list are bodies a call takes, with a range as step 1 of the setup writes one', () => {
    assert.ok(at > 0, 'the section is there');
    const setUp = /```json\n(?:(?!```)[\s\S])*?"priceRange"[\s\S]*?```/.exec(md);
    assert.ok(setUp, 'the setup shows a priceRange');
    const { offers } = JSON.parse(`{${setUp[0].replace(/```(?:json)?/g, '')}}`) as { offers: Array<Record<string, unknown>> };
    const cfg = config({ offers: [...offers, RA], bids: [C_BID] });
    const body = JSON.parse(/ -d '(\{.*?\})' "https:\/\/p2p-bots\.<your subdomain>\.workers\.dev\/bots\/market\/prices\?text"/.exec(section)![1]!) as unknown;
    assert.deepEqual(inShort(cfg, givePrices(body, cfg, [], AT)), ['sell C 1.08 call', 'sell RA 2.10 call', 'buy C 1.00 call']);
    const list = JSON.parse(/`(\{"offers": \{"C": \[.*?\]\}\})`/.exec(section)![1]!) as unknown;
    const ladder = config({ offers: [C, { ...C, price: '1.10' }, { ...C, price: '1.15' }] });
    assert.deepEqual(inShort(ladder, givePrices(list, ladder, [], AT)), ['sell C (entry 1 of 3) 1.08 call', 'sell C (entry 2 of 3) 1.12 call', 'sell C (entry 3 of 3) 1.15 bots.json', 'buy C 0.97 bots.json']);
    // The table of the control API names the same call.
    assert.match(md, /\| `POST <url>\/bots\/market\/prices` \| New prices for its entries, at once and with no deploy: the body `\{"offers": \{"C": "1\.08"\}, "bids": \{"C": "1\.00"\}\}`\. Only for entries with a `priceRange`, and only inside it/);
  });

  test('it says what a call cannot do, what a deploy does to a given price, and what a leaked token could do', () => {
    for (const s of [
      '**A call counts whole or not at all.**',
      'A deploy that changes any price of the bot puts all its prices back to those in `bots.json`, and the bot\'s lines say so',
      'Whoever gets hold of the control token can set any price inside them, and trade with the bot at it.',
      '`npm run check-config` names the tokens whose ranges overlap.',
      '`npm run check-config` names a range that reaches such a limit.'
    ]) assert.ok(flat.includes(s), s);
    const all = md.replace(/\s+/g, ' ');
    assert.ok(all.includes('It can change nothing else of what they trade, and never read a key.'));
    assert.doesNotMatch(all, /[Nn]o call (?:to the control API )?can change what a bot trades|neither change what they trade/, 'what was true before this call');
  });
});
