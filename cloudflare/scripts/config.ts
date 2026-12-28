/**
 * bots.json, as npm run check-config and npm run deploy read it: your bots
 * and their configs, a file on your machine only (cloudflare/.gitignore),
 * which npm run deploy uploads as the Worker's BOTS_CONFIG secret. It holds
 * your prices, your limits and, with a Base RPC of your own, that RPC's key:
 * never commit it. bots.example.json is the template.
 */
import { existsSync, readFileSync } from 'node:fs';
import { loadBots, PRICE_KEY_SECRETS } from '../src/fleet.js';
// The runner's own helpers: the lowest price a tracked bid lists at, and the sources a config's entries read, are
// the very ones its dry run and its sessions use.
import { describeOffer, sizingWords, plainAmount, lowestListed, trackedSources } from '../../examples/seller-bot.js';
import { KEYED_SOURCES, type PriceKeys } from '../../examples/soul-price.js';
import { rebuyWarnings, rebuySharedWords } from '../../examples/rebuy.js';
import { crossedPrices } from '../../examples/live-prices.js';
import { P2P_CONFIG, usdcToRaw } from '../../src/index.js';
import { USDC_DECIMALS } from '../../src/pins.js';

/** The largest value a Worker secret holds (5 KB). */
export const SECRET_MAX_BYTES = 5_000;

export interface BotsFile {
  ok: boolean;
  /** What to tell the person, line by line. */
  lines: string[];
  /** The config as the secret's value (minified), when it can be used. */
  minified: string | null;
}

/**
 * Read and check bots.json: each bot's config as the Worker checks it, its
 * offers in words (a bid that tracks a price with the lowest price it lists
 * at; an entry with a priceRange with what a call may set its price to, the
 * tokens of which the ranges of a sell and a bid overlap, and a range that
 * reaches the limit of an own entry on the other side that follows or tracks
 * another price, or of an own order there; with sizeFromBalances, the sizing
 * first, with what rebuy keeps, an entry of rebuy that no new sale adds to,
 * and one whose since is still to come at `now`; after the orders, entries of
 * rebuy that buy the same token), and the secrets it needs (with the
 * Worker-wide keys of the price sources it tracks, which are optional). A bot
 * whose fixed bid stands at or above its own fixed sell of a token cannot be
 * used, as no change to a running bot may bring such prices.
 */
export function readBotsFile(file: string, now: number = Date.now()): BotsFile {
  if (!existsSync(file)) {
    return { ok: false, minified: null, lines: [`${file} is missing. Make it from the template, then add your bots' offers: cp bots.example.json bots.json`] };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    return { ok: false, minified: null, lines: [`bots.json is not JSON: ${e instanceof Error ? e.message : String(e)}`] };
  }
  const bots = loadBots(raw);
  if (bots.error) return { ok: false, minified: null, lines: [bots.error] };
  const lines: string[] = [];
  let ok = true;
  for (const b of bots.list) {
    if (!b.cfg) {
      ok = false;
      lines.push(`${b.name}: cannot be used: ${b.error}`);
      continue;
    }
    const usdc = P2P_CONFIG[b.cfg.network].base.usdcSymbol;
    lines.push(`${b.name} (${b.cfg.network}):`);
    if (b.cfg.offers.length === 0 && b.cfg.take.length === 0) lines.push('  lists and takes nothing: add its offers, bids or orders');
    // With sizeFromBalances an offer's total is the most it lists: said, so that totals written for an earlier balance
    // are seen before the deploy. With rebuy, what it keeps for which bids, an entry no new sale adds to (a token the
    // config sells no more), and an entry whose since is still to come. A rebuy without the option never gets here: the
    // config's own check refuses it, as the Worker does.
    const sized = b.cfg.sizeFromBalances === true;
    if (sized) {
      lines.push(`  ${sizingWords(b.cfg, usdc).replace(/^S/, 's')}`);
      for (const l of rebuyWarnings(b.cfg, now)) lines.push(`  ${l}`);
    } else if (b.cfg.sizeEveryS !== null || Object.keys(b.cfg.holdBack).length > 0) {
      lines.push('  sizeEveryS and holdBack do nothing here: sizeFromBalances is not true');
    }
    const least = plainAmount(P2P_CONFIG[b.cfg.network].base.usdcMin, USDC_DECIMALS);
    for (const w of b.cfg.offers) {
      lines.push(`  ${sized ? 'lists at most' : 'keeps listed'}: ${describeOffer(w, usdc)}${w.priceRange ? ` (a call may set ${w.priceRange.min} to ${w.priceRange.max})` : ''}`);
      // A bid that tracks a price pays less as SOUL falls: under this price its smallest trade is worth too little to list.
      if (w.track && w.side === 'buy') {
        lines.push(`    as a bid it lists down to ${plainAmount(lowestListed(b.cfg.network, w), USDC_DECIMALS)} ${usdc}: at a lower price its smallest trade (${w.min} ${w.symbol}) is worth under ${least} ${usdc}, the least one trade may be, and it is not listed then`);
      }
    }
    // Two prices swapped, or a digit too many: whoever buys from the bot there sells back to it at a profit. A call and
    // the file of a running bot are refused for it, and a deploy trades at once just the same.
    for (const symbol of new Set(b.cfg.offers.map((w) => w.symbol))) {
      const met = crossedPrices(b.cfg.offers, [symbol]);
      if (!met) continue;
      ok = false;
      lines.push(`  cannot be used: its bid for ${symbol} at ${met.bid} stands at or above its own sell at ${met.sell}, so anybody could buy from the bot and sell back to it at a profit, again and again`);
    }
    // What a call may set (POST /bots/<name>/prices), and where that would let whoever makes the calls sell low and buy high.
    const open = b.cfg.offers.filter((w) => w.priceRange);
    if (open.length > 0) lines.push(`  a call may change the prices with a range while the bot runs (POST /bots/${b.name}/prices); a deploy that changes any price here puts this file's prices back, all of them`);
    for (const symbol of new Set(open.map((w) => w.symbol))) {
      const of = (side: 'sell' | 'buy') => open.filter((w) => w.symbol === symbol && w.side === side).map((w) => w.priceRange!);
      const pair = of('sell').flatMap((s) => of('buy').map((d) => [s.min, d.max] as const)).find(([min, max]) => usdcToRaw(max) >= usdcToRaw(min));
      if (pair) lines.push(`    ${symbol}: calls may bid up to ${pair[1]} and sell from ${pair[0]} ${usdc}: whoever got hold of the control token could have the bot sell low, then buy back high, again and again. Ranges that do not overlap rule that out`);
    }
    // The bot's other side at a price no call sets, up to its limit, so a range that keeps clear of that never meets it.
    // What an entry that follows the reference price stands at the bot does not know, and a call is not compared with it
    // (prices.ts). One that tracks SOUL's price is not listed while it would meet a fixed one (pricesNow), but the next
    // call brings it back: sold low, then bought back high. An order of the bot's own (take) buys or sells back the same.
    const drain = 'whoever got hold of the control token could have the bot sell low, then buy back high, again and again';
    const others = [
      ...b.cfg.offers.flatMap((o) => {
        const own = o.side === 'sell' ? 'sell' : 'bid', to = o.side === 'sell' ? 'down to' : 'up to';
        if (o.follow) return [{ ...o, limit: o.follow.limitPrice, is: `own ${own} that follows the reference price may go ${to}`, so: 'a call is not compared with it, so the bot could buy at more than it sells for' }];
        return o.track ? [{ ...o, limit: o.track.limitPrice, is: `own ${own} that tracks SOUL's price may go ${to}`, so: `the two are never listed where they would meet, but with one call after the other ${drain}` }] : [];
      }),
      ...b.cfg.take.map((t) => ({ ...t, is: `own order ${t.side}s at ${t.side === 'buy' ? 'up to' : 'no less than'}`, so: drain }))
    ];
    for (const w of open) {
      const bid = w.side === 'buy', reach = bid ? w.priceRange!.max : w.priceRange!.min;
      for (const o of others) {
        if (o.symbol !== w.symbol || o.side === w.side) continue;
        if (bid ? usdcToRaw(reach) < usdcToRaw(o.limit) : usdcToRaw(reach) > usdcToRaw(o.limit)) continue;
        lines.push(`    ${w.symbol}: calls may ${bid ? 'bid up to' : 'sell from'} ${reach} ${usdc}, and the bot's ${o.is} ${o.limit}: ${o.so}. A range that stays ${bid ? 'under' : 'over'} ${o.limit} rules that out`);
      }
    }
    for (const t of b.cfg.take) lines.push(`  every ${t.everyS} s: ${t.side} up to ${t.amount} ${t.symbol} at ${t.side === 'buy' ? 'most' : 'least'} ${t.limit} ${usdc}`);
    // With rebuy: entries that buy the same token, whose past buys a change of one charges to the other again.
    if (sized) for (const l of rebuySharedWords(b.cfg.rebuy ?? {}, usdc)) lines.push(`  rebuy: ${l}`);
    if (b.cfg.network === 'mainnet' && !b.cfg.baseRpc) lines.push('  baseRpc: none; on mainnet give it a Base RPC of your own (Cloudflare\'s addresses are shared, and the public RPC limits each address)');
    const apiKey = b.cfg.offers.some((w) => w.mode === 'instant') ? `${b.prefix}_API_KEY (needed: it lists an instant offer)` : `${b.prefix}_API_KEY (${b.cfg.network === 'mainnet' ? 'needed on mainnet' : 'recommended'})`;
    // The keys of the price sources it tracks that take one: secrets of the whole Worker, one each, which every bot shares.
    const priceKeys = trackedSources(b.cfg.offers).filter((s) => KEYED_SOURCES.has(s)).map((s) => PRICE_KEY_SECRETS[s as keyof PriceKeys]);
    const shared = priceKeys.length ? `; ${priceKeys.join(' and ')} (optional, ${priceKeys.length > 1 ? 'one each' : 'one'} for the whole Worker)` : '';
    lines.push(`  secrets: ${b.prefix}_PHA_KEY, ${b.prefix}_BASE_KEY; ${apiKey}; ${b.prefix}_STORE_KEY (optional)${shared}`);
  }
  const minified = JSON.stringify(raw);
  const size = Buffer.byteLength(minified, 'utf8');
  if (size > SECRET_MAX_BYTES) {
    ok = false;
    lines.push(`bots.json is ${size} bytes once minified; a Worker secret holds at most ${SECRET_MAX_BYTES}.`);
  }
  return { ok, lines, minified: ok ? minified : null };
}
