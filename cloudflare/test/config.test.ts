/**
 * scripts/config.ts: bots.json as npm run check-config and npm run deploy read
 * it. Missing or not JSON: refused, with what to do. Usable: each bot in
 * words, the secrets it needs, a warning for a mainnet bot on the public Base
 * RPC, and its minified text for the BOTS_CONFIG secret, within 5 KB. With
 * entries that track SOUL's price: their words, the lowest price a tracked
 * bid lists at, and the optional Worker-wide keys of the sources it reads.
 * With rebuy: what it keeps for which bids, after the sizing words; an
 * entry no new sale adds to, and one whose since is still to come, each on
 * its own line; entries that buy the same token, after the orders; and a
 * rebuy that does not fit the config, refused.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readBotsFile, SECRET_MAX_BYTES } from '../scripts/config.js';

test('bots.json: missing, not JSON, a bad config, too large for a secret, or usable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bots-json-'));
  try {
    const f = join(dir, 'bots.json');
    let r = readBotsFile(f);
    assert.equal(r.ok, false);
    assert.match(r.lines[0]!, /missing.*cp bots\.example\.json bots\.json/);
    writeFileSync(f, '{"market": ');
    r = readBotsFile(f);
    assert.equal(r.ok, false);
    assert.match(r.lines[0]!, /not JSON/);
    writeFileSync(f, JSON.stringify({ market: { network: 'mainnet', offers: [{ symbol: 'TAZ', total: '30', min: '1', max: '5' }] } }));
    r = readBotsFile(f);
    assert.equal(r.ok, false);
    assert.match(r.lines.join('\n'), /market: cannot be used: .*"price", a "follow" or a "track"/);
    const market = { network: 'mainnet', offers: [{ symbol: 'TAZ', total: '30', min: '1', max: '5', price: '1.08' }], take: { symbol: 'RA', amount: '1', maxPrice: '2.10', everyS: 600 } };
    writeFileSync(f, JSON.stringify({ market }, null, 2));
    r = readBotsFile(f);
    assert.equal(r.ok, true, r.lines.join('\n'));
    assert.match(r.lines.join('\n'), /keeps listed: sell 30 TAZ \(1 to 5 per trade\) at 1\.08 USDC/);
    assert.match(r.lines.join('\n'), /every 600 s: buy up to 1 RA at most 2\.10 USDC/);
    assert.match(r.lines.join('\n'), /baseRpc: none; on mainnet give it a Base RPC of your own/);
    assert.match(r.lines.join('\n'), /secrets: MARKET_PHA_KEY, MARKET_BASE_KEY; MARKET_API_KEY \(needed on mainnet\)/);
    assert.equal(r.minified, JSON.stringify({ market }), 'the secret\'s value: the same JSON, minified');
    writeFileSync(f, JSON.stringify({ market: { ...market, baseRpc: 'https://base-mainnet.example/v2/abc' } }));
    assert.doesNotMatch(readBotsFile(f).lines.join('\n'), /baseRpc: none/);
    assert.doesNotMatch(r.lines.join('\n'), /sizeFromBalances|lists at most/, 'nothing new is said of a bot without the option');
    // With sizeFromBalances: said first, and each offer's total is named as the most it lists.
    writeFileSync(f, JSON.stringify({ market: { ...market, sizeFromBalances: true, sizeEveryS: 900, holdBack: { USDC: '20' } } }));
    r = readBotsFile(f);
    assert.equal(r.ok, true, r.lines.join('\n'));
    assert.equal(r.lines[1], '  sizes its offers from the balances, looking every 900 s: each offer lists what the bot holds (a buy offer: what its USDC covers), at most its total; it holds back 20 USDC');
    assert.equal(r.lines[2], '  lists at most: sell 30 TAZ (1 to 5 per trade) at 1.08 USDC');
    assert.doesNotMatch(r.lines.join('\n'), /keeps listed/);
    // The two other keys without the switch: accepted (the switch alone turns it off), and said to do nothing.
    writeFileSync(f, JSON.stringify({ market: { ...market, sizeEveryS: 900 } }));
    r = readBotsFile(f);
    assert.equal(r.ok, true, r.lines.join('\n'));
    assert.equal(r.lines[1], '  sizeEveryS and holdBack do nothing here: sizeFromBalances is not true');
    assert.match(r.lines.join('\n'), /keeps listed: sell 30 TAZ/);
    // A KCAL sale with the option says what it holds back, or the config is refused before any deploy.
    writeFileSync(f, JSON.stringify({ market: { network: 'mainnet', offers: [{ symbol: 'KCAL', total: '100', min: '10', max: '100', price: '0.50' }], sizeFromBalances: true } }));
    r = readBotsFile(f);
    assert.equal(r.ok, false);
    assert.match(r.lines.join('\n'), /market: cannot be used: .*offers\[0\] sells KCAL with sizeFromBalances on: say in holdBack\.KCAL/);
    const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`bot-${i}`, market]));
    writeFileSync(f, JSON.stringify(many));
    r = readBotsFile(f);
    assert.equal(r.ok, false);
    assert.equal(r.minified, null);
    assert.match(r.lines.at(-1)!, new RegExp(`a Worker secret holds at most ${SECRET_MAX_BYTES}`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bots.json with entries that track SOUL\'s price: their words, the lowest price a tracked bid lists at, and the Worker-wide price keys among the secrets (optional)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bots-json-'));
  try {
    const f = join(dir, 'bots.json');
    const sell = { symbol: 'SOUL', total: '200000', min: '1000', max: '50000', track: { source: 'average', marginPct: 4, limitPrice: '0.0025' } };
    const bid = { symbol: 'SOUL', total: '200000', min: '350', max: '50000', track: { source: ['kucoin', 'gate', 'coingecko'], marginPct: 3, limitPrice: '0.0032' } };
    const market = { network: 'mainnet', baseRpc: 'https://base-mainnet.example/v2/abc', offers: [sell], bids: [bid] };
    writeFileSync(f, JSON.stringify({ market }));
    let r = readBotsFile(f);
    assert.equal(r.ok, true, r.lines.join('\n'));
    assert.deepEqual(r.lines, [
      'market (mainnet):',
      '  keeps listed: sell 200000 SOUL (1000 to 50000 per trade) tracking the average of SOUL on coinpaprika, coinmarketcap, coingecko, kucoin and gate +4%, never below 0.0025 USDC',
      '  keeps listed: buy 200000 SOUL (350 to 50000 per trade) tracking the average of SOUL on kucoin, gate and coingecko -3%, never above 0.0032 USDC',
      // 1 USDC for 350 SOUL: 0.002857..., rounded up to a price the bid can list at.
      '    as a bid it lists down to 0.002858 USDC: at a lower price its smallest trade (350 SOUL) is worth under 1 USDC, the least one trade may be, and it is not listed then',
      '  secrets: MARKET_PHA_KEY, MARKET_BASE_KEY; MARKET_API_KEY (needed on mainnet); MARKET_STORE_KEY (optional); COINMARKETCAP_KEY and COINGECKO_KEY (optional, one each for the whole Worker)'
    ]);
    assert.equal(r.minified, JSON.stringify({ market }));
    // Only the exchanges, which take no key: no price key is named. One aggregator that takes one: that one alone.
    writeFileSync(f, JSON.stringify({ market: { ...market, offers: [{ ...sell, track: { ...sell.track, source: ['kucoin', 'gate'] } }], bids: [] } }));
    r = readBotsFile(f);
    assert.equal(r.ok, true, r.lines.join('\n'));
    assert.equal(r.lines.at(-1), '  secrets: MARKET_PHA_KEY, MARKET_BASE_KEY; MARKET_API_KEY (needed on mainnet); MARKET_STORE_KEY (optional)');
    assert.doesNotMatch(r.lines.join('\n'), /as a bid/, 'a tracked sell has no lowest price to say');
    writeFileSync(f, JSON.stringify({ market: { ...market, offers: [], bids: [{ ...bid, min: '1000', track: { ...bid.track, source: 'coingecko' } }] } }));
    r = readBotsFile(f);
    assert.equal(r.ok, true, r.lines.join('\n'));
    assert.match(r.lines.join('\n'), /^ {4}as a bid it lists down to 0\.001 USDC: at a lower price its smallest trade \(1000 SOUL\) is worth under 1 USDC/m);
    assert.match(r.lines.at(-1)!, /; COINGECKO_KEY \(optional, one for the whole Worker\)$/);
    // A tracked entry with a fault is refused before any deploy, as the Worker would refuse it.
    writeFileSync(f, JSON.stringify({ market: { ...market, offers: [{ ...sell, track: { ...sell.track, source: 'cmc' } }] } }));
    r = readBotsFile(f);
    assert.equal(r.ok, false);
    assert.match(r.lines.join('\n'), /market: cannot be used: .*offers\[0\]\.track\.source "cmc" is written "coinmarketcap"\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bots.json with rebuy: the sizing words say what it keeps for which bids, an entry no new sale adds to is said on its own line, and a rebuy that does not fit the config is refused before any deploy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bots-json-'));
  try {
    const f = join(dir, 'bots.json');
    const since = '2026-12-07T00:00:00Z';
    const SIZING = '  sizes its offers from the balances, looking every 900 s: each offer lists what the bot holds (a buy offer: what its USDC covers), at most its total; it holds back 2 SOUL';
    const sell = { symbol: 'SOUL', total: '200000', min: '1000', max: '50000', price: '0.003' };
    const bid = (symbol: string, price: string) => ({ symbol, total: '1000', min: '10', max: '500', price });
    const market = {
      network: 'mainnet', baseRpc: 'https://base-mainnet.example/v2/abc', sizeFromBalances: true, sizeEveryS: 900, holdBack: { SOUL: '2' },
      offers: [sell], bids: [{ symbol: 'SOUL', total: '200000', min: '1000', max: '50000', price: '0.0028' }],
      rebuy: { SOUL: { buy: { SOUL: 100 }, since } }
    };
    writeFileSync(f, JSON.stringify({ market }));
    let r = readBotsFile(f);
    assert.equal(r.ok, true, r.lines.join('\n'));
    assert.equal(r.lines[1], `${SIZING}; it keeps the USDC of its SOUL sales to buy SOUL (rebuy)`);
    assert.equal(r.lines[2], '  lists at most: sell 200000 SOUL (1000 to 50000 per trade) at 0.003 USDC');
    assert.doesNotMatch(r.lines.join('\n'), /rebuy\.SOUL/, 'the config sells SOUL: no warning');
    assert.equal(r.minified, JSON.stringify({ market }));
    // The owner's other two: SOUL sales half to RA and half to C; C sales, which this config does not sell, a quarter to
    // each of four tokens, KCAL among them through a buy order alone. The C entry is said on its own line.
    const bids = [bid('C', '0.98'), bid('RA', '0.95'), market.bids[0]];
    const kcal = { symbol: 'KCAL', amount: '100', maxPrice: '0.60', everyS: 600 };
    const split = { ...market, bids, take: kcal, rebuy: { SOUL: { buy: { RA: 50, C: 50 }, since }, C: { buy: { C: 25, RA: 25, SOUL: 25, KCAL: 25 }, since } } };
    writeFileSync(f, JSON.stringify({ market: split }));
    r = readBotsFile(f);
    assert.equal(r.ok, true, r.lines.join('\n'));
    assert.equal(r.lines[1], `${SIZING}; it keeps 50% of the USDC of its SOUL sales to buy RA and 50% to buy C, and 25% of the USDC of its C sales to buy C, 25% to buy RA, 25% to buy SOUL and 25% to buy KCAL (rebuy)`);
    assert.equal(r.lines[2], '  rebuy.C: the config sells no C (no entry in offers and no sell order in take), so no new sale adds to it; what it kept from earlier sales is still kept to buy C, RA, SOUL and KCAL.');
    assert.equal(r.lines[3], '  lists at most: sell 200000 SOUL (1000 to 50000 per trade) at 0.003 USDC');
    assert.match(r.lines.join('\n'), /every 600 s: buy up to 100 KCAL at most 0\.60 USDC/);
    // A sell order of C sells C: no warning.
    writeFileSync(f, JSON.stringify({ market: { ...split, take: [kcal, { symbol: 'C', amount: '50', minPrice: '1.02', everyS: 600 }] } }));
    r = readBotsFile(f);
    assert.equal(r.ok, true, r.lines.join('\n'));
    assert.doesNotMatch(r.lines.join('\n'), /rebuy\.C/);
    // Under 100%: the rest is shared by every bid.
    writeFileSync(f, JSON.stringify({ market: { ...market, rebuy: { SOUL: { buy: { SOUL: 60 }, since } } } }));
    r = readBotsFile(f);
    assert.equal(r.ok, true, r.lines.join('\n'));
    assert.equal(r.lines[1], `${SIZING}; it keeps 60% of the USDC of its SOUL sales to buy SOUL (rebuy)`);
    // Refused before any deploy, as the Worker refuses them: rebuy without sizeFromBalances, and a token it keeps USDC to
    // buy that has no bid and no buy order.
    writeFileSync(f, JSON.stringify({ market: { ...market, sizeFromBalances: false } }));
    r = readBotsFile(f);
    assert.equal(r.ok, false);
    assert.match(r.lines.join('\n'), /market: cannot be used: .*rebuy needs "sizeFromBalances": true: without it every bid lists its total whatever the USDC, so no sale's USDC can be kept\./);
    writeFileSync(f, JSON.stringify({ market: { ...market, rebuy: { SOUL: { buy: { RA: 100 }, since } } } }));
    r = readBotsFile(f);
    assert.equal(r.ok, false);
    assert.match(r.lines.join('\n'), /market: cannot be used: .*rebuy\.SOUL\.buy names RA, but the config has no bid and no buy order for RA \(bids, or take with maxPrice\): its USDC would be kept for nothing\./);
    // A buy order alone is enough.
    writeFileSync(f, JSON.stringify({ market: { ...market, take: { symbol: 'RA', amount: '10', maxPrice: '0.99', everyS: 600 }, rebuy: { SOUL: { buy: { RA: 100 }, since } } } }));
    r = readBotsFile(f);
    assert.equal(r.ok, true, r.lines.join('\n'));
    assert.equal(r.lines[1], `${SIZING}; it keeps the USDC of its SOUL sales to buy RA (rebuy)`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bots.json with rebuy: an entry whose since is still to come is said on its own line, with its time; at its since, nothing is said of it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bots-json-'));
  try {
    const f = join(dir, 'bots.json');
    const since = '2026-12-08T00:00:00Z';
    const market = {
      network: 'mainnet', baseRpc: 'https://base-mainnet.example/v2/abc', sizeFromBalances: true, sizeEveryS: 900, holdBack: { SOUL: '2' },
      offers: [{ symbol: 'SOUL', total: '200000', min: '1000', max: '50000', price: '0.003' }], bids: [{ symbol: 'SOUL', total: '200000', min: '1000', max: '50000', price: '0.0028' }],
      rebuy: { SOUL: { buy: { SOUL: 100 }, since } }
    };
    writeFileSync(f, JSON.stringify({ market }));
    const WARN = '  rebuy.SOUL: its since (2026-12-08T00:00:00Z) is still to come: no SOUL sale counts before it.';
    let r = readBotsFile(f, Date.parse(since) - 1);
    assert.equal(r.ok, true, r.lines.join('\n'));
    assert.match(r.lines[1]!, /; it keeps the USDC of its SOUL sales to buy SOUL \(rebuy\)$/);
    assert.equal(r.lines[2], WARN);
    assert.equal(r.lines[3], '  lists at most: sell 200000 SOUL (1000 to 50000 per trade) at 0.003 USDC');
    r = readBotsFile(f, Date.parse(since));
    assert.equal(r.ok, true);
    assert.doesNotMatch(r.lines.join('\n'), /rebuy\.SOUL/);
    // Without a time: the machine's own (a since in 2099 is still to come).
    writeFileSync(f, JSON.stringify({ market: { ...market, rebuy: { SOUL: { buy: { SOUL: 100 }, since: '2099-01-01T00:00:00Z' } } } }));
    assert.ok(readBotsFile(f).lines.includes('  rebuy.SOUL: its since (2099-01-01T00:00:00Z) is still to come: no SOUL sale counts before it.'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bots.json with rebuy: entries that keep USDC to buy the same token are said after the orders, with the order a buy of it is charged to them in; one entry, or entries that buy other tokens, say nothing of it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bots-json-'));
  try {
    const f = join(dir, 'bots.json');
    const since = '2026-12-07T00:00:00Z';
    const bid = (symbol: string, price: string) => ({ symbol, total: '1000', min: '10', max: '500', price });
    // The owner's split: SOUL sales half to RA and half to C; C sales a quarter to each of C, RA, SOUL and KCAL.
    const market = {
      network: 'mainnet', baseRpc: 'https://base-mainnet.example/v2/abc', sizeFromBalances: true, sizeEveryS: 900, holdBack: { SOUL: '2' },
      offers: [{ symbol: 'SOUL', total: '200000', min: '1000', max: '50000', price: '0.003' }],
      bids: [bid('C', '0.98'), bid('RA', '0.95'), { symbol: 'SOUL', total: '200000', min: '1000', max: '50000', price: '0.0028' }],
      take: { symbol: 'KCAL', amount: '100', maxPrice: '0.60', everyS: 600 },
      rebuy: { SOUL: { buy: { RA: 50, C: 50 }, since }, C: { buy: { C: 25, RA: 25, SOUL: 25, KCAL: 25 }, since } }
    };
    writeFileSync(f, JSON.stringify({ market }));
    let r = readBotsFile(f, Date.parse(since));
    assert.equal(r.ok, true, r.lines.join('\n'));
    const order = r.lines.indexOf('  every 600 s: buy up to 100 KCAL at most 0.60 USDC');
    assert.ok(order > 0, r.lines.join('\n'));
    assert.equal(r.lines[order + 1], '  rebuy: the entries SOUL and C both keep USDC to buy RA and C. A buy of RA or C is charged to them in the order of rebuy, SOUL first. So moving the since of SOUL, or removing it, can change what C keeps, while moving the since of C, or removing it, leaves what SOUL keeps as it is. Changing their order can change what both keep. To start them again from 0, move the since of both together, and compare a dry run before and after.');
    assert.equal(r.lines.filter((l) => l.startsWith('  rebuy: ')).length, 1);
    // The order of rebuy is the order the config writes its entries in: C first.
    writeFileSync(f, JSON.stringify({ market: { ...market, rebuy: { C: market.rebuy.C, SOUL: market.rebuy.SOUL } } }));
    r = readBotsFile(f, Date.parse(since));
    assert.equal(r.ok, true, r.lines.join('\n'));
    assert.ok(r.lines.includes('  rebuy: the entries C and SOUL both keep USDC to buy C and RA. A buy of C or RA is charged to them in the order of rebuy, C first. So moving the since of C, or removing it, can change what SOUL keeps, while moving the since of SOUL, or removing it, leaves what C keeps as it is. Changing their order can change what both keep. To start them again from 0, move the since of both together, and compare a dry run before and after.'), r.lines.join('\n'));
    // One entry, or two that buy other tokens: nothing of it.
    for (const rebuy of [{ SOUL: market.rebuy.SOUL }, { SOUL: { buy: { RA: 100 }, since }, C: { buy: { C: 50, KCAL: 50 }, since } }]) {
      writeFileSync(f, JSON.stringify({ market: { ...market, rebuy } }));
      r = readBotsFile(f, Date.parse(since));
      assert.equal(r.ok, true, r.lines.join('\n'));
      assert.ok(!r.lines.some((l) => l.startsWith('  rebuy: ')), r.lines.join('\n'));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
