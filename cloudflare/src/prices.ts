/**
 * Prices given by a call: POST /bots/<name>/prices (http.ts) gives entries of
 * a bot new prices while it runs, with no deploy. fleet.ts keeps them and
 * hands them to the session that runs.
 *
 * What a call can change: the price of an entry that has a `price` and a
 * `priceRange` in bots.json (examples/live-prices.ts), to one inside that
 * range. Nothing else: no amount, token, order, wallet or key. An entry
 * without a range, or whose price comes from another one (`track`,
 * `follow`), is refused, and so is a price that would put a bid of the bot
 * at or above its own sell of that token, by their fixed prices. A call counts
 * whole or not at all.
 *
 * So whoever else gets hold of the control token moves prices inside the
 * owner's own ranges at most. Where that is enough to have the bot sell low
 * and buy back high, `npm run check-config` says so: ranges of a sell and a
 * bid that overlap, and a range that reaches the limit of the bot's other side
 * where no call sets its price (an entry that follows or tracks another price,
 * an order of its own).
 *
 * What counts: bots.json's price, until a call gives another. A given price
 * lasts across sessions, cuts, stops and starts, until a call takes it back
 * (null) or a deploy changes a price of that bot: bots.json's prices then
 * count again, all of them, as a file with new prices is read as a whole. A
 * deploy that changes no price (new code, new amounts, one more entry) leaves
 * the given ones, save one whose entry, or whose range, no longer allows it.
 */
import { SafetyError, usdcToRaw } from '../../src/index.js';
import { crossedPrices, inRange, type PriceRange } from '../../examples/live-prices.js';
import type { BotOffer, HostedBotConfig } from '../../examples/seller-bot.js';

type Side = BotOffer['side'];
type Priced = Pick<HostedBotConfig, 'network' | 'offers'>;

/** An entry, by its side, its token, and its place among the bot's entries of both (0: the first, in bots.json's order). */
interface EntryKey { side: Side; symbol: string; n: number }

/** A price a call gave an entry, and when (ms). */
export interface GivenPrice extends EntryKey { price: string; at: number }

/** What the object keeps of the prices calls gave a bot (kv `prices:<name>`): `own` is bots.json's price of each entry with one, as deployed then. */
export interface GivenPrices { network: string; own: Array<EntryKey & { price: string }>; given: GivenPrice[] }

/** One entry's price, for status and a call's answer. */
export interface PriceRow {
  /** "sell C", or "sell C (entry 2 of 3)" where the bot has several. */
  entry: string;
  /** The price that counts now, USDC per whole token, and where it comes from. */
  price: string;
  from: 'bots.json' | 'call';
  /** When the call gave it (ISO); null for bots.json's own. */
  at: string | null;
  botsJson: string;
  /** What a call may set it to; null: only a deploy changes it. */
  range: PriceRange | null;
}

/** A given price that counts no longer: its entry in words, bots.json's price of it (null: it has none now), and why. */
export interface GonePrice { entry: string; price: string; botsJson: string | null; why: string }

/** Why a call for new prices is refused: 400, its body does not name prices; 409, bots.json does not allow them. */
export class PricesRefused extends Error {
  constructor(readonly status: 400 | 409, message: string) { super(message); }
}

const FORM = '{"offers": {"C": "1.05"}, "bids": {"C": "0.97"}}';
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const same = (a: EntryKey, b: EntryKey): boolean => a.side === b.side && a.symbol === b.symbol && a.n === b.n;
/** A word of the caller's, short enough for a message. */
const quoted = (s: string): string => JSON.stringify(s.length > 40 ? `${s.slice(0, 40)}…` : s);

/** Each entry's key, in the config's order. */
function keysOf(cfg: Priced): EntryKey[] {
  const seen = new Map<string, number>();
  return cfg.offers.map((w) => {
    const k = `${w.side} ${w.symbol}`;
    const n = seen.get(k) ?? 0;
    seen.set(k, n + 1);
    return { side: w.side, symbol: w.symbol, n };
  });
}

/** An entry in words, with its place where the bot has several of its side and token. */
function wordsOf(cfg: Priced, k: EntryKey): string {
  const of = cfg.offers.filter((w) => w.side === k.side && w.symbol === k.symbol).length;
  return `${k.side} ${k.symbol}${of > 1 ? ` (entry ${k.n + 1} of ${of})` : ''}`;
}

/** bots.json's price of every entry that has one. */
const ownPrices = (cfg: Priced): GivenPrices['own'] => keysOf(cfg).flatMap((k, i) => {
  const price = cfg.offers[i]!.price;
  return price === undefined ? [] : [{ ...k, price }];
});

/** What the object keeps of `given`, for the config deployed now. */
export const keptPrices = (cfg: Priced, given: readonly GivenPrice[]): GivenPrices => ({ network: cfg.network, own: ownPrices(cfg), given: [...given] });

/** The config with the given prices in their entries: what the bot trades. */
export function withPrices<T extends Priced>(cfg: T, given: readonly GivenPrice[]): T {
  if (given.length === 0) return cfg;
  const keys = keysOf(cfg);
  return { ...cfg, offers: cfg.offers.map((w, i) => {
    const g = given.find((x) => same(x, keys[i]!));
    return g ? { ...w, price: g.price } : w;
  }) };
}

/**
 * Which of a bot's kept prices still count with the config deployed now, and
 * why each of the others does not. All of them go once the bot is on another
 * network, or bots.json has another price for any entry it had (an entry
 * more or less is no other price). One goes alone when its entry is gone, has
 * no fixed price or no range any more, or a range it is outside of; those of
 * a token go when they would put a bid of the bot at or above its own sell.
 */
export function standing(kept: GivenPrices | null, cfg: Priced): { given: GivenPrice[]; gone: GonePrice[] } {
  if (!kept) return { given: [], gone: [] };
  const keys = keysOf(cfg);
  const now = ownPrices(cfg);
  const went = (g: GivenPrice, why: string): GonePrice => ({ entry: wordsOf(cfg, g), price: g.price, botsJson: now.find((k) => same(k, g))?.price ?? null, why });
  const all = (why: string) => ({ given: [], gone: kept.given.map((g) => went(g, why)) });
  if (kept.network !== cfg.network) return all(`bots.json has the bot on ${cfg.network} now`);
  const other = kept.own.some((o) => {
    const n = now.find((x) => same(x, o));
    return n !== undefined && usdcToRaw(n.price) !== usdcToRaw(o.price);
  });
  if (other) return all('bots.json was deployed with other prices');
  let given: GivenPrice[] = [];
  const gone: GonePrice[] = [];
  for (const g of kept.given) {
    const w = cfg.offers[keys.findIndex((k) => same(k, g))];
    const why = !w ? 'bots.json has no such entry now'
      : w.price === undefined ? 'its price comes from another one now'
        : !w.priceRange ? 'bots.json gives it no priceRange now'
          : !inRange(usdcToRaw(g.price), w.priceRange) ? `it is outside its priceRange now (${w.priceRange.min} to ${w.priceRange.max})` : null;
    if (why === null) given.push(g);
    else gone.push(went(g, why));
  }
  for (const symbol of new Set(given.map((g) => g.symbol))) {
    if (!crossedPrices(withPrices(cfg, given).offers, [symbol])) continue;
    gone.push(...given.filter((g) => g.symbol === symbol).map((g) => went(g, 'with bots.json as it is now, a bid of the bot would stand at or above its own sell')));
    given = given.filter((g) => g.symbol !== symbol);
  }
  return { given, gone };
}

/** Why an entry takes no price from a call, or null. */
function closedTo(w: BotOffer, words: string): string | null {
  if (w.track) return `${words} tracks SOUL's price (track): its margin and its limit in bots.json set its price, and no call does.`;
  if (w.follow) return `${words} follows the reference price (follow): its offset and its limit in bots.json set its price, and no call does.`;
  if (!w.priceRange) return `bots.json gives ${words} no priceRange, so only a deploy changes its price. To let a call change it, give the entry the lowest and the highest price it may get, "priceRange": {"min": "...", "max": "..."}, and deploy.`;
  return null;
}

/**
 * The given prices after a call with `body`, on top of those that count now
 * (`given`): {"offers": {"C": "1.05"}, "bids": {"C": "0.97"}}, sells and bids
 * by token. A price is text; null takes a given one back, so that
 * bots.json's counts again. Where the bot has several entries of a token on
 * one side: a list, in bots.json's order. An entry the call does not name
 * keeps its price. Throws PricesRefused, with nothing changed.
 */
export function givePrices(body: unknown, cfg: Priced, given: readonly GivenPrice[], at: number): GivenPrice[] {
  if (!isObj(body)) throw new PricesRefused(400, `The request's body names the new prices, as JSON: ${FORM}.`);
  const keys = keysOf(cfg);
  let after = [...given];
  const named = new Set<string>();
  for (const [key, entries] of Object.entries(body)) {
    if (key !== 'offers' && key !== 'bids') throw new PricesRefused(400, `The body has an unknown key ${quoted(key)} (allowed: offers, bids). A call changes prices only: ${FORM}.`);
    if (!isObj(entries)) throw new PricesRefused(400, `"${key}" is an object of tokens and their new prices: ${FORM}.`);
    const side: Side = key === 'offers' ? 'sell' : 'buy';
    for (const [symbol, asked] of Object.entries(entries)) {
      const own = keys.filter((k) => k.side === side && k.symbol === symbol);
      if (own.length === 0) throw new PricesRefused(409, `bots.json has no entry to ${side} ${quoted(symbol)} for this bot: a call changes the prices of its entries, and adds none.`);
      if (Array.isArray(asked) ? asked.length !== own.length : asked !== null && own.length > 1) {
        throw new PricesRefused(400, `"${key}" names ${symbol}, of which the bot has ${own.length} entr${own.length > 1 ? 'ies' : 'y'} to ${side}: give ${own.length > 1 ? `a list of ${own.length} prices, in bots.json's order` : 'one price'} (null: bots.json's own price).`);
      }
      named.add(symbol);
      for (const k of own) {
        const price: unknown = Array.isArray(asked) ? asked[k.n] : asked;
        const w = cfg.offers[keys.indexOf(k)]!;
        const words = wordsOf(cfg, k);
        after = after.filter((g) => !same(g, k));
        if (price === null) continue;
        const closed = closedTo(w, words);
        if (closed !== null) throw new PricesRefused(409, closed);
        if (typeof price !== 'string') throw new PricesRefused(400, `The new price of ${words} is text, in USDC per whole token (as in ${FORM}), or null for bots.json's own.`);
        let raw: bigint;
        try {
          raw = usdcToRaw(price, 'The price');
        } catch (e) {
          throw new PricesRefused(400, `The new price of ${words}: ${e instanceof SafetyError ? e.detail : 'not a price.'}`);
        }
        const r = w.priceRange!;
        if (!inRange(raw, r)) throw new PricesRefused(409, `${words} at ${price} is outside its priceRange in bots.json (${r.min} to ${r.max}).`);
        after.push({ ...k, price, at });
      }
    }
  }
  if (named.size === 0) throw new PricesRefused(400, `The body names no price: ${FORM}.`);
  const c = crossedPrices(withPrices(cfg, after).offers, named);
  if (c) throw new PricesRefused(409, `The bot's bid for ${c.symbol} at ${c.bid} would stand at or above its own sell at ${c.sell}. When both move, give both in one call.`);
  return after;
}

/** Every entry with a price of its own, for status and a call's answer: the price that counts, and where it comes from. */
export function priceRows(cfg: Priced, given: readonly GivenPrice[]): PriceRow[] {
  return keysOf(cfg).flatMap((k, i): PriceRow[] => {
    const { price: botsJson, priceRange } = cfg.offers[i]!;
    if (botsJson === undefined) return [];
    const g = given.find((x) => same(x, k));
    return [{ entry: wordsOf(cfg, k), price: g?.price ?? botsJson, from: g ? 'call' : 'bots.json', at: g ? new Date(g.at).toISOString() : null, botsJson, range: priceRange ?? null }];
  });
}

/** The entries whose price is another one after a call, in words. */
export function priceMoves(cfg: Priced, before: readonly GivenPrice[], after: readonly GivenPrice[]): string[] {
  const now = priceRows(cfg, after);
  return priceRows(cfg, before).flatMap((b, i) => (usdcToRaw(b.price) === usdcToRaw(now[i]!.price) ? [] : [`${b.entry} from ${b.price} to ${now[i]!.price}`]));
}
