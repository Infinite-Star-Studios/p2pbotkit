/**
 * The bot fleet: the bots of bots.json, run in sessions by one Durable Object
 * (worker.ts). Kept apart from the Durable Object, behind FleetHost, so that
 * it runs on Node with fakes in its tests (test/fleet.test.ts).
 *
 * What a session is. A Durable Object has no process that runs for days: it
 * runs while a request or an alarm is in flight, and an alarm may run for 15
 * minutes at most. So the fleet runs the bots in sessions of SESSION_MS: an
 * alarm builds each running bot's kit (createHostedKit: its keys from the
 * Worker's secrets, its records in this object's SQLite), runs the runner's
 * trading loop (examples/seller-bot.ts trade(), the very loop of `npm run
 * market`) until the session ends, closes the kit, and sets the alarm of
 * the next session a second later. Ending a session is a pause, not a stop:
 * nothing is cancelled; run() finishes the step it is in, every trade stays
 * in the store, and the next session's run() resumes from it (pending
 * creates and open sends settled first, as after any restart) and sends its
 * offers' heartbeats well inside their 90 s.
 *
 * The watchdog. What cuts a session off (a deploy, a runtime update) takes
 * everything the object holds in memory with it; its storage stays, and the
 * alarm in it. So an alarm at work keeps the alarm DEADMAN_MS ahead of
 * itself, moving it on every WATCH_EVERY_MS: after a cut the next session
 * starts within DEADMAN_MS, while the offers are still listed, and resumes
 * as after any restart. Sessions cut off one after another, each before it
 * had run for PROVEN_MS, come further apart, up to DEADMAN_MAX_MS: whatever
 * cuts every one of them as it starts is then met a few times an hour, not
 * a hundred, and a bot that cannot stay up does not stay listed.
 *
 * A cut does not always end the Worker's process: Cloudflare can reset the
 * object in place, and what a module keeps then outlives everything the
 * object ran. So the fleet keeps nothing in a module, and the kit's marks
 * of the signing flows under way (one per trade) are the fleet's own, new
 * with each instance: a flow cut off with its session leaves no mark that
 * would refuse that trade's next step for ever.
 *
 * A session's end waits for each bot's last step (a Base transaction can
 * take minutes to be mined). Meanwhile a bot whose session has already
 * ended goes on in a short extra session, rather than wait idle for the
 * slowest bot (up to OVERLAP_MS after the end).
 *
 * Its state, per bot (this object's key-value storage, `bot:<name>`):
 *   stopped   no session; the bot holds no offer (or was halted)
 *   running   a session runs it, or will within seconds
 *   stopping  its sessions cancel its offers, take nothing, and finish its
 *             trades, as after one Ctrl-C; then it is stopped
 * A session that fails (an RPC that does not answer, a secret not set yet)
 * is tried again after a growing wait (BACKOFF_MS to BACKOFF_MAX_MS): the
 * bot's state does not change, so fixing the cause is enough.
 *
 * A running bot whose entry leaves bots.json, or whose config can no longer
 * be used, is never left with its trades unattended, nor resumed later
 * without a new start: it stops, with the config it last ran with (kept as
 * `cfg:<name>`), cancelling its offers and finishing its trades; then it
 * needs a new start, with its dry run and, on mainnet, its yes.
 *
 * Offers that track SOUL's price (an entry's `track`, examples/soul-price.ts).
 * The fleet has one PriceReader, this instance's own (never the module's),
 * made at its first use: every bot's sessions, its dry runs and status share
 * it, so each price source is read once per its pace for the whole fleet,
 * however many bots track it. It reads through the host's fetch alone (a
 * host without one reads no price), with the Worker-wide keys
 * COINMARKETCAP_KEY and COINGECKO_KEY when they are set: optional, never
 * part of a bot's secrets, never in a line. What it reads is kept in the
 * object's storage (kv `feed`), so the next session, and the object after a
 * cut, carry on from it: no source is read before its time (save one that
 * takes a key, at a new instance: with a key set now, when its last read
 * sent none or was refused, so a key just set is tried without a wait; with
 * none set now, when its last read sent one, so a source whose key was
 * deleted is read without it at once), and a failure already said is not
 * said again at every session.
 * What a read says of a source goes to the lines of every bot that reads
 * that source. A dry run reads the sources that are due, and shows the
 * others as the feed keeps them, with their times.
 * Each price step leaves the state of the bot's tracked entries in kv
 * `track:<name>`, for status (a stop leaves them with no price and no
 * offer, once its offers are cancelled).
 *
 * The control calls (worker.ts serves them, behind the control token):
 *   status, logs     what each bot is doing, and its latest lines
 *   dryRun           what a bot would list and take; sends nothing (a stopped bot only)
 *   start            the preflight, then running (mainnet: only with the start's
 *                    own yes, {"mainnet": true}, and KIT_ALLOW_MAINNET = "1")
 *   prices           new prices for the entries whose range in bots.json allows them
 *   stop             stopping: cancel the offers, finish the trades, then stopped
 *   halt             stopped at once, its trades left where they are (as two Ctrl-C)
 * The configs are bots.json, deployed with the Worker. A call changes nothing
 * of them but prices, and those only inside the ranges bots.json gives
 * (prices.ts). Such prices are kept in kv `prices:<name>`: the session that
 * runs the bot has them at once (its trade() takes them up with no restart),
 * and so does every session after it, until a call takes them back or a
 * deploy changes a price of the bot.
 */
import { NO_API_KEY_TEXT, P2P_CONFIG, SqlBackend, networkProblem, tokenOf, newSignGuards, type HostedKitOptions, type SqlDatabase } from '../../src/index.js';
import { redact } from '../../src/redact.js';
import {
  parseHostedConfig, trade, printPreflight, dryRunRest, readOnlyTransports, explain, describeOffer, plainAmount, trackedSources, usdText, SESSION_PAUSED, SIZE_EVERY_S,
  type BotKit, type HostedBotConfig, type SignalSource, type TrackedStatus
} from '../../examples/seller-bot.js';
import {
  PriceReader, KEYED_SOURCES, SAY_AGAIN_MS,
  type FailKind, type FeedState, type FeedStore, type PriceKeys, type TrackSource
} from '../../examples/soul-price.js';
import type { ConfigFeed } from '../../examples/live-prices.js';
import { givePrices, keptPrices, priceMoves, priceRows, standing, withPrices, PricesRefused, type GivenPrice, type GivenPrices, type PriceRow } from './prices.js';

// ── Timing ───────────────────────────────────────────────────────────────────

/**
 * One session. An alarm runs for 15 minutes at most, and when a session ends,
 * run() first finishes the step it is in: a Base transaction waits up to
 * 3 minutes to be mined, and an approve then a lock up to twice that. Six
 * minutes leaves room for that inside the limit.
 */
export const SESSION_MS = 6 * 60_000;
/**
 * After a session's end, while a bot still finishes its last step, the bots
 * whose session has ended go on in extra sessions, up to this long after
 * the end: the alarm's work stays well inside its 15 minutes.
 */
export const OVERLAP_MS = 2 * 60_000;
/**
 * The watchdog: an alarm at work keeps the alarm this far ahead of itself.
 * Should its sessions be cut off (a deploy, a runtime update), the next ones
 * start this soon after the cut at the latest (later only after cuts in a
 * row, below). An offer has a heartbeat every 20 s and stays listed for
 * 90 s without one, so the offers stay listed, and a trade under way is in
 * hand again well before a deadline.
 */
export const DEADMAN_MS = 30_000;
/** How often an alarm at work moves the alarm on (each move is one small write to the object's storage). */
export const WATCH_EVERY_MS = 10_000;
/**
 * Cuts in a row: an alarm is cut off, and so is each one that follows it,
 * before it has been at work for PROVEN_MS. The first CUTS_IN_A_ROW cuts of
 * a row are each followed within DEADMAN_MS (deploys do come in a row). From
 * then on the watchdog is twice as long after each further cut, up to
 * DEADMAN_MAX_MS (an alarm's 15 minutes, and a little: what the wait was
 * after every cut before the watchdog was short). An alarm that has been at
 * work for PROVEN_MS has shown that the bots can run: the row is over, the
 * count starts again (a cut of this alarm is the first of the next row), and
 * its own watchdog is DEADMAN_MS from then on. So deploys a few minutes
 * apart are each followed within DEADMAN_MS, however many, and only what
 * cuts an alarm within its first minute, again and again, is met ever more
 * rarely.
 */
export const CUTS_IN_A_ROW = 3;
export const PROVEN_MS = 60_000;
export const DEADMAN_MAX_MS = 15 * 60_000 + 30_000;
/** The next session starts this soon after one ends. */
export const NEXT_MS = 1_000;
/** A bot started while a session runs joins it, while at least this much of it is left. */
export const MIN_JOIN_MS = 30_000;
/** How often a running session looks for bots to join it. */
export const JOIN_POLL_MS = 2_000;
/** After a failed session the bot waits this long, doubled after each further failure, up to BACKOFF_MAX_MS. */
export const BACKOFF_MS = 60_000;
export const BACKOFF_MAX_MS = 15 * 60_000;
/** Lines kept per bot for status and logs (the platform's logs keep them all). */
export const LOG_LINES = 400;
/**
 * The Worker, as the kits' preflight (createHostedKit's `host`) and the dry
 * run's board lines (dryRunRest's) name the host the bots run on: a board
 * that gets no answer is "The Worker cannot reach the board at ...: check
 * the api setting, and try again in a few minutes.", never this machine,
 * whose internet connection and proxy a Worker's owner has no way to set.
 */
export const HOST_NAME = 'the Worker';

// ── The host ─────────────────────────────────────────────────────────────────

/** The fleet's timing (the constants above); a test may shorten it. */
export interface FleetTiming {
  sessionMs: number;
  overlapMs: number;
  deadmanMs: number;
  deadmanMaxMs: number;
  provenMs: number;
  watchEveryMs: number;
  nextMs: number;
  minJoinMs: number;
  joinPollMs: number;
  backoffMs: number;
  backoffMaxMs: number;
}

const TIMING: FleetTiming = Object.freeze({
  sessionMs: SESSION_MS, overlapMs: OVERLAP_MS, deadmanMs: DEADMAN_MS, deadmanMaxMs: DEADMAN_MAX_MS, provenMs: PROVEN_MS, watchEveryMs: WATCH_EVERY_MS, nextMs: NEXT_MS,
  minJoinMs: MIN_JOIN_MS, joinPollMs: JOIN_POLL_MS, backoffMs: BACKOFF_MS, backoffMaxMs: BACKOFF_MAX_MS
});

/** What the fleet needs of a kit: what the runner uses (BotKit), and the kit's addresses. */
export type FleetKit = BotKit;

/** What the fleet needs of its Durable Object (worker.ts), or of a test. */
export interface FleetHost {
  /** The object's SQLite: the bots' stores (ctx.storage.sql). */
  readonly sql: SqlDatabase;
  /** The object's key-value storage, for the fleet's own small state (ctx.storage.kv). */
  readonly kv: { get(key: string): unknown; put(key: string, value: unknown): void; delete(key: string): boolean; keys(prefix: string): string[] };
  setAlarm(at: number): void | Promise<void>;
  getAlarm(): number | null | Promise<number | null>;
  deleteAlarm(): void | Promise<void>;
  /** The Worker's vars and secrets. */
  readonly env: Readonly<Record<string, unknown>>;
  /** Builds a bot's kit: createHostedKit (tests: a fake). */
  makeKit(o: HostedKitOptions): Promise<FleetKit>;
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  /** Every line, for the platform's logs (console.log). */
  print(line: string): void;
  /**
   * The fetch of every request a kit sends (the board, both chains), and of the fleet's reads of SOUL's price:
   * worker.ts gives one that never follows a redirect (fetch.ts). Without one, no price is read at all.
   */
  readonly fetch?: typeof fetch;
  /** For tests only: shorter sessions and waits (the defaults are the constants above). */
  readonly timing?: Partial<FleetTiming>;
}

// ── The bots of bots.json ────────────────────────────────────────────────────

/** A bot of bots.json: its config, or why it cannot run. */
export interface BotDef {
  readonly name: string;
  /** Its secrets' prefix: "market" -> MARKET_PHA_KEY, MARKET_BASE_KEY, MARKET_API_KEY, MARKET_STORE_KEY. */
  readonly prefix: string;
  readonly cfg: HostedBotConfig | null;
  readonly error: string | null;
  /** Not a bot of bots.json (or its config there cannot be used): it stops, with the config it last ran with. */
  readonly orphan?: boolean;
}

export interface Bots {
  readonly list: readonly BotDef[];
  /** Why bots.json as a whole cannot be used, or null. */
  readonly error: string | null;
}

const NAME_RE = /^[a-z][a-z0-9-]{0,30}$/;

/** A bot's secrets' prefix: its name in capitals, "-" as "_". */
export const prefixOf = (name: string) => name.toUpperCase().replace(/-/g, '_');

/** A secret's value, or undefined when it is not set (or empty). */
function secret(env: Readonly<Record<string, unknown>>, name: string): string | undefined {
  const v = env[name];
  return typeof v === 'string' && v.trim() ? v : undefined;
}

/**
 * The bots of bots.json: an object of bot names (lower case letters, digits
 * and "-") and their configs, each checked as parseHostedConfig checks one.
 * A config that does not pass is kept with its error, so that status shows
 * it; that bot cannot start until bots.json is fixed and deployed again.
 * Whether a config can be used never depends on the secrets: an API key that
 * an instant offer needs is checked with the secrets (a start refuses, a
 * session waits), so npm run check-config and the Worker agree.
 */
export function loadBots(raw: unknown): Bots {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { list: [], error: 'bots.json is a JSON object of bot names and their configs: {"market": {...}}.' };
  const list: BotDef[] = [];
  for (const [name, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!NAME_RE.test(name)) return { list: [], error: `bots.json: "${redact(name, 40)}" is not a bot name (a lower case letter, then up to 30 lower case letters, digits or "-").` };
    const prefix = prefixOf(name);
    try {
      const cfg = parseHostedConfig(v, { apiKey: true });
      list.push({ name, prefix, cfg, error: null });
    } catch (e) {
      list.push({ name, prefix, cfg: null, error: explain(e) });
    }
  }
  if (list.length === 0) return { list, error: 'bots.json names no bot.' };
  return { list, error: null };
}

/**
 * The bots as the Worker gets them: the text of its BOTS_CONFIG secret,
 * which npm run deploy uploads from your bots.json. bots.json stays on your
 * machine and out of the repository: it holds your prices, your limits and,
 * with a Base RPC of your own, that RPC's key.
 */
export function loadBotsConfig(text: unknown): Bots {
  if (typeof text !== 'string' || !text.trim()) {
    return { list: [], error: 'No bots yet: the BOTS_CONFIG secret is not set. Make bots.json from bots.example.json, then npm run deploy, which uploads it as BOTS_CONFIG.' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { list: [], error: 'The BOTS_CONFIG secret is not JSON. Check bots.json with npm run check-config, then npm run deploy.' };
  }
  return loadBots(raw);
}

// ── State ────────────────────────────────────────────────────────────────────

export type Mode = 'stopped' | 'running' | 'stopping';

export interface BotState {
  mode: Mode;
  /** When the mode last changed (ms). */
  since: number;
  /** Why it stopped: a clean stop, a halt. */
  note?: string;
  /** The start said yes to mainnet. */
  mainnet?: boolean;
  /** After a failed session: no session before this (ms). */
  retryAt?: number;
  /** Failed sessions in a row. */
  failures?: number;
  /** Why the last session failed. */
  lastError?: string;
  /** It left bots.json (or its config there cannot be used) while it ran. */
  orphan?: boolean;
}

interface Snapshot {
  at: number;
  address: { pha: string; base: string };
  openOffers: number[];
  /** Each open offer in words, with the amount it was listed at ("#6 buy 163.28 C"). */
  listed: string[];
  trades: Array<{ id: number; status: string }>;
}

/** A control call's answer: worker.ts sends `body` as JSON with `status`. */
export interface Reply {
  status: number;
  body: { ok: boolean; [k: string]: unknown };
}

const reply = (status: number, body: Record<string, unknown>): Reply => ({ status, body: { ok: status < 400, ...body } });

/** Where trade() and the runner hear a stop: the fleet sends SIGTERM for a bot's stop. */
class Signals implements SignalSource {
  readonly #fns = new Set<() => void>();
  on(_e: 'SIGINT' | 'SIGTERM', fn: () => void): this { this.#fns.add(fn); return this; }
  off(_e: 'SIGINT' | 'SIGTERM', fn: () => void): this { this.#fns.delete(fn); return this; }
  emit(): void { for (const fn of [...this.#fns]) fn(); }
}

/** The way into a running session for a config with new prices: the session's trade() asks here at every turn, and is woken when one comes. */
class NewerConfig implements ConfigFeed {
  #newest: HostedBotConfig | null = null;
  #wake: () => void = () => undefined;
  give(cfg: HostedBotConfig): void {
    this.#newest = cfg;
    this.#wake();
  }
  next(): HostedBotConfig | null {
    const cfg = this.#newest;
    this.#newest = null;
    return cfg;
  }
  woken(wake: () => void): void { this.#wake = wake; }
}

interface Live { readonly end: AbortController; readonly signals: Signals; readonly config: NewerConfig; readonly startedAt: number }

/**
 * The note an alarm keeps in the object's storage while it is at work (kv `work`), and removes at its end. An alarm
 * that finds one at its start comes after one that never reached its end: its sessions were cut off. `cuts` counts
 * the alarms cut off one after another before the one at work; an alarm that has been at work for PROVEN_MS sets
 * it back to 0.
 */
interface Work { cuts: number }
const WORK = 'work';
/** The count of cuts in a row stops here: far past where the watchdog has reached DEADMAN_MAX_MS. */
const CUTS_COUNTED = 30;

const usdcOf = (cfg: HostedBotConfig) => P2P_CONFIG[cfg.network].base.usdcSymbol;

/**
 * What the object keeps of a bot's last look at its balances (kv `size:<name>`): `of` is what was sized (sizedOf);
 * `at` the time the next look is counted from (trade() may set it earlier than the look, to look again sooner);
 * `lookedAt` when the look was made and `said` its sentence, for status.
 */
interface Sized { of: string; at: number; lookedAt: number; said: string }

/**
 * What a kept look was made for: the offers, what is held back, and what rebuy keeps for which bids. Another value,
 * and the next session looks at once. rebuy counts only when it names something, so a bot without it keeps the look
 * it had before rebuy came (and a config kept before then, which has no such key, reads as one without it).
 */
const sizedOf = (cfg: HostedBotConfig): string => {
  const rebuy = cfg.rebuy ?? {};
  return JSON.stringify(Object.keys(rebuy).length > 0 ? [cfg.offers, cfg.holdBack ?? {}, rebuy] : [cfg.offers, cfg.holdBack ?? {}]);
};

/** A time in ms as ISO text, or null when it is not one. */
const isoOf = (ms: unknown): string | null => (typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null);

/** The fleet's feed of SOUL's price in the object's storage (kv `feed`): what its one PriceReader keeps of each source, for all of its bots. */
const FEED = 'feed';

/**
 * The Worker-wide secrets of the price sources that take a key: one key per
 * source for the whole fleet, whatever the number of bots that read it.
 * Optional; never a bot's own secret (a start never waits for one).
 */
export const PRICE_KEY_SECRETS: Readonly<Record<keyof PriceKeys, string>> = Object.freeze({ coinmarketcap: 'COINMARKETCAP_KEY', coingecko: 'COINGECKO_KEY' });

/** Whether a config has an entry that tracks SOUL's price (`track`). */
export const tracksPrice = (cfg: Pick<HostedBotConfig, 'offers'>): boolean => cfg.offers.some((w) => w.track !== undefined);

/** What a kept price step was made for: the offers. Another value, and status shows none until the next session's first step. */
const trackedOf = (cfg: HostedBotConfig): string => JSON.stringify(cfg.offers);

/** What the object keeps of a bot's last price step (kv `track:<name>`): `of` is the config it was made for (trackedOf). */
interface Tracked { of: string; at: number; entries: TrackedStatus['entries'] }

/** One price source of a bot, for status: its key, its last reading, its failure, and its next read. */
export interface PricingSource {
  name: TrackSource;
  /** 'set': the Worker's secret holds a key for it; 'none': it takes one, and none is set; 'n/a': it takes none. */
  key: 'set' | 'none' | 'n/a';
  /**
   * Whether its last read, good or failed, sent a key (never the key): with `key` 'set' and this false, the key set
   * now has not been sent yet; with `key` 'none' and this true, the key it sent is set no more (its next look reads
   * it without one). One fact, whichever key: after a key is put in place of another, true names the old key's read
   * until the new one is first sent. False before its first read, and for a source that takes none.
   */
  lastWithKey: boolean;
  /** Its last good reading, USD per SOUL (8 decimals), or null before the first. */
  usd: string | null;
  /** That reading's time (ISO): an aggregator's own time, or the read time when its own is ahead of the clock; an exchange's read time; or null. */
  at: string | null;
  /** Why its last read gave no fresh price, and since when (ISO); null while it reads well. */
  failing: { kind: FailKind; since: string } | null;
  /**
   * When it is read next (ISO), never before now (a source that is due is read at its bot's next look): null unless
   * the bot runs, as a stopped bot reads nothing.
   */
  nextAt: string | null;
}

/** A bot's prices, for status: its sources as the fleet's feed keeps them, and its last price step (null: none kept for its config now). */
export interface Pricing {
  usdc: string;
  sources: PricingSource[];
  tracked: { at: string; entries: TrackedStatus['entries'] } | null;
}

/** A bot with a config to run. */
type Runnable = BotDef & { cfg: HostedBotConfig };

// ── The fleet ────────────────────────────────────────────────────────────────

export class Fleet {
  readonly #host: FleetHost;
  readonly #bots: Bots;
  /** Every bot the fleet knows: those of bots.json, then those that left it while running (orphans). */
  readonly #defs = new Map<string, BotDef>();
  /** Starts whose preflight runs now; a stop or a halt meanwhile cancels the start. */
  readonly #starting = new Map<string, { cancelled: 'stop' | 'halt' | null }>();
  readonly #logs = new Map<string, string[]>();
  readonly #live = new Map<string, Live>();
  readonly #snaps = new Map<string, Snapshot>();
  /** Bots whose store a control call (a dry run, a start's preflight) has open right now. */
  readonly #busy = new Set<string>();
  readonly #startedAt: number;
  readonly #t: FleetTiming;
  /** The alarm at work in this instance, with how far ahead of itself it keeps the alarm (now); null between alarms. */
  #work: { deadmanMs: number } | null = null;
  /**
   * The marks of the signing flows under way in this instance's kits. This instance's own, not the module's: an
   * object reset in place keeps its modules, and a flow that was cut off with it never removes its mark.
   */
  readonly #signGuards = newSignGuards();
  /**
   * The one reader of SOUL's price for every bot of this instance (#prices), made at its first use. This instance's
   * own, as the marks are: an object reset in place keeps its modules, and must not keep a look that was cut off.
   */
  #reader: PriceReader | null = null;
  /** Whether the price feed's last write to the object's storage failed, and when such a failure was last said. */
  #feedFailing = false;
  #feedSaidAt = Number.NEGATIVE_INFINITY;

  constructor(host: FleetHost, bots: Bots) {
    this.#host = host;
    this.#bots = bots;
    this.#startedAt = host.now();
    this.#t = { ...TIMING, ...(host.timing ?? {}) };
    for (const d of bots.list) this.#defs.set(d.name, d);
    this.#adoptOrphans();
    this.#adoptPrices();
  }

  /**
   * The bots that run (or stop) in this object's storage but have no usable
   * config in the bots.json deployed now: each stops with the config it last
   * ran with, and then needs a new start. One kept without any config (it
   * never ran a session) is stopped, and status says so.
   */
  #adoptOrphans(): void {
    for (const name of this.#host.kv.keys('bot:').map((k) => k.slice(4))) {
      const def = this.#defs.get(name);
      if (def?.cfg) continue;
      const st = this.#state(name);
      if (st.mode === 'stopped' && !st.orphan) continue;
      const why = def ? `its config in bots.json cannot be used (${def.error})` : 'its entry left bots.json';
      const last = this.#host.kv.get(`cfg:${name}`) as HostedBotConfig | undefined;
      this.#defs.set(name, { name, prefix: prefixOf(name), cfg: last ?? null, error: def?.error ?? 'not in bots.json', orphan: true });
      if (st.mode === 'stopped') continue;
      if (last) {
        if (st.mode === 'running' || !st.orphan) {
          this.#setState(name, { ...st, mode: 'stopping', since: this.#host.now(), orphan: true, note: `It was ${st.mode}, and ${why}: it stops with the config it last ran with (its offers cancelled, its trades finished), then needs a new start.` });
          this.#line(name, `[${name}] ${why[0]!.toUpperCase()}${why.slice(1)}: it stops with the config it last ran with, cancelling its offers and finishing its trades.`);
        }
      } else {
        this.#setState(name, { ...st, mode: 'stopped', since: this.#host.now(), orphan: true, note: `It was ${st.mode}, and ${why}; no config of it is kept, so it cannot stop cleanly: its trades wait in its store. Put its entry back (fixed), deploy, then start it again.` });
      }
    }
  }

  // ── Prices given by a call (prices.ts) ───────────────────────────────────

  /** What is kept of the prices calls gave a bot, or null. */
  #keptPrices(name: string): GivenPrices | null {
    const v = this.#host.kv.get(`prices:${name}`) as GivenPrices | undefined;
    return v && Array.isArray(v.given) && Array.isArray(v.own) ? v : null;
  }

  /** Keep the prices calls gave a bot, with the config they were given for; none: nothing is kept. */
  #keepPrices(name: string, cfg: HostedBotConfig, given: readonly GivenPrice[]): void {
    if (given.length > 0) this.#host.kv.put(`prices:${name}`, keptPrices(cfg, given));
    else this.#host.kv.delete(`prices:${name}`);
  }

  /** The prices calls gave the bot that count now. (An orphan has none: the config it last ran with holds its prices.) */
  #given(def: BotDef): GivenPrice[] {
    return def.cfg && !def.orphan ? standing(this.#keptPrices(def.name), def.cfg).given : [];
  }

  /** The bot's config as it trades now: bots.json's, with the prices calls gave in their entries. */
  #configOf(def: Runnable): HostedBotConfig {
    return withPrices(def.cfg, this.#given(def));
  }

  /**
   * The kept prices held against the bots.json deployed now, once per
   * instance (a deploy makes a new one). Those that count no longer are
   * forgotten for good, and the bot's lines say so; those of a bot that left
   * bots.json go with it. While a bot's config cannot be used there is
   * nothing to hold them against: they wait until it is put right.
   */
  #adoptPrices(): void {
    if (this.#bots.error) return;
    for (const name of this.#host.kv.keys('prices:').map((k) => k.slice(7))) {
      const def = this.#bots.list.find((b) => b.name === name);
      if (def && !def.cfg) continue;
      const kept = this.#keptPrices(name);
      if (!def?.cfg || !kept) {
        this.#host.kv.delete(`prices:${name}`);
        continue;
      }
      const { given, gone } = standing(kept, def.cfg);
      if (JSON.stringify(kept) !== JSON.stringify(keptPrices(def.cfg, given))) this.#keepPrices(name, def.cfg, given);
      for (const g of gone) this.#line(name, `[${name}] The price a call gave ${g.entry}, ${g.price}, counts no longer: ${g.why}.${g.botsJson !== null ? ` The price in bots.json counts: ${g.botsJson}.` : ''}`);
    }
  }

  // ── Lines ────────────────────────────────────────────────────────────────

  #line(name: string, text: string): void {
    const line = `${new Date(this.#host.now()).toISOString().replace(/\.\d{3}Z$/, 'Z')} ${redact(text, 2000)}`;
    const ring = this.#logs.get(name) ?? [];
    ring.push(line);
    if (ring.length > LOG_LINES) ring.splice(0, ring.length - LOG_LINES);
    this.#logs.set(name, ring);
    this.#host.print(`[${name}] ${line}`);
  }

  /** The runner's lines (they say [<bot>]). */
  #sayer(name: string): (l: string) => void {
    return (l) => this.#line(name, `[${name}] ${l}`);
  }

  /** The kit's lines (they say [kit] or [store]). */
  #kitLog(name: string): (l: string) => void {
    return (l) => this.#line(name, l);
  }

  // ── State ────────────────────────────────────────────────────────────────

  #state(name: string): BotState {
    const v = this.#host.kv.get(`bot:${name}`) as BotState | undefined;
    return v && typeof v === 'object' && (v.mode === 'stopped' || v.mode === 'running' || v.mode === 'stopping') ? { ...v } : { mode: 'stopped', since: 0 };
  }

  #setState(name: string, s: BotState): void {
    this.#host.kv.put(`bot:${name}`, s);
  }

  /**
   * The bot, or why a call about it cannot go on. A start or a dry run needs
   * the bot's config in bots.json (`fromBotsJson`); a stop or a halt also
   * reaches a bot that left it while it ran (an orphan).
   */
  #usable(name: string, o: { fromBotsJson: boolean }): { def: Runnable } | { reply: Reply } {
    const def = this.#defs.get(name);
    if (!def) {
      if (this.#bots.error) return { reply: reply(500, { error: this.#bots.error }) };
      return { reply: reply(404, { error: `No bot "${redact(name, 40)}" in bots.json (it has: ${this.#bots.list.map((b) => b.name).join(', ')}).` }) };
    }
    if (def.orphan && o.fromBotsJson) {
      return { reply: reply(409, { error: `"${name}" is not in the bots.json deployed now, or its config there cannot be used (${def.error}). Put its entry back (fixed) and deploy first.` }) };
    }
    if (!def.cfg) return { reply: reply(409, { error: `The config of "${name}" in bots.json cannot be used: ${def.error}` }) };
    return { def: def as Runnable };
  }

  /** Why the bot's secrets cannot be used now, or null. */
  #secretsProblem(def: BotDef): string | null {
    const missing = [`${def.prefix}_PHA_KEY`, `${def.prefix}_BASE_KEY`].filter((n) => secret(this.#host.env, n) === undefined);
    if (missing.length) return `Set the secret${missing.length > 1 ? 's' : ''} ${missing.join(' and ')} first: the bot's key files, as they are (npx wrangler secret put ${missing[0]} < keys/...json).`;
    if (def.cfg?.offers.some((w) => w.mode === 'instant') && secret(this.#host.env, `${def.prefix}_API_KEY`) === undefined) {
      return `Set the secret ${def.prefix}_API_KEY first: an instant offer needs an API key the owner flagged for instant offers.`;
    }
    return null;
  }

  /** The kit's options for a bot: its keys, API key and store key from the secrets; its store in this object's SQLite. */
  #kitOptions(def: Runnable, o: { mainnet: boolean; log: (l: string) => void; internals?: HostedKitOptions['internals'] }): HostedKitOptions {
    const cfg = def.cfg;
    const env = this.#host.env;
    const p = def.prefix;
    const apiKey = secret(env, `${p}_API_KEY`);
    return {
      network: cfg.network,
      api: cfg.api,
      ...(cfg.phaRpc ? { phaRpc: cfg.phaRpc } : {}),
      ...(cfg.baseRpc ? { baseRpc: cfg.baseRpc } : {}),
      claimMode: cfg.claimMode,
      usePermit: cfg.usePermit,
      ...(o.mainnet ? { allowMainnet: true } : {}),
      env: { KIT_ALLOW_MAINNET: typeof env.KIT_ALLOW_MAINNET === 'string' ? env.KIT_ALLOW_MAINNET : undefined },
      keys: {
        pha: secret(env, `${p}_PHA_KEY`) ?? '', base: secret(env, `${p}_BASE_KEY`) ?? '',
        names: { pha: `${p}_PHA_KEY`, base: `${p}_BASE_KEY` }
      },
      store: new SqlBackend(this.#host.sql, { network: cfg.network, name: def.name, where: `durable-object:${def.name}/${cfg.network}` }),
      storeKey: secret(env, `${p}_STORE_KEY`)?.trim() ?? null,
      ...(apiKey ? { apiKey } : {}),
      host: HOST_NAME,
      log: o.log,
      // No long-polls: a Worker holds at most six requests waiting for their answer's headers at once, and a held
      // long-poll would make a chain read wait behind it. Plain polls every 5 s keep the offers listed (90 s).
      internals: { pollWaitS: 0, argv: [], signGuards: this.#signGuards, ...this.#fetches(), ...(o.internals ?? {}) }
    };
  }

  /** The host's fetch for the board and both chains, when it gives one. */
  #fetches(): { fetch?: typeof fetch; rpcFetch?: typeof fetch } {
    return this.#host.fetch ? { fetch: this.#host.fetch, rpcFetch: this.#host.fetch } : {};
  }

  /** When each of the bot's recurring orders is next due, kept across sessions (for the config deployed now). */
  #takeDue(def: Runnable) {
    const key = `due:${def.name}`;
    const of = JSON.stringify(def.cfg.take);
    return {
      load: (): number[] => {
        const v = this.#host.kv.get(key) as { of?: string; due?: unknown } | undefined;
        return v && v.of === of && Array.isArray(v.due) ? v.due.filter((x): x is number => typeof x === 'number') : [];
      },
      save: (due: readonly number[]): void => { this.#host.kv.put(key, { of, due: [...due] }); }
    };
  }

  /**
   * When the bot's offers were last sized from the balances (sizeFromBalances), kept across sessions for the config
   * deployed now: without it every session, about ten an hour, would look at the balances at its start. A changed
   * offer, holdBack or rebuy makes the next session look at once. The look's own time and sentence (with rebuy, what
   * it keeps) are kept for status.
   */
  #sized(def: Runnable) {
    const key = `size:${def.name}`;
    const of = sizedOf(def.cfg);
    return {
      load: (): number | null => {
        const v = this.#host.kv.get(key) as Sized | undefined;
        return v && v.of === of && typeof v.at === 'number' && Number.isFinite(v.at) ? v.at : null;
      },
      save: (at: number, said?: string): void => { this.#host.kv.put(key, { of, at, lookedAt: this.#host.now(), said: said ?? '' } satisfies Sized); }
    };
  }

  /** Forget when the bot's offers were last sized: its next session with sizeFromBalances looks at once. */
  #unsized(name: string): void {
    if (this.#host.kv.get(`size:${name}`) !== undefined) this.#host.kv.delete(`size:${name}`);
  }

  /**
   * For status: how often a bot with sizeFromBalances looks at its balances, its last look with what it said, and
   * the next one. No look is kept (none yet, a start since, or the config changed): the next session looks.
   */
  #sizing(name: string, cfg: HostedBotConfig): { everyS: number; lastLookAt: string | null; nextLookAt: string | null; lastLook: string | null } {
    const everyS = cfg.sizeEveryS ?? SIZE_EVERY_S;
    const v = this.#host.kv.get(`size:${name}`) as Sized | undefined;
    if (!v || v.of !== sizedOf(cfg) || isoOf(v.at) === null) return { everyS, lastLookAt: null, nextLookAt: null, lastLook: null };
    return { everyS, lastLookAt: isoOf(v.lookedAt), nextLookAt: isoOf(v.at + everyS * 1000), lastLook: typeof v.said === 'string' && v.said ? v.said : null };
  }

  // ── SOUL's price (`track`) ───────────────────────────────────────────────

  /**
   * The fleet's one reader of SOUL's price, made at its first use: it reads
   * through the host's fetch alone (none: it reads nothing, and never falls
   * back on another), with the Worker-wide keys, trimmed (an empty one is
   * none), and keeps what it reads in the object's storage (kv `feed`). What
   * a read says of its source (a failure, the source read again) goes to
   * every bot whose entries read that source, whichever bot's look (or dry
   * run) made the read: the feed is theirs alike, and says each thing once.
   */
  #prices(): PriceReader {
    if (this.#reader) return this.#reader;
    const keys: PriceKeys = {};
    for (const [s, name] of Object.entries(PRICE_KEY_SECRETS) as Array<[keyof PriceKeys, string]>) {
      const key = secret(this.#host.env, name)?.trim();
      if (key) keys[s] = key;
    }
    this.#reader = new PriceReader({
      ...(this.#host.fetch ? { fetch: this.#host.fetch } : {}), keys, now: () => this.#host.now(), store: this.#feedStore(keys),
      onLine: (s, line) => this.#sayTo(this.#trackersOf(s), line)
    });
    return this.#reader;
  }

  /**
   * Where the reader keeps the feed: kv `feed`. A write that fails changes
   * nothing for the bots (the reader keeps its state in memory, and its next
   * write tries again); it is said to the bots that track a price as it
   * starts to fail, at most once an hour.
   *
   * A key may be new to the feed, or gone from it: setting or deleting a
   * secret deploys the Worker anew, and so makes the instance whose reader
   * loads it. A source that takes a key, with one set now, is due at once (at
   * the next look, rather than once its pace or the wait its failures set is
   * over) when its last read was made without a key, or was refused: a key
   * just set, or one put in place of a key that was refused, is tried without
   * a wait. A source whose last read was made with a key, and was not refused,
   * keeps its pace or its wait (rate limited: that key's quota used up, say),
   * whatever makes the new instance (an eviction, a restart, a deploy). A
   * source with no key set now is due at once when its last read sent one
   * (its key deleted): its next look reads it once without a key, rather than
   * after the wait that key's failures set; one whose last read sent none
   * keeps its pace or its wait. The rest of its state stays, so a failure the
   * same as before is not said again. Nothing that comes from a key is kept:
   * only whether a read sent one.
   */
  #feedStore(keys: PriceKeys): FeedStore {
    return {
      load: () => {
        const v = this.#host.kv.get(FEED) as FeedState | undefined;
        if (!v || typeof v !== 'object' || !v.sources || typeof v.sources !== 'object') return v ?? null;
        const sources = { ...v.sources };
        const now = this.#host.now();
        for (const s of KEYED_SOURCES) {
          const st = sources[s];
          if (!st || typeof st !== 'object') continue;
          const sent = st.keyed === true;
          if (keys[s as keyof PriceKeys]) {
            const refused = !!st.failing && typeof st.failing === 'object' && st.failing.kind === 'refused';
            if (!sent || refused) sources[s] = { ...st, nextAt: now };
          } else if (sent) {
            // Its key deleted: one read without a key at the next look (that read sends none, so a later instance keeps its pace).
            sources[s] = { ...st, nextAt: now };
          }
        }
        return { ...v, sources };
      },
      save: (s) => {
        try {
          this.#host.kv.put(FEED, s);
          this.#feedFailing = false;
        } catch (e) {
          const now = this.#host.now();
          const say = !this.#feedFailing && now - this.#feedSaidAt >= SAY_AGAIN_MS;
          this.#feedFailing = true;
          if (!say) return;
          this.#feedSaidAt = now;
          this.#sayTo(this.#trackers(), `The SOUL price feed could not be kept in the object's storage (${explain(e)}): what it read stays in memory here, and its next write tries again.`);
        }
      }
    };
  }

  /** The bots of bots.json with an entry that tracks a price. */
  #trackers(): string[] {
    return [...this.#defs.values()].filter((d) => !d.orphan && d.cfg && tracksPrice(d.cfg)).map((d) => d.name);
  }

  /** The bots of bots.json with an entry that reads price source `s`. */
  #trackersOf(s: TrackSource): string[] {
    return [...this.#defs.values()].filter((d) => !d.orphan && d.cfg && trackedSources(d.cfg.offers).includes(s)).map((d) => d.name);
  }

  /** Where each price step of the bot's session leaves its tracked entries' state (kv `track:<name>`, for status); a write that fails changes nothing. */
  #tracked(def: Runnable): { save(s: TrackedStatus): void } {
    const key = `track:${def.name}`;
    const of = trackedOf(def.cfg);
    return {
      save: (s: TrackedStatus): void => {
        try {
          this.#host.kv.put(key, { of, at: s.at, entries: s.entries } satisfies Tracked);
        } catch {
          // Status only: the next price step writes it again.
        }
      }
    };
  }

  /** Forget the bot's last price step: it tracks no price now. */
  #untracked(name: string): void {
    if (this.#host.kv.get(`track:${name}`) !== undefined) this.#host.kv.delete(`track:${name}`);
  }

  /**
   * For status: each source the bot's entries track, as the fleet's feed
   * keeps it, with whether its key is set (never the key) and whether its
   * last read sent one, and the bot's last price step for the config deployed
   * now. The next read is named only for a bot that runs (a stopped one reads
   * nothing), and never before now: a source that is due is read at the bot's
   * next look.
   */
  #pricing(name: string, cfg: HostedBotConfig, running: boolean): Pricing {
    const reader = this.#prices();
    const now = this.#host.now();
    const sources = trackedSources(cfg.offers).map((s): PricingSource => {
      const st = reader.state(s);
      return {
        name: s,
        key: KEYED_SOURCES.has(s) ? (reader.keyed(s) ? 'set' : 'none') : 'n/a',
        lastWithKey: st?.keyed === true,
        usd: st?.usd ? usdText(BigInt(st.usd)) : null,
        at: isoOf(st?.at),
        failing: st?.failing ? { kind: st.failing.kind, since: isoOf(st.failing.since) ?? '' } : null,
        nextAt: running && st ? isoOf(Math.max(st.nextAt, now)) : null
      };
    });
    const v = this.#host.kv.get(`track:${name}`) as Tracked | undefined;
    const at = isoOf(v?.at);
    const tracked = v && v.of === trackedOf(cfg) && at !== null && Array.isArray(v.entries) ? { at, entries: v.entries } : null;
    return { usdc: usdcOf(cfg), sources, tracked };
  }

  // ── Sessions ─────────────────────────────────────────────────────────────

  /** One bot's session, ending at `endAt` or when `stop` aborts (or sooner: a clean stop, a halt, a failure). Never throws. */
  async #session(def: Runnable, endAt: number, stop?: AbortSignal): Promise<void> {
    const name = def.name;
    const say = this.#sayer(name);
    const end = new AbortController();
    const onStop = () => end.abort();
    if (stop?.aborted) end.abort();
    else stop?.addEventListener('abort', onStop, { once: true });
    // The session's end, on the host's clock (a test's virtual one); its wait is cut short once the session is over.
    const over = new AbortController();
    void this.#host.sleep(Math.max(0, endAt - this.#host.now()), over.signal).then(() => { if (!over.signal.aborted) end.abort(); });
    const live: Live = { end, signals: new Signals(), config: new NewerConfig(), startedAt: this.#host.now() };
    this.#live.set(name, live);
    // The config this session starts with, its prices as they count now. A call that gives new ones from here on reaches
    // the session itself (live.config).
    const cfg = this.#configOf(def);
    let kit: FleetKit | null = null;
    let failed: string | null = null;
    try {
      const missing = this.#secretsProblem(def);
      if (missing) throw new Error(missing);
      const st = this.#state(name);
      // The config this session runs with: should the bot leave bots.json, it stops with it (#adoptOrphans).
      if (!def.orphan) this.#host.kv.put(`cfg:${name}`, cfg);
      // sizeFromBalances: the time of the last look is kept here. Without the option nothing is kept, so that turning
      // it on looks at once. (An orphan only stops; a config the object kept before this option has no such key.)
      const sizing = !def.orphan && cfg.sizeFromBalances === true;
      if (!sizing) this.#unsized(name);
      // An entry that tracks SOUL's price: the fleet's one reader (each source is read once per its pace for every bot),
      // and the state each price step leaves, for status. A bot that tracks nothing keeps no such state.
      const tracks = tracksPrice(cfg);
      const tracking = tracks && !def.orphan;
      if (!tracking) this.#untracked(name);
      kit = await this.#host.makeKit(this.#kitOptions(def, { mainnet: st.mainnet === true, log: this.#kitLog(name) }));
      const code = await trade(kit, cfg, {
        say, usdc: usdcOf(cfg), now: () => this.#host.now(), sleep: (ms, signal) => this.#host.sleep(ms, signal), signals: live.signals, config: live.config,
        ...(tracks ? { prices: this.#prices() } : {}),
        // The mode is read as trade() starts: a stop asked while the kit was being built is not lost.
        session: {
          until: end.signal, stopping: this.#state(name).mode === 'stopping', takeDue: this.#takeDue(def),
          ...(sizing ? { sized: this.#sized(def) } : {}), ...(tracking ? { tracked: this.#tracked(def) } : {})
        }
      });
      await this.#snapshot(name, kit);
      const now = this.#host.now();
      const after = this.#state(name);
      if (code === SESSION_PAUSED || code === 0) {
        delete after.retryAt;
        delete after.failures;
        delete after.lastError;
      }
      if (code === 0 && after.mode !== 'stopped') {
        const note = after.orphan
          ? 'Stopped cleanly after it left bots.json: its offers are cancelled and every trade of it is finished. Put its entry back and start it to run it again.'
          : 'Stopped cleanly: its offers are cancelled and every trade of it is finished.';
        Object.assign(after, { mode: 'stopped', since: now, note } satisfies Partial<BotState>);
      }
      this.#setState(name, after);
      if (code !== 0 && code !== SESSION_PAUSED) failed = 'run() stopped on a failure (its lines above say why)';
    } catch (e) {
      failed = explain(e);
      say(`This session could not run: ${failed}`);
    } finally {
      over.abort();
      stop?.removeEventListener('abort', onStop);
      if (this.#live.get(name) === live) this.#live.delete(name);
      if (kit) await kit.close().catch((e: unknown) => say(`The kit could not be closed cleanly (${explain(e)}).`));
    }
    if (failed) {
      const st = this.#state(name);
      if (st.mode !== 'stopped') {
        const failures = (st.failures ?? 0) + 1;
        const wait = Math.min(this.#t.backoffMaxMs, this.#t.backoffMs * 2 ** (failures - 1));
        this.#setState(name, { ...st, failures, lastError: failed, retryAt: this.#host.now() + wait });
        say(`The next session tries again in ${Math.round(wait / 1000)} s.`);
      }
    }
  }

  async #snapshot(name: string, kit: FleetKit): Promise<void> {
    try {
      const [offers, trades] = await Promise.all([kit.store.listOffers(), kit.store.listTrades()]);
      this.#snaps.set(name, {
        at: this.#host.now(),
        address: { pha: kit.address.pha, base: kit.address.base },
        openOffers: offers.filter((o) => o.closedAt == null).map((o) => o.id),
        // Each open offer with the amount it was listed at: with sizeFromBalances that is not the config's total.
        listed: offers.filter((o) => o.closedAt == null).map((o) => `#${o.id} ${o.side} ${plainAmount(BigInt(o.tazTotal), tokenOf(o.symbol)?.decimals ?? 0)} ${o.symbol}`),
        trades: trades.filter((t) => !t.endedAt).map((t) => ({ id: t.id, status: t.status ?? 'new' }))
      });
    } catch { /* status shows the previous one */ }
  }

  /** The bots that may start a session ending at `endAt`: running or stopping, not waiting, and with no session (or control call) of theirs running. */
  #joinable(endAt: number): Runnable[] {
    const now = this.#host.now();
    if (endAt - now < this.#t.minJoinMs) return [];
    return [...this.#defs.values()].filter((d): d is Runnable => {
      if (!d.cfg || this.#live.has(d.name) || this.#busy.has(d.name) || this.#starting.has(d.name)) return false;
      const st = this.#state(d.name);
      return st.mode !== 'stopped' && (st.retryAt ?? 0) <= now;
    });
  }

  /**
   * The next alarm: a second from now while a bot runs (or when its wait ends), none while every bot is stopped.
   * While an alarm is at work this does nothing: that alarm keeps the alarm ahead of itself (the watchdog), takes
   * in a bot started meanwhile (#joinable), and sets the next alarm as it ends, from the states as they are then.
   */
  async #schedule(): Promise<void> {
    if (this.#work) return;
    const now = this.#host.now();
    let next: number | null = null;
    for (const d of this.#defs.values()) {
      if (!d.cfg) continue;
      const st = this.#state(d.name);
      if (st.mode === 'stopped') continue;
      const at = Math.max(st.retryAt ?? 0, now + this.#t.nextMs);
      next = next === null ? at : Math.min(next, at);
    }
    if (next === null) {
      // No bot runs: no session comes to take over from one that was cut off, so its note goes too.
      if (this.#host.kv.get(WORK) !== undefined) this.#host.kv.delete(WORK);
      await this.#host.deleteAlarm();
    } else await this.#host.setAlarm(next);
  }

  /** How far ahead of itself an alarm keeps the alarm, after `cuts` alarms cut off one after another before it. */
  #deadman(cuts: number): number {
    return Math.min(this.#t.deadmanMaxMs, this.#t.deadmanMs * 2 ** Math.max(0, cuts - (CUTS_IN_A_ROW - 1)));
  }

  /** One line in the lines of each bot named: what the fleet has to say of the object as a whole. */
  #sayTo(names: Iterable<string>, text: string): void {
    for (const name of names) this.#line(name, `[${name}] ${text}`);
  }

  /**
   * The bots whose session starts with this alarm are told that it comes after one that was cut off. The line
   * speaks of the object, not of the bot's own last session: with several bots, the one that was cut off may have
   * been another's.
   */
  #sayCut(cuts: number, deadmanMs: number, names: Iterable<string>): void {
    const took = cuts === 1
      ? 'The object was cut off in the middle of a session (a deploy, or Cloudflare restarting it): this session takes over.'
      : `The object was cut off in the middle of a session ${cuts} times in a row: this session takes over.`;
    const s = (ms: number) => Math.round(ms / 1000);
    const later = deadmanMs > this.#t.deadmanMs
      ? ` Should it be cut off within the next ${s(this.#t.provenMs)} s too, the next session starts only within ${s(deadmanMs)} s of that; after them, within ${s(this.#t.deadmanMs)} s again.`
      : '';
    this.#sayTo(names, `${took}${later}`);
  }

  /**
   * The alarm: one session of every bot that runs. Until the session's end
   * (`endAt`) every bot that may run joins it. After it, while a bot still
   * finishes its last step, the bots whose session has ended go on in extra
   * sessions, which end once every regular session has ended, and at
   * `endAt + overlapMs` at the latest: no bot waits idle for another.
   */
  async alarm(): Promise<void> {
    const startedAt = this.#host.now();
    if (this.#work) {
      // The platform runs one alarm of an object at a time. Should one ever start while another is at work here,
      // it starts no session and ends none: it moves the watchdog on, as the alarm at work does, and that is all.
      await this.#host.setAlarm(startedAt + this.#work.deadmanMs);
      return;
    }
    // A note left in storage: the alarm before this one never reached its end. Its sessions were cut off. (Whatever
    // the note holds, it is a note; only a whole number in it counts.)
    const left: unknown = this.#host.kv.get(WORK);
    const kept = left !== null && typeof left === 'object' ? (left as { cuts?: unknown }).cuts : undefined;
    const before = typeof kept === 'number' && Number.isSafeInteger(kept) && kept > 0 ? kept : 0;
    const cuts = left === undefined ? 0 : Math.min(CUTS_COUNTED, before + 1);
    const work = { deadmanMs: this.#deadman(cuts) };
    this.#work = work;
    try {
      // The watchdog first: should this alarm's sessions be cut off (a deploy, a runtime update), the next one comes
      // anyway. Only then its note: an alarm that cannot be set starts no session, so none is cut off, and the note
      // stays as it was found for the next try.
      await this.#host.setAlarm(startedAt + work.deadmanMs);
      try {
        this.#host.kv.put(WORK, { cuts } satisfies Work);
      } catch (e) {
        // No session has started, so nothing needs a long watchdog: the next try comes within the short one.
        if (work.deadmanMs > this.#t.deadmanMs) {
          try { await this.#host.setAlarm(startedAt + this.#t.deadmanMs); } catch { /* the alarm stays where it is */ }
        }
        throw e;
      }
      let watchedAt = startedAt;
      // Whether this alarm still counts as one of the cuts in a row, should it be cut off: until it has run for provenMs.
      let counted = cuts > 0;
      // Said once the alarm has been moved to the short distance again, not before.
      let shortAgain = false;
      const endAt = startedAt + this.#t.sessionMs;
      const lastEnd = endAt + this.#t.overlapMs;
      if (cuts > 0) this.#sayCut(cuts, work.deadmanMs, this.#joinable(endAt).map((d) => d.name));
      const regularOver = new AbortController();
      const regular = new Set<Promise<void>>();
      const extra = new Set<Promise<void>>();
      const track = (set: Set<Promise<void>>, p: Promise<void>) => {
        const q: Promise<void> = p.finally(() => { set.delete(q); });
        set.add(q);
      };
      for (;;) {
        const now = this.#host.now();
        if (counted && now - startedAt >= this.#t.provenMs) {
          // This alarm has stayed at work: what cut the ones before it does not cut every alarm as it starts. The
          // count starts again, and a long watchdog is short again from this turn on. A note that cannot be written
          // changes nothing, like a move that fails: the sessions run on, and the next turn tries again.
          try {
            this.#host.kv.put(WORK, { cuts: 0 } satisfies Work);
            counted = false;
          } catch { /* the next turn tries again */ }
          if (!counted && work.deadmanMs !== this.#t.deadmanMs) {
            work.deadmanMs = this.#t.deadmanMs;
            watchedAt = -Infinity;
            shortAgain = true;
          }
        }
        if (now - watchedAt >= this.#t.watchEveryMs) {
          // The watchdog, moved on. A move that fails changes nothing (the alarm stays where it was) and is tried again at the next turn.
          try {
            await this.#host.setAlarm(now + work.deadmanMs);
            watchedAt = now;
            if (shortAgain) {
              shortAgain = false;
              this.#sayTo(this.#live.keys(), `No cut for ${Math.round(this.#t.provenMs / 1000)} s: should the object be cut off now, the next session starts within ${Math.round(work.deadmanMs / 1000)} s again.`);
            }
          } catch { /* the next turn tries again */ }
        }
        if (this.#host.now() < endAt) {
          for (const def of this.#joinable(endAt)) track(regular, this.#session(def, endAt));
        } else if (regular.size > 0) {
          for (const def of this.#joinable(lastEnd)) track(extra, this.#session(def, lastEnd, regularOver.signal));
        }
        if (regular.size === 0) regularOver.abort();
        if (regular.size === 0 && extra.size === 0) break;
        await Promise.race([...regular, ...extra, this.#host.sleep(this.#t.joinPollMs)]);
      }
      // Every session reached its end: nothing was cut off.
      this.#host.kv.delete(WORK);
    } finally {
      // Before the next alarm is set: a control call that comes meanwhile sets it itself again (#schedule).
      if (this.#work === work) this.#work = null;
    }
    await this.#schedule();
  }

  /** The cron's call: an alarm for the bots that should run, should none be set. An alarm at work has one set: its watchdog. */
  async wake(): Promise<void> {
    if ((await this.#host.getAlarm()) === null) await this.#schedule();
  }

  // ── Control calls ────────────────────────────────────────────────────────

  status(): Reply {
    const bots = [...this.#defs.values()].map((d) => {
      const st = this.#state(d.name);
      const snap = this.#snaps.get(d.name);
      const given = this.#given(d);
      const cfg = d.cfg ? withPrices(d.cfg, given) : null;
      return {
        name: d.name,
        network: d.cfg?.network ?? null,
        mode: st.mode,
        since: st.since ? new Date(st.since).toISOString() : null,
        ...(st.note ? { note: st.note } : {}),
        ...(st.lastError ? { lastError: st.lastError, failures: st.failures ?? 0, retryAt: st.retryAt ? new Date(st.retryAt).toISOString() : null } : {}),
        sessionRunning: this.#live.has(d.name),
        ...(d.orphan ? { orphan: true } : {}),
        configError: d.error,
        secrets: this.#secretsProblem(d) ?? 'set',
        // With sizeFromBalances an entry's total is the most it lists, not what is listed.
        offers: cfg ? cfg.offers.map((w) => `${cfg.sizeFromBalances === true ? 'at most ' : ''}${describeOffer(w, usdcOf(cfg))}`) : [],
        // Each fixed price as it counts now: bots.json's, or one a call gave.
        ...(d.cfg && !d.orphan && d.cfg.offers.some((w) => w.price !== undefined) ? { prices: this.#pricesOf(d.cfg, given) } : {}),
        // The next look is named only for a bot that runs: a stopped one has no session, and a start looks at once.
        ...(d.cfg?.sizeFromBalances === true && !d.orphan ? { sizing: { ...this.#sizing(d.name, d.cfg), ...(st.mode === 'running' ? {} : { nextLookAt: null }) } } : {}),
        // An entry that tracks SOUL's price: its sources as the fleet's feed keeps them, and its last price step.
        ...(d.cfg && !d.orphan && tracksPrice(d.cfg) ? { pricing: this.#pricing(d.name, d.cfg, st.mode === 'running') } : {}),
        ...(snap ? {
          address: snap.address, openOffers: snap.openOffers, listedOffers: snap.listed, runningTrades: snap.trades,
          seenAt: new Date(snap.at).toISOString()
        } : {}),
        lastLines: (this.#logs.get(d.name) ?? []).slice(-20)
      };
    });
    return reply(this.#bots.error ? 500 : 200, {
      ...(this.#bots.error ? { error: this.#bots.error } : {}),
      instanceSince: new Date(this.#startedAt).toISOString(),
      kitAllowMainnet: this.#host.env.KIT_ALLOW_MAINNET === '1',
      bots
    });
  }

  /** A bot's fixed prices, for status and a call's answer. */
  #pricesOf(cfg: HostedBotConfig, given: readonly GivenPrice[]): { usdc: string; entries: PriceRow[] } {
    return { usdc: usdcOf(cfg), entries: priceRows(cfg, given) };
  }

  /** The prices calls gave a bot, in one line for its dry run and its start; null: none. */
  #givenWords(cfg: HostedBotConfig, given: readonly GivenPrice[]): string | null {
    const rows = priceRows(cfg, given).filter((r) => r.from === 'call');
    return rows.length > 0 ? `Prices given by a call count: ${rows.map((r) => `${r.entry} at ${r.price} ${usdcOf(cfg)} (bots.json: ${r.botsJson}, given ${r.at})`).join('; ')}.` : null;
  }

  /**
   * New prices for a bot's entries, each inside the range bots.json gives it
   * (prices.ts): kept, and in the hands of the session that runs the bot
   * before this answers. The session reprices its offers within seconds, and
   * a take made before that is still served at the price its taker saw.
   */
  prices(name: string, body: unknown): Reply {
    const u = this.#usable(name, { fromBotsJson: true });
    if ('reply' in u) return u.reply;
    const def = u.def;
    const before = this.#given(def);
    let given: GivenPrice[];
    try {
      given = givePrices(body, def.cfg, before, this.#host.now());
    } catch (e) {
      if (!(e instanceof PricesRefused)) throw e;
      const error = `${e.message} No price was changed.`;
      // One that bots.json does not allow is said in the bot's lines too: it may not have been its owner's call.
      if (e.status === 409) this.#line(name, `[${name}] A call for new prices was refused: ${error}`);
      return reply(e.status, { name, error });
    }
    this.#keepPrices(name, def.cfg, given);
    const { mode } = this.#state(name);
    const live = this.#live.get(name);
    const moves = priceMoves(def.cfg, before, given);
    if (moves.length > 0) {
      this.#line(name, `[${name}] New prices by a call: ${moves.join(', ')} ${usdcOf(def.cfg)}.`);
      if (live) {
        const cfg = withPrices(def.cfg, given);
        this.#host.kv.put(`cfg:${name}`, cfg);
        live.config.give(cfg);
      }
    }
    const note = moves.length === 0 ? 'These prices count already: nothing changed.'
      : mode !== 'running' ? `It ${mode === 'stopping' ? 'is stopping' : 'is stopped'}: they count from its next start.`
        : live ? `Its session has them now and reprices its offers within seconds (at most once every 10 s for one offer): GET /bots/${name}/logs says each.`
          : 'Its next session starts with them.';
    return reply(200, { name, mode, prices: this.#pricesOf(def.cfg, given), note });
  }

  logs(name: string, n = 200): Reply {
    if (!this.#defs.has(name)) return reply(404, { error: `No bot "${redact(name, 40)}" here (it has: ${[...this.#defs.keys()].join(', ')}).` });
    const lines = this.#logs.get(name) ?? [];
    return reply(200, { name, since: new Date(this.#startedAt).toISOString(), lines: lines.slice(-Math.max(1, Math.min(LOG_LINES, Math.floor(n) || 200))) });
  }

  /** Open a bot's kit for a control call (a dry run, a start's preflight): the bot must not be running or busy. */
  async #withKit<T>(def: Runnable, o: { mainnet: boolean; internals?: HostedKitOptions['internals']; log: (l: string) => void }, fn: (kit: FleetKit) => Promise<T>): Promise<T> {
    this.#busy.add(def.name);
    let kit: FleetKit | null = null;
    try {
      kit = await this.#host.makeKit(this.#kitOptions(def, o));
      return await fn(kit);
    } finally {
      this.#busy.delete(def.name);
      if (kit) await kit.close().catch(() => undefined);
    }
  }

  /** What the bot would list and take now, as `npm run market -- --dry-run` shows it. Sends nothing. */
  async dryRun(name: string): Promise<Reply> {
    const u = this.#usable(name, { fromBotsJson: true });
    if ('reply' in u) return u.reply;
    const def = u.def;
    if (this.#state(name).mode !== 'stopped' || this.#live.has(name)) {
      return reply(409, { error: `"${name}" is running: a dry run is for a stopped bot (it opens the bot's store, which the running bot holds). GET /status shows what it does.` });
    }
    if (this.#busy.has(name)) return reply(409, { error: `"${name}" is busy with another call; try again in a moment.` });
    const missing = this.#secretsProblem(def);
    if (missing) return reply(409, { error: missing });
    const lines: string[] = [];
    const say = (l: string) => { lines.push(`[${name}] ${redact(l, 2000)}`); this.#line(name, `[${name}] dry run: ${l}`); };
    const kitLog = (l: string) => { lines.push(redact(l, 2000)); this.#line(name, `dry run: ${l}`); };
    const guard = readOnlyTransports(def.cfg.network, this.#fetches(), { pha: def.cfg.phaRpc, base: def.cfg.baseRpc });
    const given = this.#given(def);
    const cfg = withPrices(def.cfg, given);
    try {
      const code = await this.#withKit(def, { mainnet: cfg.network === 'mainnet', internals: guard.internals, log: kitLog }, async (kit) => {
        const report = await kit.preflight();
        const blocking = printPreflight(report, cfg, say);
        const words = this.#givenWords(def.cfg, given);
        if (words !== null) say(words);
        // An entry that tracks SOUL's price: one look through the fleet's own reader (GETs of the price sources only). It
        // reads the sources that are due, from here, and shows the others as the feed keeps them, with their times; the
        // first session after a start reads none again early.
        return dryRunRest(kit, cfg, { say, usdc: usdcOf(cfg), blocking, refused: guard.refused, host: HOST_NAME, now: () => this.#host.now(), ...(tracksPrice(cfg) ? { prices: this.#prices() } : {}) });
      });
      return reply(200, { name, wouldStart: code === 0, lines });
    } catch (e) {
      return reply(409, { name, error: `The dry run did not run: ${explain(e)}`, lines });
    }
  }

  /** Start a stopped bot: the preflight, then running (mainnet only with `mainnet: true`, the start's own yes). */
  async start(name: string, o: { mainnet?: boolean } = {}): Promise<Reply> {
    const u = this.#usable(name, { fromBotsJson: true });
    if ('reply' in u) return u.reply;
    const def = u.def;
    const cfg = def.cfg;
    const st = this.#state(name);
    if (st.mode === 'running') return reply(200, { name, mode: 'running', note: 'It is already running.' });
    if (st.mode === 'stopping') return reply(409, { name, mode: 'stopping', error: 'It is stopping: wait until it has stopped (GET /status), or halt it.' });
    if (this.#live.has(name) || this.#busy.has(name) || this.#starting.has(name)) return reply(409, { error: `"${name}" is busy with another call; try again in a moment.` });
    const yes = o.mainnet === true;
    if (cfg.network === 'mainnet' && !yes) {
      return reply(409, { name, error: 'This bot trades on mainnet, with real funds. Look at its dry run first; then start it with {"mainnet": true} as the request\'s body: that is your yes.' });
    }
    if (yes && cfg.network !== 'mainnet') return reply(409, { name, error: `{"mainnet": true} was given, but this bot's config is for ${cfg.network}.` });
    if (cfg.network === 'mainnet' && this.#host.env.KIT_ALLOW_MAINNET !== '1') {
      return reply(409, { name, error: 'Mainnet also needs KIT_ALLOW_MAINNET = "1" in the vars of wrangler.jsonc (then deploy again). Both switches, as for `npm run market`.' });
    }
    const off = networkProblem(cfg.network, { allowMainnet: yes, env: { KIT_ALLOW_MAINNET: '1' } });
    if (off) return reply(409, { name, error: off });
    const missing = this.#secretsProblem(def);
    if (missing) return reply(409, { name, error: missing });
    // Only here: a bot that runs already goes on without its key, for its trades still have to end.
    if (cfg.network === 'mainnet' && secret(this.#host.env, `${def.prefix}_API_KEY`) === undefined) {
      return reply(409, { name, error: `Set the secret ${def.prefix}_API_KEY first (npx wrangler secret put ${def.prefix}_API_KEY). ${NO_API_KEY_TEXT}` });
    }
    const lines: string[] = [];
    const say = (l: string) => { lines.push(`[${name}] ${redact(l, 2000)}`); this.#line(name, `[${name}] ${l}`); };
    const kitLog = (l: string) => { lines.push(redact(l, 2000)); this.#line(name, l); };
    // A stop or a halt that comes while the preflight runs cancels the start (stop() and halt() mark it).
    const starting = { cancelled: null as 'stop' | 'halt' | null };
    this.#starting.set(name, starting);
    let blocking: string[];
    try {
      blocking = await this.#withKit(def, { mainnet: yes, log: kitLog }, async (kit) => printPreflight(await kit.preflight(), cfg, say));
    } catch (e) {
      say(`Not starting: ${explain(e)}`);
      return reply(409, { name, error: `Not started: ${explain(e)}`, lines });
    } finally {
      this.#starting.delete(name);
    }
    if (starting.cancelled) {
      say(`Not starting: a ${starting.cancelled} was asked while its preflight ran. Nothing was sent.`);
      return reply(409, { name, mode: 'stopped', error: `Not started: a ${starting.cancelled} was asked while it was starting.`, lines });
    }
    if (blocking.length) {
      say(`Not starting: ${blocking.join(', ')} (above) stops the start. Nothing was sent.`);
      return reply(409, { name, error: `Not started: ${blocking.join(', ')} failed in the preflight.`, blocking, lines });
    }
    this.#setState(name, { mode: 'running', since: this.#host.now(), ...(yes ? { mainnet: true } : {}) });
    // A start looks at the balances at once, as a start on a machine does: whatever happened while it was stopped.
    this.#unsized(name);
    const words = this.#givenWords(cfg, this.#given(def));
    if (words !== null) say(words);
    say(`Started${yes ? ' on mainnet' : ''}: its sessions run it from now on, each about ${Math.round(this.#t.sessionMs / 60_000)} minutes, one after the other.`);
    await this.#schedule();
    return reply(200, { name, mode: 'running', lines });
  }

  /** Stop a bot as one Ctrl-C does: no new offers or takes, its offers cancelled, its trades finished; then stopped. */
  async stop(name: string): Promise<Reply> {
    const pendingStart = this.#starting.get(name);
    if (pendingStart) {
      pendingStart.cancelled ??= 'stop';
      return reply(200, { name, mode: 'stopped', note: 'It was starting: the start is cancelled, and it stays stopped.' });
    }
    const u = this.#usable(name, { fromBotsJson: false });
    if ('reply' in u) return u.reply;
    const st = this.#state(name);
    if (st.mode === 'stopped') return reply(200, { name, mode: 'stopped', note: 'It is stopped.' });
    if (st.mode === 'stopping') return reply(200, { name, mode: 'stopping', note: 'It is already stopping.' });
    this.#setState(name, { ...st, mode: 'stopping', since: this.#host.now() });
    this.#line(name, `[${name}] A stop was asked: no new offers or takes; the bot cancels its offers and finishes its running trades, then stops.`);
    this.#live.get(name)?.signals.emit();
    await this.#schedule();
    return reply(200, { name, mode: 'stopping', note: 'It cancels its offers and finishes its running trades, then stops (on mainnet that can take hours when the other side never locks). GET /status shows when it has stopped.' });
  }

  /** Stop a bot at once, as a second Ctrl-C does: its offers and trades stay where they are until it is started again. */
  async halt(name: string): Promise<Reply> {
    const pendingStart = this.#starting.get(name);
    if (pendingStart) {
      pendingStart.cancelled = 'halt';
      return reply(200, { name, mode: 'stopped', note: 'It was starting: the start is cancelled, and it stays stopped.' });
    }
    const u = this.#usable(name, { fromBotsJson: false });
    if ('reply' in u) return u.reply;
    const st = this.#state(name);
    if (st.mode === 'stopped' && !this.#live.has(name)) return reply(200, { name, mode: 'stopped', note: 'It is stopped.' });
    const open = this.#snaps.get(name)?.trades ?? [];
    this.#setState(name, { mode: 'stopped', since: this.#host.now(), note: 'Halted: its state is kept; start it again to resume its trades.', ...(st.orphan ? { orphan: true } : {}) });
    this.#line(name, `[${name}] Halted: its state is kept. Start it again soon: a stopped bot sends no lock, claim or refund.`);
    this.#live.get(name)?.end.abort();
    await this.#schedule();
    return reply(200, {
      name, mode: 'stopped', wasMode: st.mode,
      note: 'Halted. Its offers stay listed until their heartbeats lapse (90 s), and its trades stay in its store. A stopped bot sends no lock, claim or refund: a lock it owes and does not send in time is its no-show, so start it again soon.',
      ...(open.length ? { runningTrades: open } : {})
    });
  }
}

