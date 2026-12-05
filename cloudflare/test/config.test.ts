/**
 * scripts/config.ts: bots.json as npm run check-config and npm run deploy read
 * it. Missing or not JSON: refused, with what to do. Usable: each bot in
 * words, the secrets it needs, a warning for a mainnet bot on the public Base
 * RPC, and its minified text for the BOTS_CONFIG secret, within 5 KB. With
 * entries that track SOUL's price: their words, the lowest price a tracked
 * bid lists at, and the optional Worker-wide keys of the sources it reads.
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
    assert.match(r.lines.join('\n'), /secrets: MARKET_PHA_KEY, MARKET_BASE_KEY; MARKET_API_KEY \(recommended\)/);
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
      '  secrets: MARKET_PHA_KEY, MARKET_BASE_KEY; MARKET_API_KEY (recommended); MARKET_STORE_KEY (optional); COINMARKETCAP_KEY and COINGECKO_KEY (optional, one each for the whole Worker)'
    ]);
    assert.equal(r.minified, JSON.stringify({ market }));
    // Only the exchanges, which take no key: no price key is named. One aggregator that takes one: that one alone.
    writeFileSync(f, JSON.stringify({ market: { ...market, offers: [{ ...sell, track: { ...sell.track, source: ['kucoin', 'gate'] } }], bids: [] } }));
    r = readBotsFile(f);
    assert.equal(r.ok, true, r.lines.join('\n'));
    assert.equal(r.lines.at(-1), '  secrets: MARKET_PHA_KEY, MARKET_BASE_KEY; MARKET_API_KEY (recommended); MARKET_STORE_KEY (optional)');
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
