/**
 * New prices for a running bot (seller-bot.ts), with no restart: what the
 * runner, its config file and a host share of it.
 *
 *   - An offer whose entry has another price now is repriced in place
 *     (seller-bot.ts, repriceStep): the same offer, with what is left of it.
 *   - `priceRange` of an entry with a fixed price: the range its price stays
 *     in, whoever gives it (parsePriceRange). On a computer it catches a
 *     typing error in the config file; a host lets a price come from outside
 *     its config only within it (cloudflare/src/prices.ts).
 *   - A take at a price the offer had before, worse for the bot than its
 *     price now, is accepted only when it was made before the bot began to
 *     ask for more than that, or to pay less (replacedPrice).
 *   - Prices at which the bot's own bid would meet its own sell
 *     (crossedPrices): no change to a running bot may bring them.
 *   - The config file of a running bot, read again while it runs
 *     (liveConfigFile), and what of a config only a start takes up
 *     (restartOnlyChanges).
 *
 * This module imports nothing of seller-bot.ts but types.
 */
import { SafetyError, usdcToRaw, type LocalOffer, type Trade } from '../src/index.js';
import type { BotConfig, BotOffer, HostedBotConfig } from './seller-bot.js';

// ── The range an entry's price stays in ──────────────────────────────────────

/** The lowest and the highest price of an entry with a fixed price: USDC per whole token (decimal text). */
export interface PriceRange { min: string; max: string }

const configError = (text: string) => new SafetyError('BAD_CONFIG', text);

/** A price as the kit reads it (raw USDC per whole token), or a config error that names where it stands. */
function priceRaw(v: unknown, where: string): bigint {
  if (typeof v !== 'string' || !v.trim()) throw configError(`${where} is a price in USDC, as text.`);
  try {
    return usdcToRaw(v, 'The price');
  } catch (e) {
    throw configError(`${where}: ${e instanceof SafetyError ? e.detail : 'not a price.'}`);
  }
}

/**
 * An entry's `priceRange`, checked: two prices, `min` not above `max`, and
 * the entry's own `price` between them. `refused` says why the kit would
 * refuse the entry at a price (check 7), or null: both ends must pass, so
 * that every price inside the range can be listed.
 */
export function parsePriceRange(v: unknown, price: string, where: string, refused: (raw: bigint) => string | null): PriceRange {
  const at = `${where}.priceRange`;
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw configError(`${at} is an object such as {"min": "0.95", "max": "1.20"}: the lowest and the highest price this entry may get while the bot runs.`);
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== 'min' && k !== 'max') throw configError(`${at} has an unknown key "${k}" (allowed: min, max).`);
  const min = priceRaw(o.min, `${at}.min`), max = priceRaw(o.max, `${at}.max`), own = priceRaw(price, `${where}.price`);
  if (min > max) throw configError(`${at}: its min is above its max.`);
  if (own < min || own > max) throw configError(`${where}: its price ${price} is outside its priceRange (${String(o.min)} to ${String(o.max)}).`);
  for (const [k, raw] of [['min', min], ['max', max]] as const) {
    const why = refused(raw);
    if (why) throw configError(`${at}.${k}: ${why}`);
  }
  return { min: o.min as string, max: o.max as string };
}

/** Whether a price (raw USDC per whole token) is inside a range, its ends included. */
export const inRange = (raw: bigint, r: PriceRange): boolean => raw >= usdcToRaw(r.min) && raw <= usdcToRaw(r.max);

/**
 * The first token (of `symbols`, when given) of which the highest bid of the
 * entries stands at or above their lowest sell, or null: whoever buys from
 * the bot there sells back to it at a profit, again and again. By their
 * fixed prices: what an entry that tracks or follows another price stands at
 * is not in a config.
 */
export function crossedPrices(offers: ReadonlyArray<Pick<BotOffer, 'side' | 'symbol' | 'price'>>, symbols: Iterable<string> = new Set(offers.map((w) => w.symbol))): { symbol: string; bid: string; sell: string } | null {
  for (const symbol of symbols) {
    const best = (side: BotOffer['side']): string | null => offers.reduce<string | null>((had, w) => {
      if (w.symbol !== symbol || w.side !== side || w.price === undefined) return had;
      return had === null || (side === 'buy' ? usdcToRaw(w.price) > usdcToRaw(had) : usdcToRaw(w.price) < usdcToRaw(had)) ? w.price : had;
    }, null);
    const bid = best('buy'), sell = best('sell');
    if (bid !== null && sell !== null && usdcToRaw(bid) >= usdcToRaw(sell)) return { symbol, bid, sell };
  }
  return null;
}

// ── A take at a price the offer had before ───────────────────────────────────

/** How far the board's clock and this one may be apart, for a take made right before a price change (ms). */
export const PRICE_CLOCK_MS = 30_000;
/** The board cancels a take nobody answered after this long (ms): no later one can come from before the change. */
const TAKE_LIFE_MS = 120_000;

/**
 * Why a take on one of the bot's offers with a fixed price waits, or null.
 *
 * The kit's own rule allows a take at any price its offer ever had (checks
 * 14 and 15), as a take made just before a price change is good at the old
 * price. This rule adds when. A take at an earlier price that is no worse for
 * the bot than its price now always passes: its taker agreed to it, and the
 * bot asks for less now. For one that is worse, what counts is since when the
 * bot has asked for more than that (on a bid: paid less), through all its
 * later prices: a take made before then passes, as the board dates it
 * (PRICE_CLOCK_MS: how far the two clocks may be apart), and only while such
 * a take can still wait for its answer (TAKE_LIFE_MS), which holds whatever
 * the board says. So a take is never accepted only because the offer once had
 * its price.
 *
 * The time of a price is the bot's own record of it, written before the board
 * is asked: of a change the board did not take, or not yet, the bot's new
 * price counts all the same. `newAtStart` is the time of a price the bot
 * found new as it started (ms): that one counts from then to the second, as
 * it was new before. An offer that follows the reference price is the kit's
 * own rule alone.
 */
export function replacedPrice(t: Pick<Trade, 'price' | 'createdAt'>, offer: Pick<LocalOffer, 'side' | 'price' | 'priceHistory' | 'follow'>, now: number, newAtStart?: number): { price: bigint; at: number } | null {
  const history = offer.priceHistory ?? [];
  // One that never had another price has nothing to be judged by here.
  if (offer.follow || history.length < 2) return null;
  const price = BigInt(t.price);
  /** Whether the bot is better off at `p` than at the take's price. */
  const better = (p: string): boolean => (offer.side === 'sell' ? BigInt(p) > price : BigInt(p) < price);
  // A price that is none of the offer's is refused by the kit itself.
  if (!history.some((h) => BigInt(h.price) === price)) return null;
  // The first of its later prices since when each has been better for the bot; none while its price now is not.
  const next = history[history.map((h) => better(h.price)).lastIndexOf(false) + 1];
  if (!next) return null;
  const until = next.at + (next.at === newAtStart ? 0 : PRICE_CLOCK_MS);
  // A trade whose time the board does not say reads as 0: not shown to be from before the change.
  const madeBefore = t.createdAt > 0 && t.createdAt * 1000 <= until;
  return madeBefore && now <= until + TAKE_LIFE_MS ? null : { price, at: next.at };
}

// ── A config that changes while the bot runs ─────────────────────────────────

/**
 * Newer configs for a run that is under way (TradeOptions.config). The run
 * takes over the new config's `offers` (the bids with them) and `take`, at
 * once, and keeps every other setting it started with; so what this gives
 * must differ from the config of the start in those alone, and hold no entry
 * that tracks a price unless that config had one (restartOnlyChanges).
 */
export interface ConfigFeed {
  /** The newest config, when it is another than the one given last; null: nothing new. Asked at every turn of the run's loop, a few seconds apart. */
  next(): HostedBotConfig | null | Promise<HostedBotConfig | null>;
  /** Called once, as the run starts, with a function that makes the loop ask at once. */
  woken?(wake: () => void): void;
}

/** The settings of a config that a running bot does not take up. */
const RESTART_ONLY = ['network', 'api', 'apiKeyFile', 'keys', 'dataDir', 'phaRpc', 'baseRpc', 'acceptOnTheirOwn', 'acceptAfterS', 'claimWatchS', 'claimMode', 'usePermit',
  'sizeFromBalances', 'sizeEveryS', 'holdBack', 'rebuy', 'priceKeyFiles'] as const;

/**
 * What of `changed` a bot that runs with `running` takes up only at a start,
 * by name: every setting but `offers`, `bids` and `take`, and a first entry
 * that tracks a price ("track": the run has no reader of such prices).
 */
export function restartOnlyChanges(running: BotConfig, changed: BotConfig): string[] {
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const tracks = (c: BotConfig) => c.offers.some((w) => w.track);
  return [...RESTART_ONLY.filter((k) => !same(running[k], changed[k])), ...(tracks(changed) && !tracks(running) ? ['track'] : [])];
}

/** What liveConfigFile works with. */
export interface LiveConfigFile {
  /** The file's path, for the lines. */
  path: string;
  /** Its text as the bot started with it, and the config that text is. */
  text: string;
  cfg: BotConfig;
  /** Reads the file's text now. */
  read: () => Promise<string>;
  /** Checks a text as a start does; throws why it cannot be used. */
  parse: (text: string) => BotConfig;
  /** Why this run cannot trade a config that passes the checks (a token its preflight stopped on), or null. */
  unfit?: (cfg: BotConfig) => string | null;
  /** A failure, or the entries of a config, in words. */
  explain: (e: unknown) => string;
  lists: (cfg: BotConfig) => string;
  say: (line: string) => void;
}

/**
 * The config file of a running bot, read again at every turn of its loop. A
 * changed file is taken up at once when it can be used and changes nothing
 * that needs a restart. Else nothing of it counts, the bot goes on with the
 * config it has, and says why once: when two reads in a row find the same
 * trouble, so that a file caught half saved is not reported. Once the file
 * is put right it is taken up like any other change.
 *
 * The loop never waits for the file: each turn starts a read, when the one
 * before has ended, and a read that finds a change wakes the loop.
 */
export function liveConfigFile(o: LiveConfigFile): ConfigFeed {
  let text = o.text;
  let cfg = o.cfg;
  let wake: () => void = () => undefined;
  let reading = false;
  /** A changed config that the loop has not taken yet. */
  let ready: BotConfig | null = null;
  /** What was wrong at the last read, and the last trouble said. */
  let last: string | null = null;
  let said: string | null = null;
  const trouble = (line: string): void => {
    if (line === last && line !== said) {
      said = line;
      o.say(line);
    }
    last = line;
  };
  const goesOn = 'The bot goes on with the config it has.';
  const look = async (): Promise<void> => {
    let now: string;
    try {
      now = await o.read();
    } catch (e) {
      return trouble(`The config ${o.path} could not be read again (${o.explain(e)}). ${goesOn}`);
    }
    if (now === text) {
      last = said = null;
      return;
    }
    let changed: BotConfig;
    try {
      changed = o.parse(now);
    } catch (e) {
      return trouble(`The config ${o.path} was changed, but it cannot be used: ${o.explain(e)} ${goesOn}`);
    }
    const fixed = restartOnlyChanges(cfg, changed);
    if (fixed.length) {
      return trouble(`The config ${o.path} was changed, and it also changes ${fixed.join(', ')}, which a bot takes up only at a start. Nothing of it was taken up: restart the bot, or change only offers, bids and take. ${goesOn}`);
    }
    // At a start the dry run shows such prices, and somebody says yes; a saved file trades at once.
    const met = crossedPrices(changed.offers);
    if (met) {
      return trouble(`The config ${o.path} was changed, but it cannot be used: its bid for ${met.symbol} at ${met.bid} stands at or above its own sell at ${met.sell}, so anybody could buy from the bot and sell back to it at a profit. ${goesOn}`);
    }
    const unfit = o.unfit?.(changed) ?? null;
    if (unfit !== null) return trouble(`The config ${o.path} was changed, but this run cannot trade it: ${unfit} ${goesOn}`);
    const same = JSON.stringify([changed.offers, changed.take]) === JSON.stringify([cfg.offers, cfg.take]);
    text = now;
    cfg = changed;
    last = said = null;
    // Other spaces, or another order of its keys: nothing to take up.
    if (same) return;
    ready = changed;
    wake();
  };
  return {
    woken: (w) => { wake = w; },
    next: () => {
      if (!reading) {
        reading = true;
        void look().catch((e) => trouble(`The config ${o.path} could not be read again (${o.explain(e)}). ${goesOn}`)).finally(() => { reading = false; });
      }
      const changed = ready;
      ready = null;
      if (changed) o.say(`The config ${o.path} was changed: the bot now keeps listed ${o.lists(changed)}.`);
      return changed;
    }
  };
}
