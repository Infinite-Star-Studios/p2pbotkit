/**
 * rebuy (with sizeFromBalances, seller-bot.ts): the USDC a token's sales
 * bring in, kept for the bids of the tokens the owner names, instead of
 * shared by every bid in the config's order.
 *
 *   "rebuy": {
 *     "SOUL": {"buy": {"SOUL": 100}, "since": "2026-12-07T00:00:00Z"},
 *     "C":    {"buy": {"C": 50, "RA": 50}, "since": "2026-12-07T00:00:00Z"}
 *   }
 *
 * An entry is keyed by the token sold. Its `buy` gives, by token bought, the
 * percent of each sale's USDC (what the bot receives, after SaturnSwap's
 * fee) that is kept to buy that token; what is not kept stays shared by
 * every bid, as without rebuy. Its `since` is the time its sales count from.
 * One pair of an entry, a token sold and a token bought, is a bracket.
 *
 * The ledger (rebuyLedger) is a pure function over the bot's own trade
 * records: nothing new is stored, so a restart, or a new session on a host,
 * counts the same. A sale counts from the moment its secret leaves the bot:
 * each bracket of its token gets its percent of the sale's USDC, rounded
 * down to a raw unit (the raw units the rounding leaves stay shared). A buy
 * of a token takes from the brackets that buy it, in their order, from the
 * moment the take exists, unless its USDC came back. A bracket is never
 * below 0, and it is only a label on part of the USDC the bot holds: the
 * sizing caps it by what the bot holds (rebuyCovered).
 *
 * Here: the types, the config's checks (parseRebuy, rebuyConfigProblem,
 * rebuyWarnings), the ledger, what the USDC covers of it (rebuyCovered),
 * what the bot's own buys still owe (usdcStillOwed), and the words the bot
 * says of it. The sizing, the runner, the dry run and the accept policy are
 * seller-bot.ts's, which imports this module; this module imports nothing
 * of it.
 *
 * Money is bigint, in raw USDC (6 decimals). A percent is a whole number of
 * basis points (50% is 5000), never a float.
 */
import { SafetyError, fromRaw, tokenOf, type LocalTrade, type Network, type TradeStatus } from '../src/index.js';
import type { Journal } from '../src/types.js';
import { checkToken } from '../src/checks.js';
import { amountText, netOf } from '../src/rules.js';
import { MAX_FEE_BPS, USDC_DECIMALS } from '../src/pins.js';

// ── The config ───────────────────────────────────────────────────────────────

/** One entry of `rebuy`: by token bought, the part of each sale's USDC kept to buy it, and the time its sales count from. */
export interface RebuyRoute {
  /**
   * By token bought, in the order the config writes them: basis points of
   * each sale's USDC (1 to 10000; 50% is 5000). They add up to 10000 at
   * most: the rest is shared by every bid.
   */
  buy: Record<string, number>;
  /** ISO 8601 text with its zone, kept as written; read with Date.parse where it is used. */
  since: string;
}

/** The keys of an entry of `rebuy`. */
const REBUY_KEYS = ['buy', 'since'] as const;
/** A time as `since` is written: a date, hours and minutes, optional seconds and milliseconds, and a zone. */
const SINCE_TEXT = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
/** The time the messages give as an example. */
const SINCE_EXAMPLE = '2026-12-07T00:00:00Z';
/** The tokens a key of `rebuy`, or of its `buy`, may name. */
const TOKENS_TEXT = 'C, RA, TAZ, SOUL, KCAL';
/** All of a sale's USDC, in basis points. */
const WHOLE_BPS = 10_000;

const configError = (text: string) => new SafetyError('BAD_CONFIG', text);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function onlyKeys(o: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const k of Object.keys(o)) {
    if (!allowed.includes(k)) throw configError(`${where} has an unknown key "${k}" (allowed: ${allowed.join(', ')}).`);
  }
}

/**
 * A percent of `buy` in basis points, read as track.marginPct is
 * (soul-price.ts): a number above 0 and at most 100, with at most two
 * decimals, written without a sign. null: not such a number.
 */
function bpsOf(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return null;
  const bps = Math.round(v * 100);
  if (Math.abs(v * 100 - bps) >= 1e-6 || bps < 1 || bps > WHOLE_BPS) return null;
  return bps;
}

/** Whether `since` is a time with its zone, on a day the calendar has (2026-02-30 is refused, not read as March 2). */
function sinceOk(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const m = SINCE_TEXT.exec(v);
  if (!m || !Number.isFinite(Date.parse(v))) return false;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return days !== undefined && day >= 1 && day <= days;
}

/**
 * The config's `rebuy`, checked: by token sold, the percent of its sales'
 * USDC kept to buy each token, and from when. Absent or null: {}. Throws
 * SafetyError BAD_CONFIG naming the first problem, entry by entry in the
 * config's order. What it needs of the rest of the config is checked by
 * rebuyConfigProblem.
 */
export function parseRebuy(v: unknown): Record<string, RebuyRoute> {
  if (v === undefined || v === null) return {};
  if (!isObj(v)) throw configError(`rebuy is an object such as {"SOUL": {"buy": {"SOUL": 100}, "since": "${SINCE_EXAMPLE}"}}: by token sold, the percent of its USDC kept to buy each token.`);
  const out: Record<string, RebuyRoute> = {};
  for (const [k, r] of Object.entries(v)) {
    if (checkToken(k)) throw configError(`rebuy has an unknown key "${k}" (allowed: ${TOKENS_TEXT}).`);
    if (!isObj(r)) throw configError(`rebuy.${k} is an object such as {"buy": {"SOUL": 100}, "since": "${SINCE_EXAMPLE}"}.`);
    onlyKeys(r, REBUY_KEYS, `rebuy.${k}`);
    const b = r.buy;
    if (!isObj(b) || Object.keys(b).length === 0) {
      throw configError(`rebuy.${k}.buy is an object such as {"SOUL": 100} or {"RA": 50, "C": 50}: the percent of the USDC of ${k} sales kept to buy each token.`);
    }
    const buy: Record<string, number> = {};
    let total = 0;
    for (const [s, p] of Object.entries(b)) {
      if (checkToken(s)) throw configError(`rebuy.${k}.buy has an unknown key "${s}" (allowed: ${TOKENS_TEXT}).`);
      const bps = bpsOf(p);
      if (bps === null) throw configError(`rebuy.${k}.buy.${s} is a percent above 0 and at most 100, with at most two decimals, written as a number without a sign, such as 50.`);
      buy[s] = bps;
      total += bps;
    }
    if (total > WHOLE_BPS) throw configError(`rebuy.${k}.buy adds up to ${pctText(total)}%: the percents of one entry add up to 100 at most (what is not kept is shared by every bid).`);
    const since = r.since;
    if (!sinceOk(since)) throw configError(`rebuy.${k}.since is the time ${k} sales count from, as text with its zone, such as "${SINCE_EXAMPLE}".`);
    out[k] = { buy, since };
  }
  return out;
}

/** What rebuy reads of a config entry or a recurring order: its side and its token. */
export interface Sided { readonly side: 'buy' | 'sell'; readonly symbol: string }

/**
 * Why `rebuy` does not fit the rest of the config, or null: it names
 * something without "sizeFromBalances": true, or a token it keeps USDC to
 * buy has neither a bid nor a recurring buy order. (A token sold that the
 * config no longer sells is allowed: rebuyWarnings says so.)
 */
export function rebuyConfigProblem(rebuy: Readonly<Record<string, RebuyRoute>>, cfg: { sizeFromBalances: boolean; offers: readonly Sided[]; take: readonly Sided[] }): string | null {
  if (Object.keys(rebuy).length === 0) return null;
  if (!cfg.sizeFromBalances) return 'rebuy needs "sizeFromBalances": true: without it every bid lists its total whatever the USDC, so no sale\'s USDC can be kept.';
  for (const [k, r] of Object.entries(rebuy)) {
    for (const s of Object.keys(r.buy)) {
      const spends = cfg.offers.some((w) => w.side === 'buy' && w.symbol === s) || cfg.take.some((o) => o.side === 'buy' && o.symbol === s);
      if (!spends) return `rebuy.${k}.buy names ${s}, but the config has no bid and no buy order for ${s} (bids, or take with maxPrice): its USDC would be kept for nothing.`;
    }
  }
  return null;
}

/**
 * What a start, a dry run and check-config say of `rebuy` beyond the sizing
 * words, entry by entry: an entry no new sale can add to, as the config sells
 * none of its token (no sell offer, no sell order); and, given the time
 * (`now`, ms), an entry whose `since` is still to come, as no sale counts
 * before it.
 */
export function rebuyWarnings(cfg: { offers: readonly Sided[]; take: readonly Sided[]; rebuy?: Readonly<Record<string, RebuyRoute>> }, now?: number): string[] {
  return Object.entries(cfg.rebuy ?? {}).flatMap(([k, r]) => {
    const out: string[] = [];
    const sold = cfg.offers.some((w) => w.side === 'sell' && w.symbol === k) || cfg.take.some((o) => o.side === 'sell' && o.symbol === k);
    if (!sold) out.push(`rebuy.${k}: the config sells no ${k} (no entry in offers and no sell order in take), so no new sale adds to it; what it kept from earlier sales is still kept to buy ${andList(Object.keys(r.buy))}.`);
    if (now !== undefined && Date.parse(r.since) > now) out.push(`rebuy.${k}: its since (${r.since}) is still to come: no ${k} sale counts before it.`);
    return out;
  });
}

/** A bracket as the config gives it: the token sold (the entry's key), the token bought, and its part of each sale. */
export interface RebuyPair {
  /** The token sold: the entry's key. */
  key: string;
  /** The token bought: one key of the entry's `buy`. */
  buys: string;
  /** Its part of each sale's USDC, in basis points. */
  bps: number;
}

/** The brackets of `rebuy`, in their order: the entries in the config's order, then each entry's `buy` in its order. */
export function rebuyBrackets(rebuy: Readonly<Record<string, RebuyRoute>>): RebuyPair[] {
  return Object.entries(rebuy).flatMap(([key, r]) => Object.entries(r.buy).map(([buys, bps]) => ({ key, buys, bps })));
}

// ── The ledger ───────────────────────────────────────────────────────────────

/** Statuses that end a sale without its USDC, or a buy with its USDC back (only used to drop a trade, never to count one). */
export const REBUY_LOST: readonly (TradeStatus | undefined)[] = Object.freeze(['refunding', 'refunded', 'cancelled', 'expired']);
/** Statuses of an ended sale whose USDC was paid, for a sale whose secret the kit never sent (the keeper claimed first). */
export const REBUY_PAID: readonly (TradeStatus | undefined)[] = Object.freeze(['base_claimed', 'payout_pending', 'done']);
/** How long a counted sale whose trade has not ended holds the bids as they are: its USDC is on its way. */
export const ON_ITS_WAY_MS = 10 * 60_000;

/** A counted sale's part for one bracket: raw USDC, from the time the sale counts (`at`, ms). */
export interface RebuyCredit { id: number; at: number; usdc: bigint }

/**
 * What one charged buy took from one bracket: raw USDC, from the time its
 * take exists (`at`, ms), and its trade's offer and side: a take on one of
 * the bot's bids (`maker`, offer `offerId`), or one of the bot's own takes.
 */
export interface RebuyDebit { id: number; at: number; usdc: bigint; offerId: number; maker: boolean }

/** One bracket and what it keeps now. */
export interface RebuyBracket extends RebuyPair {
  /** Raw USDC kept now: never below 0. */
  left: bigint;
  /** Its part of every counted sale, in time order (a listing made before a sale holds none of that sale's USDC). */
  credits: readonly RebuyCredit[];
  /**
   * What each charged buy took from it, in time order; absent when none
   * took anything. A listing that stays as it is holds the USDC kept before
   * it was listed less what was spent of it (planSizes).
   */
  debits?: readonly RebuyDebit[];
  /** The sales it counted, and the buys that took something from it. */
  counted: { sales: number; buys: number };
}

/** A counted sale: its trade, the token sold, the raw tokens sold, the raw USDC the bot receives, when it counts, and when its trade ended (null: not yet). */
export interface RebuySale { id: number; key: string; taz: bigint; net: bigint; at: number; endedAt: number | null }

export interface RebuyLedger {
  /** Every bracket, in their order (rebuyBrackets). */
  brackets: RebuyBracket[];
  /** Every counted sale, in time order. */
  sales: RebuySale[];
  /** The counted sales whose trade has not ended, at most ON_ITS_WAY_MS old (every one when `now` is not given): their USDC is on its way. */
  onItsWay: RebuySale[];
  /**
   * Given `now`: since when the USDC of counted sales has been on its way
   * without a break, up to now (ms): the time the first of those sales
   * counts from. A sale's USDC is on its way from that time until its trade
   * ended, ON_ITS_WAY_MS at most; a sale whose USDC set out before the USDC
   * of the one before it came in follows on without a break. null: none is
   * on its way now (or `now` is not given). Worked out from the records, so
   * a restart, or a new session on a host, finds the same time.
   */
  waitingFrom: number | null;
}

/**
 * A buy of the bot's whose record keeps the hash of a USDC lock that may
 * never have landed: its trade is over without its tokens (the board says
 * refunding, refunded, cancelled or expired), it has not ended, and no
 * refund was sent. The kit keeps a lock's hash before its broadcast, also
 * when Base then refuses the send or it reverts: the trade's journal says
 * which (lockNeverLanded), and rebuyLedger's `unlocked` takes the answer.
 */
export function lockInDoubt(r: LocalTrade): boolean {
  return r.role === 'B' && r.endedAt === undefined && REBUY_LOST.includes(r.status) && r.txs.baseLock !== undefined && r.txs.refundBase === undefined;
}

/** Whether a trade's journal says its USDC lock never landed: it has a lock, and every one was not sent (refused, or its nonce taken back) or failed (reverted). */
export function lockNeverLanded(j: Pick<Journal, 'intents'>): boolean {
  const locks = j.intents.filter((i) => i.kind === 'baseLock');
  return locks.length > 0 && locks.every((i) => i.outcome === 'not_sent' || i.outcome === 'failed');
}

/**
 * The USDC `rebuy` keeps, from the bot's own trade records: per bracket, its
 * part of each sale of its token from the entry's `since` on (net of the
 * fee, rounded down), less the buys of the token it buys, in time order,
 * never below 0. Pure: nothing is read or written.
 *
 * A trade counts only when it was made with both of the bot's addresses
 * now: after a change of keys, the trades of the old keys count for
 * nothing. A sale (role S, a token with an entry) counts from the moment
 * its secret left the kit (`secretSentAt`), or, when the keeper claimed
 * before the kit sent it, from its end with a paid status; never once its
 * tokens came back (`refundPha`) or the board says it ended without its
 * USDC. A buy (role B, a token some bracket buys) takes from the moment its
 * take exists (`createdAt`), unless its USDC came back: a refund sent, no
 * lock sent and the trade over (ended, or the board says refunding,
 * refunded, cancelled or expired), or the trade ended at one of those
 * statuses. A lock that never landed (`unlocked`: the ids of the buys whose
 * journal says so, lockInDoubt) counts as no lock sent. Events at the same
 * time go in the order of their trade ids.
 *
 * A buy whose record ended at another status (its last read of the board
 * failed) stays charged, even when Saturn's keeper refunded its USDC: the
 * record does not say so.
 */
export function rebuyLedger(x: { network: Network; rebuy: Readonly<Record<string, RebuyRoute>>; trades: readonly LocalTrade[]; address: { pha: string; base: string }; now?: number; unlocked?: ReadonlySet<number> }): RebuyLedger {
  const pairs = rebuyBrackets(x.rebuy);
  // By token sold, when its sales count from (a Map: a plain object would answer 'constructor').
  const since = new Map(Object.entries(x.rebuy).map(([k, r]) => [k, Date.parse(r.since)]));
  const bought = new Set(pairs.map((b) => b.buys));
  const myBase = x.address.base.toLowerCase();
  const mine = (r: LocalTrade) => r.myPha === x.address.pha && r.myBase === myBase;
  const lost = (r: LocalTrade) => r.txs.refundPha !== undefined || REBUY_LOST.includes(r.status);
  const noLock = (r: LocalTrade) => r.txs.baseLock === undefined || x.unlocked?.has(r.id) === true;
  const givenBack = (r: LocalTrade) => r.txs.refundBase !== undefined
    || (noLock(r) && (r.endedAt !== undefined || REBUY_LOST.includes(r.status)))
    || (r.endedAt !== undefined && REBUY_LOST.includes(r.status));
  type Ev = { at: number; id: number; sale?: RebuySale; buy?: { symbol: string; usdc: bigint; offerId: number; maker: boolean } };
  const evs: Ev[] = [];
  for (const r of x.trades) {
    if (r.network !== x.network || !mine(r)) continue;
    if (r.role === 'S') {
      const from = since.get(r.symbol);
      if (from === undefined || lost(r)) continue;
      const at = r.secretSentAt ?? (r.endedAt !== undefined && REBUY_PAID.includes(r.status) ? r.endedAt : undefined);
      // Not before `since` (a `since` that reads as no time counts nothing).
      if (at === undefined || !(at >= from)) continue;
      evs.push({ at, id: r.id, sale: { id: r.id, key: r.symbol, taz: BigInt(r.taz), net: netOf(BigInt(r.usdc), r.feeShown ?? MAX_FEE_BPS), at, endedAt: r.endedAt ?? null } });
    } else if (r.role === 'B' && bought.has(r.symbol) && !givenBack(r)) {
      evs.push({ at: r.createdAt, id: r.id, buy: { symbol: r.symbol, usdc: BigInt(r.usdc), offerId: r.offerId, maker: r.maker } });
    }
  }
  evs.sort((a, b) => a.at - b.at || a.id - b.id);
  const brackets = pairs.map((p) => ({ ...p, left: 0n, credits: [] as RebuyCredit[], debits: [] as RebuyDebit[], counted: { sales: 0, buys: 0 } }));
  for (const e of evs) {
    if (e.sale) {
      // Each bracket of the token sold: its part, rounded down. What the rounding leaves stays shared.
      for (const b of brackets) {
        if (b.key !== e.sale.key) continue;
        const part = (e.sale.net * BigInt(b.bps)) / BigInt(WHOLE_BPS);
        b.left += part;
        b.credits.push({ id: e.id, at: e.at, usdc: part });
        b.counted.sales++;
      }
      continue;
    }
    // Each bracket that buys the token, in their order, down to 0; the rest came from the shared USDC.
    const buy = e.buy!;
    let rest = buy.usdc;
    for (const b of brackets) {
      if (rest === 0n || b.buys !== buy.symbol) continue;
      const t = rest < b.left ? rest : b.left;
      if (t > 0n) {
        b.counted.buys++;
        b.debits.push({ id: e.id, at: e.at, usdc: t, offerId: buy.offerId, maker: buy.maker });
      }
      b.left -= t;
      rest -= t;
    }
  }
  const sales = evs.flatMap((e) => (e.sale ? [e.sale] : []));
  const now = x.now;
  // The sales whose USDC has been on its way without a break up to now: each from its time until its trade ended
  // (ON_ITS_WAY_MS at most); a sale that set out before the one before it came in joins the same wait.
  let waitingFrom: number | null = null;
  if (now !== undefined) {
    let from = 0;
    let until = Number.NEGATIVE_INFINITY;
    for (const s of sales) {
      if (s.at > now) break;
      const end = Math.min(s.endedAt ?? Number.POSITIVE_INFINITY, s.at + ON_ITS_WAY_MS);
      if (s.at > until) {
        from = s.at;
        until = end;
      } else if (end > until) {
        until = end;
      }
    }
    if (until > now) waitingFrom = from;
  }
  return {
    // A bracket no buy took anything from has no debits at all.
    brackets: brackets.map(({ debits, ...b }): RebuyBracket => (debits.length > 0 ? { ...b, debits } : b)),
    sales,
    onItsWay: sales.filter((s) => s.endedAt === null && (now === undefined || s.at >= now - ON_ITS_WAY_MS)),
    waitingFrom
  };
}

/**
 * What the USDC the bot can spend (`usdc`, raw: its balance less what its
 * own buys still take) covers of what each bracket keeps, in their order:
 * the first bracket first, each as far as what is left covers it. The
 * sizing lays its parts out so (planSizes), and the accept guard and the
 * recurring buy orders count the same.
 */
export function rebuyCovered(brackets: ReadonlyArray<Pick<RebuyBracket, 'left'>>, usdc: bigint): bigint[] {
  let rest = usdc > 0n ? usdc : 0n;
  return brackets.map((b) => {
    const keeps = b.left > 0n ? b.left : 0n;
    const part = keeps < rest ? keeps : rest;
    rest -= part;
    return part;
  });
}

/**
 * What the bot's own buys still take from its USDC: as checks.waitingUsdc,
 * counting a take still waiting for the bot's own answer too, and a trade
 * whose USDC lock was sent but is not reported yet: its USDC may still be in
 * the balance (then counted twice for a moment, never not at all). Role B
 * at `myBase` (lowercase), not ended, in status none yet, requested,
 * accepted or pha_locked. The sizing, the recurring orders and the accept
 * policy hold it back.
 */
export function usdcStillOwed(trades: readonly LocalTrade[], myBase: string): bigint {
  let sum = 0n;
  for (const r of trades) {
    if (r.role !== 'B' || r.myBase !== myBase || r.endedAt) continue;
    if (r.status === undefined || r.status === 'requested' || r.status === 'accepted' || r.status === 'pha_locked') sum += BigInt(r.usdc);
  }
  return sum;
}

// ── The words ────────────────────────────────────────────────────────────────

/** Raw USDC as a sentence writes it: "30", "12.5", "1,234.5". */
const usdcText = (raw: bigint): string => amountText(raw, USDC_DECIMALS);

/** "SOUL", "C and RA", "C, RA and SOUL". */
function andList(items: readonly string[]): string {
  if (items.length < 2) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** Basis points as a percent without trailing zeros: 5000 is "50", 3333 is "33.33", 5050 is "50.5". */
export function pctText(bps: number): string {
  const frac = String(bps % 100).padStart(2, '0').replace(/0+$/, '');
  return `${Math.trunc(bps / 100)}${frac ? `.${frac}` : ''}`;
}

/**
 * What the sizing words of a start, a dry run and check-config add for
 * `rebuy` ('' when it names nothing): "; it keeps the USDC of its SOUL sales
 * to buy SOUL (rebuy)", "; it keeps 50% of the USDC of its C sales to buy C
 * and 50% to buy RA (rebuy)", entries joined with ", and ".
 */
export function rebuySizingWords(rebuy: Readonly<Record<string, RebuyRoute>>, usdc = 'USDC'): string {
  const entries = Object.entries(rebuy).map(([k, r]) => {
    const buys = Object.entries(r.buy);
    const [only] = buys;
    if (buys.length === 1 && only && only[1] === WHOLE_BPS) return `the ${usdc} of its ${k} sales to buy ${only[0]}`;
    return andList(buys.map(([y, bps], j) => `${pctText(bps)}%${j === 0 ? ` of the ${usdc} of its ${k} sales` : ''} to buy ${y}`));
  });
  if (entries.length === 0) return '';
  const last = entries[entries.length - 1]!;
  return `; it keeps ${entries.length === 1 ? last : `${entries.slice(0, -1).join(', ')}, and ${last}`} (rebuy)`;
}

/** A bracket as a look's plan gives it: what it keeps, and how much of that the USDC covers now (null: the USDC was not read, or no bid draws on it). */
export interface RebuyKept { key: string; buys: string; left: bigint; covered: bigint | null }

/**
 * The end of a look's sentence, with its leading space: " Kept for rebuy:
 * 30 USDC from SOUL sales, to buy SOUL." One part per bracket that keeps
 * something, with what the bot holds of it when that is less; " Kept for
 * rebuy: nothing now." when none does.
 */
export function keptClause(kept: readonly RebuyKept[] | undefined, usdc = 'USDC'): string {
  const parts = (kept ?? []).filter((b) => b.left > 0n).map((b) => {
    const holds = b.covered !== null && b.covered < b.left ? ` (the bot holds ${usdcText(b.covered)} ${usdc} of it now)` : '';
    return `${usdcText(b.left)} ${usdc} from ${b.key} sales, to buy ${b.buys}${holds}`;
  });
  return ` Kept for rebuy: ${parts.join('; ') || 'nothing now'}.`;
}

/**
 * What the takes on the bot's bids that wait for its answer (`waiting`:
 * their trade ids) are charged of the brackets, with its leading space: "
 * Takes on this bot's bids that wait for its answer are charged 30 USDC of
 * what SOUL sales kept to buy SOUL; until they are accepted, other takes and
 * the recurring buy orders count that USDC as kept." '' when they are
 * charged nothing. A look and a dry run charge such a take from the moment
 * it exists; the accept guard and the recurring buy orders count it once it
 * is accepted, as the kit's own check counts it.
 */
export function waitingClause(brackets: ReadonlyArray<Pick<RebuyBracket, 'key' | 'buys' | 'debits'>>, waiting: ReadonlySet<number>, usdc = 'USDC'): string {
  const parts = brackets.flatMap((b) => {
    const sum = (b.debits ?? []).reduce((s, d) => (waiting.has(d.id) ? s + d.usdc : s), 0n);
    return sum > 0n ? [`${usdcText(sum)} ${usdc} of what ${b.key} sales kept to buy ${b.buys}`] : [];
  });
  if (parts.length === 0) return '';
  return ` Takes on this bot's bids that wait for its answer are charged ${andList(parts)}; until they are accepted, other takes and the recurring buy orders count that ${usdc} as kept.`;
}

/**
 * Amounts kept, by token bought: "30 USDC to buy SOUL and 15 USDC to buy
 * RA". Brackets that buy the same token are summed into one part, in the
 * order they first come; amounts of 0 are left out ('' when nothing is
 * left).
 */
export function keptWords(list: ReadonlyArray<{ buys: string; amount: bigint }>, usdc = 'USDC'): string {
  const by = new Map<string, bigint>();
  for (const p of list) if (p.amount > 0n) by.set(p.buys, (by.get(p.buys) ?? 0n) + p.amount);
  return andList([...by].map(([y, amount]) => `${usdcText(amount)} ${usdc} to buy ${y}`));
}

/**
 * What the bot says once a counted sale's USDC is in: "Trade #812 sold
 * 10,050.251 SOUL for 30 USDC after the fee: rebuy keeps that USDC to buy
 * SOUL (30 USDC kept from SOUL sales now)." A split names each part, and an
 * entry under 100% says what stays shared.
 */
export function saleWords(s: RebuySale, ledger: Pick<RebuyLedger, 'brackets'>, usdc = 'USDC'): string {
  const mine = ledger.brackets.filter((b) => b.key === s.key);
  const parts = mine.map((b) => ({ buys: b.buys, usdc: b.credits.find((c) => c.id === s.id)?.usdc ?? 0n }));
  const sold = `Trade #${s.id} sold ${fromRaw(s.taz, tokenOf(s.key)?.decimals ?? 0)} ${s.key} for ${usdcText(s.net)} ${usdc} after the fee`;
  const [one] = mine;
  const whole = mine.length === 1 && one !== undefined && one.bps === WHOLE_BPS;
  const keeps = whole ? `that ${usdc} to buy ${one.buys}` : andList(parts.map((p, j) => `${usdcText(p.usdc)} ${usdc}${j === 0 ? ' of it' : ''} to buy ${p.buys}`));
  const now = mine.length === 1 && one !== undefined
    ? `${usdcText(one.left)} ${usdc} kept from ${s.key} sales now`
    : `kept from ${s.key} sales now: ${andList(mine.map((b) => `${usdcText(b.left)} ${usdc} to buy ${b.buys}`))}`;
  const kept = parts.reduce((sum, p) => sum + p.usdc, 0n);
  const shared = mine.reduce((sum, b) => sum + b.bps, 0) < WHOLE_BPS ? `, and the other ${usdcText(s.net - kept)} ${usdc} are shared by every bid` : '';
  return `${sold}: rebuy keeps ${keeps} (${now})${shared}.`;
}

/**
 * A dry run's line for one bracket: "Rebuy: 30 USDC kept from SOUL sales
 * since 2026-12-07T00:00:00Z, to buy SOUL (1 sale counted, no buy
 * charged)." `since` is the entry's, as written; `covered` what the USDC
 * covers of it now (the plan's), named when it is less.
 */
export function rebuyDryRunLine(b: Pick<RebuyBracket, 'key' | 'buys' | 'left' | 'counted'>, since: string, covered: bigint | null, usdc = 'USDC'): string {
  const count = (n: number, one: string, many: string) => (n === 0 ? `no ${one}` : n === 1 ? `1 ${one}` : `${n} ${many}`);
  const holds = covered !== null && covered < b.left ? `; the bot holds ${usdcText(covered)} ${usdc} of it now` : '';
  return `Rebuy: ${usdcText(b.left)} ${usdc} kept from ${b.key} sales since ${since}, to buy ${b.buys} (${count(b.counted.sales, 'sale', 'sales')} counted, ${count(b.counted.buys, 'buy', 'buys')} charged${holds}).`;
}

/**
 * What a dry run and check-config say when two entries of `rebuy` or more
 * keep USDC to buy the same token: a buy of that token is charged to them
 * in the order of rebuy (the ledger keeps no record of which entry paid for
 * it), so moving one entry's `since`, or removing it, charges past buys
 * again: what the entries after it keep can change, never what those before
 * it keep (rebuyLedger charges the first first); changing their order can
 * change what each keeps. One sentence per group of entries that buy the
 * same tokens, in the order of the first token each group buys; none when
 * no two entries do. The caller puts its own lead before each.
 */
export function rebuySharedWords(rebuy: Readonly<Record<string, RebuyRoute>>, usdc = 'USDC'): string[] {
  // By token bought: the entries that keep USDC to buy it, in the order of rebuy.
  const by = new Map<string, string[]>();
  for (const b of rebuyBrackets(rebuy)) by.set(b.buys, [...(by.get(b.buys) ?? []), b.key]);
  // The tokens that two entries or more buy, by those entries.
  const groups = new Map<string, { keys: string[]; tokens: string[] }>();
  for (const [token, keys] of by) {
    if (keys.length < 2) continue;
    const g = groups.get(keys.join(' ')) ?? { keys, tokens: [] };
    g.tokens.push(token);
    groups.set(keys.join(' '), g);
  }
  return [...groups.values()].map(({ keys, tokens }) => {
    const two = keys.length === 2;
    const any = tokens.length < 2 ? tokens[0]! : `${tokens.slice(0, -1).join(', ')} or ${tokens[tokens.length - 1]}`;
    const after = two
      ? `So moving the since of ${keys[0]}, or removing it, can change what ${keys[1]} keeps, while moving the since of ${keys[1]}, or removing it, leaves what ${keys[0]} keeps as it is. Changing their order can change what both keep.`
      : 'So moving the since of one of them, or removing it, can change what the ones after it keep, and leaves what the ones before it keep as it is. Changing their order can change what each keeps.';
    return `the entries ${andList(keys)} ${two ? 'both' : 'all'} keep ${usdc} to buy ${andList(tokens)}. A buy of ${any} is charged to them in the order of rebuy, ${keys[0]} first. ${after} To start them again from 0, move the since of ${two ? 'both' : 'all of them'} together, and compare a dry run before and after.`;
  });
}
