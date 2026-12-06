/**
 * The example seller bot (build spec section 6.7), and the runner every bot
 * of the kit uses: buyer-bot.ts runs this same code with its own config, and
 * market-bot.ts with yours (market.mainnet.json, which sh start.sh mainnet
 * makes from examples/market.mainnet.example.json).
 *
 *   npm run seller                                 # examples/seller.devnet.example.json
 *   npm run seller -- --config ./my-seller.json    # a config of your own
 *   npm run seller -- --dry-run                    # reads only; sends nothing
 *
 * What a run does, in order:
 *   1. reads the config (JSON, checked strictly: an unknown key, an amount
 *      that is not decimal text, or an offer outside the kit's token table
 *      stops it before anything is read or sent);
 *   2. refuses mainnet unless --mainnet and KIT_ALLOW_MAINNET=1 are both
 *      given AND the kit release has mainnet pins (this release has them);
 *   3. createKit (the 0600 key files, the RPC allowlist, the pinned chain,
 *      the crash-safe store) and preflight (reads only); it does not start
 *      when a check its trading depends on fails;
 *   4. keeps the config's offers listed: `offers` are sell offers, `bids`
 *      buy offers. One the board closed or filled is listed again, while the
 *      bot holds what one smallest trade needs; an offer the config no longer
 *      lists is cancelled. With `sizeFromBalances`, each offer is listed at
 *      what the bot holds, at most its `total`, and the bot looks again every
 *      `sizeEveryS` seconds ("Offers sized from the balances", below);
 *   5. every `take.everyS` seconds sells into bids (`minPrice`: sellDownTo)
 *      or buys from asks (`maxPrice`: buyUpTo);
 *   6. kit.run(): accepts takes whose checks pass once seen for acceptAfterS,
 *      locks, claims its own USDC (claimMode "self"), claims bought tokens
 *      itself when the keeper has not within claimWatchS, refunds after the
 *      time limits, and resumes every trade after a crash or a restart.
 *
 * The bot drives its trades with kit.run() only; it never calls step(), so
 * it needs no resume() of its own (run() resumes first and then once a
 * minute) and never mixes step(id, policy) with a running run().
 *
 * Ctrl-C once: no new offers or takes; the bot's offers are cancelled, a take
 * still waiting for an answer is left to time out, and every running trade is
 * finished; then it exits. Ctrl-C again: it exits at once. Its state is kept
 * either way, so the next start resumes every running trade.
 *
 * --dry-run makes the same start (keys, preflight), then the board's GETs
 * (offers, the feed of done trades, the reference price), and prints what it
 * would list and take. It sends nothing: its board calls can only be GETs, and
 * its chain transports refuse every send. When one of those GETs gets no
 * answer, the dry run says what happened in one sentence, with the board's
 * address and why (as the preflight's board item does), and does not send
 * the GETs after it.
 *
 * Keys are read only from the 0600 files the config names, never from the
 * command line. Every line printed goes through redact(): no key, control
 * token or swap secret is ever printed.
 */
import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  createKit, SafetyError, BoardError, SAFETY, P2P_CONFIG, MAX_TAKES, networkProblem, tokenOf, tokenToRaw, usdcToRaw, fromRaw, redact,
  type Kit, type KitOptions, type KitInternals, type Policy, type OfferInput, type LocalOffer, type LocalTrade, type Offer, type Reference,
  type PreflightReport, type Network, type Side, type Trade
} from '../src/index.js';
import { checkToken, offerCheck, sellerNeeds } from '../src/checks.js';
import { secretShapedArg, readSecretFile } from '../src/keys.js';
import {
  PriceReader, referenceOf, entryPrice, parseTrack, trackWords, isNoPrice, sourceWords, marginText,
  TRACK_SOURCES, EXCHANGES, KEYED_SOURCES, FAIL_WORDS, FORCE_GAP_MS, USD_DECIMALS,
  type TrackSettings, type TrackSource, type PriceKeys, type Reference as PriceReference, type NoPrice, type FailKind
} from './soul-price.js';
import { phaRpc, balanceOf, type PhaRpc, type PhaBalances } from '../src/pha.js';
import { baseClient, type BaseClient } from '../src/base.js';
import { DEFAULT_API, USDC_DECIMALS, INSTANT_NETWORKS, SOUL_RESERVE, PHA_LOCK_KCAL, instantTiming, phaPinned, baseDeployed } from '../src/pins.js';
import { usdcFor, amountText, followOfferProblem, FOLLOW_TAKE_USD_MAX } from '../src/rules.js';
import { errorText } from '../src/redact.js';
import { sleep as realSleep, CreateError, unreachableText, type SleepFn } from '../src/board.js';

// ── The config ───────────────────────────────────────────────────────────────

/** seller and buyer: the two example bots, with their devnet configs in examples/; market: your own bot, with your own config. */
export type Role = 'seller' | 'buyer' | 'market';

/** A recurring order: `side` is the bot's own side (buy: buyUpTo at most `limit`; sell: sellDownTo at least `limit`). */
export interface TakeOrder {
  side: 'buy' | 'sell';
  symbol: string;
  /** Whole tokens (decimal text). */
  amount: string;
  /** USDC per whole token (decimal text): maxPrice of a buy, minPrice of a sell. */
  limit: string;
  /** Seconds between two orders. */
  everyS: number;
  maxLegs?: number;
}

/**
 * An offer of the config as the runner keeps it: the kit's OfferInput, or one
 * that tracks SOUL's price from outside the board (`track`, soul-price.ts)
 * instead of a `price` or a `follow`. The runner gives such an entry its
 * price now before it lists it, and leaves `track` out of what it posts.
 */
export type BotOffer = OfferInput & { track?: TrackSettings };

/** The 0600 files of the price sources' keys, by source (a CoinMarketCap key, a CoinGecko Demo key). */
export interface PriceKeyFiles { coinmarketcap?: string; coingecko?: string }

/** A bot config, checked and with its defaults filled in. Paths are as written (relative to the working directory). */
export interface BotConfig {
  network: Network;
  api: string;
  apiKeyFile: string | null;
  keys: { pha: string; base: string };
  dataDir: string;
  phaRpc: string | null;
  baseRpc: string | null;
  /** The offers the bot keeps listed: the config's `offers` (side sell) then its `bids` (side buy). */
  offers: BotOffer[];
  take: TakeOrder[];
  acceptOnTheirOwn: boolean;
  /** null: the kit's default (15 s). */
  acceptAfterS: number | null;
  /** null: the network's claim watch (60 s on devnet). */
  claimWatchS: number | null;
  claimMode: 'self' | 'reveal-then-self';
  usePermit: boolean;
  /** List each offer at what the bot holds, at most its total ("Offers sized from the balances", below). false: at the config's totals. */
  sizeFromBalances: boolean;
  /** Seconds between two looks at the balances; null: SIZE_EVERY_S. */
  sizeEveryS: number | null;
  /** What the sizing holds back from the offers, by symbol (a token of the kit, or "USDC" for the buy offers): whole units, decimal text. */
  holdBack: Record<string, string>;
  /** The key files of the price sources that take a key (`track`); absent when the config names none. A host keeps such keys itself. */
  priceKeyFiles?: PriceKeyFiles;
}

const CONFIG_KEYS = ['network', 'api', 'apiKeyFile', 'keys', 'dataDir', 'phaRpc', 'baseRpc', 'offers', 'bids', 'take',
  'acceptOnTheirOwn', 'acceptAfterS', 'claimWatchS', 'claimMode', 'usePermit', 'sizeFromBalances', 'sizeEveryS', 'holdBack', 'priceKeyFiles'] as const;
const OFFER_KEYS = ['symbol', 'total', 'min', 'max', 'price', 'follow', 'track', 'mode'] as const;
const FOLLOW_KEYS = ['offsetBps', 'limitPrice', 'dailyMax'] as const;
const TAKE_KEYS = ['symbol', 'amount', 'minPrice', 'maxPrice', 'everyS', 'maxLegs'] as const;
/** The shortest pause between two recurring orders: each one reads the book and may take, so seconds apart is plenty. */
const MIN_EVERY_S = 10;
/** Seconds between two looks at the balances (sizeFromBalances) when the config's sizeEveryS is null: an hour. */
export const SIZE_EVERY_S = 3600;
/** The shortest time between two looks: each one reads both chains, and may cancel an offer and list it again. */
const MIN_SIZE_EVERY_S = 300;
/** The key of `holdBack` for the USDC on Base, whatever the network calls its USDC. */
const HOLD_USDC = 'USDC';

const configError = (text: string) => new SafetyError('BAD_CONFIG', text);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function onlyKeys(o: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const k of Object.keys(o)) {
    if (!allowed.includes(k)) throw configError(`${where} has an unknown key "${k}" (allowed: ${allowed.join(', ')}).`);
  }
}

function text(o: Record<string, unknown>, key: string, where: string): string {
  const v = o[key];
  if (typeof v !== 'string' || !v.trim()) throw configError(`${where}.${key} is required, as text.`);
  return v;
}

function optText(o: Record<string, unknown>, key: string, where: string): string | null {
  const v = o[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || !v.trim()) throw configError(`${where}.${key} is text, or null.`);
  return v;
}

function seconds(o: Record<string, unknown>, key: string): number | null {
  const v = o[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 86_400) throw configError(`${key} is a number of seconds from 0 to 86400, or null for the kit's default.`);
  return v;
}

/** A kit refusal of an amount (BAD_AMOUNT, TOKEN_NOT_TRADED) as a config error. */
function asConfigError<T>(where: string, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw configError(`${where}: ${e instanceof SafetyError ? e.detail : errorText(e)}`);
  }
}

function symbolOf(o: Record<string, unknown>, where: string): string {
  const s = o.symbol;
  if (checkToken(s)) throw configError(`${where}.symbol is C, RA, TAZ, SOUL or KCAL, written exactly so.`);
  return s as string;
}

function parseOffer(v: unknown, side: Side, where: string, network: Network): BotOffer {
  if (!isObj(v)) throw configError(`${where} is an object such as {"symbol": "TAZ", "total": "30", "min": "1", "max": "5", "price": "1.08"}.`);
  onlyKeys(v, OFFER_KEYS, where);
  const symbol = symbolOf(v, where);
  const total = text(v, 'total', where), min = text(v, 'min', where), max = text(v, 'max', where);
  const raw = asConfigError(where, () => ({
    total: tokenToRaw(symbol, total, 'total'), min: tokenToRaw(symbol, min, 'min'), max: tokenToRaw(symbol, max, 'max')
  }));
  const hasPrice = v.price !== undefined && v.price !== null;
  const hasFollow = v.follow !== undefined && v.follow !== null;
  const hasTrack = v.track !== undefined && v.track !== null;
  if (Number(hasPrice) + Number(hasFollow) + Number(hasTrack) !== 1) throw configError(`${where} has a "price", a "follow" or a "track", exactly one.`);
  let out: BotOffer;
  let worst: bigint;
  if (hasPrice) {
    const price = text(v, 'price', where);
    worst = asConfigError(where, () => usdcToRaw(price, 'price'));
    out = { side, symbol, total, min, max, price };
  } else if (hasTrack) {
    // SOUL's price from outside the board (soul-price.ts), plus or minus the entry's margin, never past its limitPrice:
    // the price the bot lists at is worked out at each price step.
    const track = parseTrack(v.track, where, symbol, side);
    worst = usdcToRaw(track.limitPrice, 'limitPrice');
    out = { side, symbol, total, min, max, track };
  } else {
    const f = v.follow;
    if (!isObj(f)) throw configError(`${where}.follow is an object such as {"offsetBps": 200, "limitPrice": "1.90"}.`);
    onlyKeys(f, FOLLOW_KEYS, `${where}.follow`);
    if (typeof f.offsetBps !== 'number' || !Number.isInteger(f.offsetBps) || Math.abs(f.offsetBps) > 2000) {
      throw configError(`${where}.follow.offsetBps is a whole number of basis points from -2000 to 2000.`);
    }
    const limitPrice = text(f, 'limitPrice', `${where}.follow`);
    worst = asConfigError(`${where}.follow`, () => usdcToRaw(limitPrice, 'limitPrice'));
    const dailyMax = optText(f, 'dailyMax', `${where}.follow`);
    if (dailyMax !== null) asConfigError(`${where}.follow`, () => tokenToRaw(symbol, dailyMax, 'dailyMax'));
    out = { side, symbol, total, min, max, follow: { offsetBps: f.offsetBps, limitPrice, ...(dailyMax !== null ? { dailyMax } : {}) } };
  }
  // "mode": "instant" (build spec section 3.10): the buyer locks the USDC first, then the bot locks its tokens.
  // Sell offers only, and only where this kit release offers instant trades (devnet); the API key it needs is
  // checked with the whole config (parseBotConfig). "standard", or no mode, is a standard offer.
  const mode = v.mode;
  if (mode !== undefined && mode !== null && mode !== 'standard' && mode !== 'instant') throw configError(`${where}.mode is "standard" or "instant".`);
  if (mode === 'instant') {
    if (side !== 'sell') throw configError(`${where}.mode "instant" is for offers to sell only (its buyer locks the USDC first); list this one as a standard bid.`);
    if (hasTrack) throw configError(`${where}.mode "instant" is not for an offer that tracks a price: list it as a standard offer (leave "mode" out).`);
    if (!instantTiming(network)) throw configError(`${where}.mode "instant": this kit release offers instant trades on ${INSTANT_NETWORKS.join(' and ') || 'no network'} only, not on ${network}.`);
    out = { ...out, mode: 'instant' };
  }
  // Check 7 against the kit's own table now, so a bad offer stops the bot before anything is sent (a following one, and
  // one that tracks a price, at its limit price).
  const p7 = offerCheck(network, { symbol, tazTotal: raw.total, tazMin: raw.min, tazMax: raw.max, price: worst });
  if (p7) throw configError(`${where}: ${p7.text}`);
  // As the board bounds its own following offers: one take of an offer that tracks a price costs at most this much at
  // its limit price.
  const takeMax = FOLLOW_TAKE_USD_MAX[network];
  if (hasTrack && usdcFor(raw.max, worst, symbol) > takeMax) {
    throw configError(`${where}: at its limitPrice the largest trade costs over ${amountText(takeMax, USDC_DECIMALS)} USDC, the most one take of an offer that tracks a price may cost on ${network} (as for one that follows the reference price). Lower its max.`);
  }
  return out;
}

/**
 * The config's `priceKeyFiles`: the key file of each price source that takes
 * a key, by source; null when it names no file (absent, null, {}, or every
 * value null), so that the config then has no such key.
 */
function parsePriceKeyFiles(v: unknown): PriceKeyFiles | null {
  if (v === undefined || v === null) return null;
  const allowed = [...KEYED_SOURCES];
  if (!isObj(v)) throw configError(`priceKeyFiles is an object such as {"coinmarketcap": "./keys/coinmarketcap-key.txt", "coingecko": "./keys/coingecko-key.txt"}: the 0600 files of the price sources' keys (${allowed.join(', ')}).`);
  onlyKeys(v, allowed, 'priceKeyFiles');
  const out: PriceKeyFiles = {};
  for (const s of allowed) {
    const f = optText(v, s, 'priceKeyFiles');
    if (f !== null) out[s as keyof PriceKeyFiles] = f;
  }
  return Object.keys(out).length ? out : null;
}

function parseTake(v: unknown, where: string): TakeOrder {
  if (!isObj(v)) throw configError(`${where} is an object such as {"symbol": "TAZ", "minPrice": "1.05", "amount": "2", "everyS": 120}.`);
  onlyKeys(v, TAKE_KEYS, where);
  const symbol = symbolOf(v, where);
  const amount = text(v, 'amount', where);
  asConfigError(where, () => tokenToRaw(symbol, amount, 'amount'));
  const hasMin = v.minPrice !== undefined && v.minPrice !== null;
  const hasMax = v.maxPrice !== undefined && v.maxPrice !== null;
  if (hasMin === hasMax) throw configError(`${where} has "minPrice" (sell into bids) or "maxPrice" (buy from asks), exactly one.`);
  const key = hasMax ? 'maxPrice' : 'minPrice';
  const limit = text(v, key, where);
  asConfigError(where, () => usdcToRaw(limit, key));
  const everyS = v.everyS;
  if (typeof everyS !== 'number' || !Number.isInteger(everyS) || everyS < MIN_EVERY_S || everyS > 86_400) {
    throw configError(`${where}.everyS is a whole number of seconds from ${MIN_EVERY_S} to 86400.`);
  }
  let maxLegs: number | undefined;
  if (v.maxLegs !== undefined && v.maxLegs !== null) {
    if (typeof v.maxLegs !== 'number' || !Number.isInteger(v.maxLegs) || v.maxLegs < 1 || v.maxLegs > MAX_TAKES) throw configError(`${where}.maxLegs is a whole number from 1 to ${MAX_TAKES}.`);
    maxLegs = v.maxLegs;
  }
  return { side: hasMax ? 'buy' : 'sell', symbol, amount, limit, everyS, ...(maxLegs !== undefined ? { maxLegs } : {}) };
}

/** The config's `holdBack`: what the sizing holds back from the offers, by symbol ("0": nothing). */
function parseHoldBack(v: unknown): Record<string, string> {
  if (v === undefined || v === null) return {};
  if (!isObj(v)) throw configError('holdBack is an object such as {"KCAL": "100", "USDC": "20"}: what the bot holds back from its offers, by token.');
  const out: Record<string, string> = {};
  for (const [k, amount] of Object.entries(v)) {
    if (k !== HOLD_USDC && checkToken(k)) throw configError(`holdBack has an unknown key "${k}" (allowed: C, RA, TAZ, SOUL, KCAL, ${HOLD_USDC}).`);
    if (typeof amount !== 'string' || !amount.trim()) throw configError(`holdBack.${k} is an amount, as text.`);
    if (!/^0+(\.0+)?$/.test(amount)) asConfigError(`holdBack.${k}`, () => (k === HOLD_USDC ? usdcToRaw(amount, 'The amount') : tokenToRaw(k, amount)));
    out[k] = amount;
  }
  return out;
}

/**
 * Check a bot config (parsed JSON) and fill in its defaults. Throws
 * SafetyError BAD_CONFIG naming the first problem; nothing is read or sent
 * before a config passes.
 */
export function parseBotConfig(raw: unknown): BotConfig {
  if (!isObj(raw)) throw configError('A bot config is a JSON object.');
  onlyKeys(raw, CONFIG_KEYS, 'The config');
  const network = raw.network;
  if (network !== 'devnet' && network !== 'mainnet') throw configError('network is "devnet" or "mainnet".');
  const keys = raw.keys;
  if (!isObj(keys)) throw configError('keys is an object: {"pha": "<Phantasma key file>", "base": "<Base key file>"}.');
  onlyKeys(keys, ['pha', 'base'], 'keys');
  const list = (key: 'offers' | 'bids', side: Side): BotOffer[] => {
    const v = raw[key];
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) throw configError(`${key} is a list of offers.`);
    return v.map((x, i) => parseOffer(x, side, `${key}[${i}]`, network));
  };
  const offers = [...list('offers', 'sell'), ...list('bids', 'buy')];
  const takeRaw = raw.take;
  const take = takeRaw === undefined || takeRaw === null ? [] : Array.isArray(takeRaw) ? takeRaw.map((x, i) => parseTake(x, `take[${i}]`)) : [parseTake(takeRaw, 'take')];
  const bool = (key: string, dflt: boolean): boolean => {
    const v = raw[key];
    if (v === undefined || v === null) return dflt;
    if (typeof v !== 'boolean') throw configError(`${key} is true or false.`);
    return v;
  };
  const claimMode = raw.claimMode ?? 'self';
  if (claimMode !== 'self' && claimMode !== 'reveal-then-self') throw configError('claimMode is "self" or "reveal-then-self".');
  const apiKeyFile = optText(raw, 'apiKeyFile', 'The config');
  const instantAt = offers.findIndex((w) => w.mode === 'instant');
  if (instantAt >= 0 && !apiKeyFile) {
    throw configError(`offers[${instantAt}].mode "instant" needs an API key the owner flagged for instant offers: name its file as "apiKeyFile".`);
  }
  const every = raw.sizeEveryS;
  if (every !== undefined && every !== null && (typeof every !== 'number' || !Number.isInteger(every) || every < MIN_SIZE_EVERY_S || every > 86_400)) {
    throw configError(`sizeEveryS is a whole number of seconds from ${MIN_SIZE_EVERY_S} to 86400, or null for ${SIZE_EVERY_S} (an hour).`);
  }
  const sizeFromBalances = bool('sizeFromBalances', false);
  const holdBack = parseHoldBack(raw.holdBack);
  // Sized from the balance, an offer that sells KCAL or SOUL would sell them down to what one lock needs, and the bot
  // pays the gas of every Phantasma transaction in KCAL and keeps SOUL free as a seller: the config says what it holds back.
  for (const [i, w] of (sizeFromBalances ? offers : []).entries()) {
    const t = tokenOf(w.symbol);
    if (w.side !== 'sell' || !(t?.gas || t?.stake) || holdBack[w.symbol] !== undefined) continue;
    throw configError(`offers[${i}] sells ${w.symbol} with sizeFromBalances on: say in holdBack.${w.symbol} how much ${w.symbol} the bot holds back (${t.gas ? 'it pays the gas of every Phantasma transaction in KCAL' : 'a seller keeps SOUL free for the fees of Phantasma'}).`);
  }
  const priceKeyFiles = parsePriceKeyFiles(raw.priceKeyFiles);
  return {
    network,
    api: optText(raw, 'api', 'The config') ?? DEFAULT_API,
    apiKeyFile,
    keys: { pha: text(keys, 'pha', 'keys'), base: text(keys, 'base', 'keys') },
    dataDir: text(raw, 'dataDir', 'The config'),
    phaRpc: optText(raw, 'phaRpc', 'The config'),
    baseRpc: optText(raw, 'baseRpc', 'The config'),
    offers,
    take,
    acceptOnTheirOwn: bool('acceptOnTheirOwn', true),
    acceptAfterS: seconds(raw, 'acceptAfterS'),
    claimWatchS: seconds(raw, 'claimWatchS'),
    claimMode,
    usePermit: bool('usePermit', true),
    sizeFromBalances,
    sizeEveryS: every ?? null,
    holdBack,
    ...(priceKeyFiles ? { priceKeyFiles } : {})
  };
}

/**
 * A bot config for a host that keeps the keys, the state and the API key
 * itself (a Cloudflare Durable Object, cloudflare/): a config without
 * "keys", "dataDir", "apiKeyFile" or "priceKeyFiles", which name files on a
 * machine. Its keys are the host's secrets and its records live in the
 * host's own store.
 */
export type HostedBotConfig = Omit<BotConfig, 'keys' | 'dataDir' | 'apiKeyFile' | 'priceKeyFiles'>;

/** The keys a hosted config may not have: they name files, and a host keeps those things itself. */
const HOST_KEPT = ['keys', 'dataDir', 'apiKeyFile', 'priceKeyFiles'] as const;

/**
 * Check a hosted bot config (HostedBotConfig) as parseBotConfig checks a
 * config: the same rules for every offer, bid and order, and the same
 * defaults. `apiKey`: whether the host has an API key for this bot (instant
 * offers need one); `apiKeyName` names where it comes from, for the message.
 */
export function parseHostedConfig(raw: unknown, o: { apiKey: boolean; apiKeyName?: string }): HostedBotConfig {
  if (!isObj(raw)) throw configError('A bot config is a JSON object.');
  // null names no file (the example configs say "apiKeyFile": null): it is left out like an absent key.
  for (const k of HOST_KEPT) {
    if (raw[k] !== undefined && raw[k] !== null) throw configError(`The config has "${k}", which names a file on a machine. Here the keys, the state and the API key are kept by the host (its secrets and its own store): remove "${k}".`);
  }
  const rest = Object.fromEntries(Object.entries(raw).filter(([k]) => !(HOST_KEPT as readonly string[]).includes(k)));
  onlyKeys(rest, CONFIG_KEYS.filter((k) => !(HOST_KEPT as readonly string[]).includes(k)), 'The config');
  // The rest is checked exactly as parseBotConfig checks it; the three host-kept fields it needs are only placeholders
  // here (priceKeyFiles is left out, as the host's own secrets stand for it).
  const { keys: _keys, dataDir: _dataDir, apiKeyFile: _apiKeyFile, priceKeyFiles: _priceKeyFiles, ...cfg } = parseBotConfig({ ...rest, keys: { pha: '(host)', base: '(host)' }, dataDir: '(host)', apiKeyFile: '(host)' });
  const instantAt = cfg.offers.findIndex((w) => w.mode === 'instant');
  if (instantAt >= 0 && !o.apiKey) {
    throw configError(`offers[${instantAt}].mode "instant" needs an API key the owner flagged for instant offers${o.apiKeyName ? `: set ${o.apiKeyName}` : ''}.`);
  }
  return cfg;
}

/** The example config of an example bot, next to this file. */
export function defaultConfigPath(role: Exclude<Role, 'market'>): string {
  return fileURLToPath(new URL(`./${role}.devnet.example.json`, import.meta.url));
}

/**
 * The market bot's config when --config names none: market.mainnet.json in
 * the folder the bot runs in (the kit's folder under npm run and start.sh).
 * It is your own file, outside examples/, whose files every version
 * replaces. sh start.sh mainnet makes it from
 * examples/market.mainnet.example.json, which lists no offer, bid or order.
 */
export const MARKET_CONFIG = 'market.mainnet.json';

/** The command that makes the key files examples/market.mainnet.example.json names. */
const MARKET_KEYS_COMMAND = 'npx tsx examples/new-keys.ts --dir keys/mainnet --name market';

/** Whether this kit release pins mainnet's escrow and SaturnSwap (this release: yes; a release without them refuses mainnet). */
const MAINNET_PINNED = phaPinned(P2P_CONFIG.mainnet) && baseDeployed(P2P_CONFIG.mainnet);

/**
 * Why this config may not run now, or null. Mainnet needs all three: the
 * --mainnet flag, KIT_ALLOW_MAINNET=1, and a kit release with mainnet pins
 * (this release has them).
 */
export function networkGate(cfg: Pick<BotConfig, 'network'>, o: { mainnet: boolean; env: Record<string, string | undefined> }): string | null {
  if (cfg.network === 'mainnet' && !o.mainnet) {
    return `This config is for mainnet. A bot trades on mainnet only with --mainnet and KIT_ALLOW_MAINNET=1, and only with a kit release that has mainnet pins${MAINNET_PINNED ? '' : ' (this release has none)'}.`;
  }
  if (o.mainnet && cfg.network !== 'mainnet') return `--mainnet was given, but this config is for ${cfg.network}.`;
  if (cfg.network === 'mainnet' && o.env.KIT_ALLOW_MAINNET !== '1') return '--mainnet also needs KIT_ALLOW_MAINNET=1 in the environment.';
  return networkProblem(cfg.network, { allowMainnet: o.mainnet, env: o.env });
}

/** The KitOptions of a config: its relative paths resolved against `cwd`. */
export function kitOptions(cfg: BotConfig, o: { cwd: string; mainnet?: boolean; env?: Record<string, string | undefined>; log?: (line: string) => void; internals?: KitInternals }): KitOptions {
  return {
    network: cfg.network,
    api: cfg.api,
    ...(cfg.apiKeyFile ? { apiKeyFile: resolve(o.cwd, cfg.apiKeyFile) } : {}),
    phaKeyFile: resolve(o.cwd, cfg.keys.pha),
    baseKeyFile: resolve(o.cwd, cfg.keys.base),
    dataDir: resolve(o.cwd, cfg.dataDir),
    ...(cfg.phaRpc ? { phaRpc: cfg.phaRpc } : {}),
    ...(cfg.baseRpc ? { baseRpc: cfg.baseRpc } : {}),
    claimMode: cfg.claimMode,
    usePermit: cfg.usePermit,
    ...(o.mainnet ? { allowMainnet: true } : {}),
    ...(o.env ? { env: o.env } : {}),
    ...(o.log ? { log: o.log } : {}),
    ...(o.internals ? { internals: o.internals } : {})
  };
}

/**
 * The Policy given to run(): the config's acceptAfterS and claimWatchS (the
 * kit's defaults when null), and the kit's own accept rule (accept when the
 * checks pass), except while the bot stops: a take then gets no answer and
 * the board cancels it after its accept time. `tracked` (the runner's accept
 * guard, when an entry tracks a price) also has its say on every take whose
 * checks pass: false holds the take, and the kit asks again a few seconds
 * later.
 */
export function botPolicy(cfg: Pick<HostedBotConfig, 'acceptAfterS' | 'claimWatchS'>, stopping: () => boolean = () => false, tracked?: (t: Trade, offer: LocalOffer) => boolean | Promise<boolean>): Policy {
  return {
    ...(cfg.acceptAfterS !== null ? { acceptAfterS: cfg.acceptAfterS } : {}),
    ...(cfg.claimWatchS !== null ? { claimWatchS: cfg.claimWatchS } : {}),
    accept: tracked
      ? async (t, ctx) => !stopping() && ctx.checks.ok && (await tracked(t, ctx.offer)) === true && !stopping()
      : (_t, ctx) => !stopping() && ctx.checks.ok
  };
}

// ── A dry run's transports: GETs only, no chain send ─────────────────────────

/** Read-only versions of the board's fetch and the two chain transports; every refused write is counted. */
export function readOnlyTransports(network: Network, given: KitInternals | undefined, rpc: { pha?: string | null; base?: string | null } = {}): {
  internals: KitInternals; refused: () => { boardWrites: number; chainSends: number };
} {
  let boardWrites = 0, chainSends = 0;
  const inner = given?.fetch ?? globalThis.fetch;
  const fetchGet = (async (input: string | URL | Request, init?: RequestInit) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      boardWrites++;
      throw new Error(`dry run: a ${method} to the board was refused (a dry run sends nothing)`);
    }
    return inner(input, init);
  }) as typeof fetch;
  const rpcFetch = given?.rpcFetch ? { fetch: given.rpcFetch } : {};
  const p: PhaRpc = given?.pha ?? phaRpc(network, { ...(rpc.pha ? { url: rpc.pha } : {}), ...rpcFetch });
  const b: BaseClient = given?.base ?? baseClient(network, { ...(rpc.base ? { url: rpc.base } : {}), ...rpcFetch });
  const pha: PhaRpc = {
    views: (c) => p.views(c), contract: (n) => p.contract(n), balances: (a) => p.balances(a), transaction: (h) => p.transaction(h),
    sendRaw: async () => { chainSends++; throw new Error('dry run: a Phantasma send was refused'); }
  };
  const base: BaseClient = {
    chainId: () => b.chainId(), block: (at) => b.block(at), read: (c) => b.read(c), logs: (q) => b.logs(q), receipt: (h) => b.receipt(h),
    seen: (h) => b.seen(h), code: (a) => b.code(a), balance: (a) => b.balance(a), nonce: (a, t) => b.nonce(a, t), priorityFee: () => b.priorityFee(),
    call: (c) => b.call(c), estimateGas: (c) => b.estimateGas(c),
    sendRaw: async () => { chainSends++; throw new Error('dry run: a Base send was refused'); }
  };
  return { internals: { ...given, fetch: fetchGet, pha, base }, refused: () => ({ boardWrites, chainSends }) };
}

// ── The runner ───────────────────────────────────────────────────────────────

/** What the runner uses of a Kit (createKit's Kit has all of it; tests pass a fake). */
export type BotKit = Pick<Kit, 'network' | 'address' | 'preflight' | 'postOffer' | 'cancelOffer' | 'repriceOffer' | 'buyUpTo' | 'sellDownTo' | 'run' | 'close'> & {
  readonly board: Pick<Kit['board'], 'offers' | 'recent' | 'reference' | 'heartbeat' | 'api'>;
  readonly store: Pick<Kit['store'], 'listOffers' | 'listTrades' | 'listPending'>;
  readonly pha: Pick<Kit['pha'], 'balances'>;
  readonly base: Pick<Kit['base'], 'readFunds'>;
};

/** Where SIGINT and SIGTERM come from (the process by default). */
export interface SignalSource {
  on(event: 'SIGINT' | 'SIGTERM', fn: () => void): unknown;
  off(event: 'SIGINT' | 'SIGTERM', fn: () => void): unknown;
}

export interface RunBotOptions {
  role: Role;
  /** The command's arguments (default process.argv.slice(2)). */
  argv?: readonly string[];
  /** Default process.env (KIT_ALLOW_MAINNET, KIT_STORE_KEY_FILE). */
  env?: Record<string, string | undefined>;
  /** Relative paths in the config resolve against it (default process.cwd(): the kit's folder under npm run). */
  cwd?: string;
  /** Receives every output line (default console.log); lines are redacted. */
  out?: (line: string) => void;
  signals?: SignalSource;
  /** Builds the kit (default createKit). */
  makeKit?: (o: KitOptions) => Promise<BotKit>;
  /** Handed to createKit (tests: a fake board and fake chains with their clock). */
  internals?: KitInternals;
  /** The runner's clock and waits (default: internals.now/sleep, else real time). */
  now?: () => number;
  sleep?: SleepFn;
  /**
   * The fetch that reads SOUL's price from outside the board, for the
   * entries that track it. Only mainOf passes one (the process's own fetch):
   * without it no price is ever read, and such an entry is never listed.
   */
  priceFetch?: typeof fetch;
}

/** The runner's own loop wakes this often at most. */
const TICK_MS = 5_000;
/**
 * And never waits less than this. A wait of 0 ends at once: a loop that asks for one on every turn lets nothing else
 * run meanwhile, neither run() nor, where a host runs several bots in one place, anything of the others.
 */
const NAP_MIN_MS = 50;
/** The offers are checked against the config this often. */
const SYNC_EVERY_MS = 60_000;
/** While stopping, the running trades are named this often. */
const NOTE_EVERY_MS = 60_000;
/** With sizeFromBalances: an offer the bot holds too little for, and a look that could not finish, are taken up again this often, not at every sync (each look reads the chains). */
const SHORT_AGAIN_MS = 300_000;
/**
 * A listing whose answer from the board was lost is not sent again for this long: run() first settles whether it was
 * made. The same for a listing or a take the store still holds as sent and unanswered (the session that sent it was
 * cut off before the answer came): nothing new of its kind goes out until run() has settled it, or this long has passed.
 */
const SETTLE_MS = 120_000;
/** What the bot says while it holds a listing back for one that is not settled yet. */
const UNSETTLED = 'a listing this bot sent a moment ago got no answer here (its session was cut off, or the answer was lost) and may exist on the board; the bot lists nothing new until that is settled, within two minutes';
/** A take that waits on an offer holds that offer's sizing back for this many looks in a row at most; then the offer is cancelled with the take, which the bot had not answered in all that time. */
const MAX_WAITS = 3;
/** One Ctrl-C that a wrapper delivers twice within this long counts once. */
const DOUBLE_SIGNAL_MS = 500;
/** An offer that tracks a price is repriced once its price now is this many basis points or more from the price it is listed at (0.5%): each reprice is a write to the board and joins the offer's price history. */
export const MOVE_BPS = 50;
/** A take on an offer that tracks a price is accepted only at a price no worse for the bot than its price now by more than this many basis points (0.5%). */
export const TAKE_SLIP_BPS = 50;
/** An offer that tracks a price whose price history holds this many prices is cancelled and listed afresh, once no take waits on it: its history (the prices a take may be fixed at) starts again. */
export const RELIST_AFTER = 500;
/** The board's list of SOUL offers at a price step: asked once more at most, for a few seconds, and never for long, as the loop waits on it. */
const BOOK_CALL = { retries: 1, maxRetryAfter: 10, timeoutMs: 8_000 } as const;
/** A take seen by the accept guard is forgotten this long after it was first seen (the board cancels an unanswered take after two minutes). */
const TAKE_SEEN_MS = 600_000;
/** Preflight items that do not stop a start (the bot reports them; each step checks its own funds again). */
const WARN_ONLY: ReadonlySet<string> = new Set(['phantasma balance', 'base balance', 'api key']);

const usage = (role: Role) => [
  `Usage: npm run ${role} [-- --config <file>] [--dry-run] [--mainnet]`,
  role === 'market'
    ? `  --config <file>  the bot's config (default ./${MARKET_CONFIG}, your own: sh start.sh mainnet makes it from examples/market.mainnet.example.json); relative paths in it resolve against the current folder`
    : `  --config <file>  the bot's config (default examples/${role}.devnet.example.json); relative paths in it resolve against the current folder`,
  '  --dry-run        start, run the preflight and read the board, print what it would list and take, and send nothing',
  `  --mainnet        allow a mainnet config (also needs KIT_ALLOW_MAINNET=1 and a kit release with mainnet pins${MAINNET_PINNED ? '' : '; this release has none'})`,
  `Keys are never given on the command line: the config names their 0600 files (make them with ${role === 'market' ? MARKET_KEYS_COMMAND : 'npx tsx examples/new-keys.ts'}).`
].join('\n');

/** A refusal or failure as one line: a SafetyError's code and sentence, a board error's code (redacted). */
export function explain(e: unknown): string {
  if (e instanceof SafetyError) return `${e.code}: ${e.detail}`;
  if (e instanceof BoardError) return `${e.message}${e.reason ? ` (${e.reason})` : ''}${e.retryAfter != null ? `; it may pass after ${e.retryAfter} s` : ''}`;
  return errorText(e);
}

/** Whole tokens or USDC for a line. */
const units = (raw: bigint | string, decimals: number) => fromRaw(raw, decimals);

/** An offer of the config, in words (one that tracks a price: its settings, never its price now, as these words key the runner's notes). */
export function describeOffer(w: BotOffer, usdc = 'USDC'): string {
  const what = `${w.side} ${w.total} ${w.symbol} (${w.min} to ${w.max} per trade)`;
  const mode = w.mode === 'instant' ? ' (instant: the buyer locks first)' : '';
  if (w.track) return `${what} ${trackWords(w.side, w.track, usdc)}${mode}`;
  if (w.follow) {
    const pct = (w.follow.offsetBps / 100).toFixed(2).replace(/\.?0+$/, '');
    return `${what} following the reference price ${w.follow.offsetBps >= 0 ? '+' : ''}${pct}%, never ${w.side === 'sell' ? 'below' : 'above'} ${w.follow.limitPrice} ${usdc}${mode}`;
  }
  return `${what} at ${w.price} ${usdc}${mode}`;
}

/**
 * Whether a kept open offer is this config entry, as listed (mode, amounts,
 * price or follow settings, accept setting). An entry that tracks a price is
 * the same at any fixed price: the bot reprices its offer in place.
 */
export function sameOffer(k: LocalOffer, w: BotOffer, acceptOnTheirOwn: boolean): boolean {
  if (k.side !== w.side || k.symbol !== w.symbol || k.acceptOnTheirOwn !== acceptOnTheirOwn || k.mode !== (w.mode ?? 'standard')) return false;
  const raw = (v: string) => tokenToRaw(w.symbol, v).toString();
  if (k.tazTotal !== raw(w.total) || k.tazMin !== raw(w.min) || k.tazMax !== raw(w.max)) return false;
  if (w.track) return k.follow === null;
  if (w.follow) {
    const f = k.follow;
    return !!f && f.offsetBps === w.follow.offsetBps && f.limitPrice === usdcToRaw(w.follow.limitPrice).toString()
      && (f.dailyMax ?? k.tazTotal) === (w.follow.dailyMax !== undefined ? raw(w.follow.dailyMax) : k.tazTotal);
  }
  return k.follow === null && k.price === usdcToRaw(w.price!).toString();
}

/**
 * Why the bot cannot fill even the smallest trade of an offer now, or null
 * (a read that fails holds nothing back: every accept checks the funds again).
 * An entry that tracks a price comes as the sync's priced view: a bid needs
 * the smallest trade at its price now.
 */
async function fundsShort(kit: BotKit, w: BotOffer, usdcSymbol: string): Promise<string | null> {
  const t = tokenOf(w.symbol)!;
  const min = tokenToRaw(w.symbol, w.min);
  // Worked out before the reads, so that an entry without a price fails here rather than reading as funded.
  const need = w.side === 'buy' ? usdcFor(min, usdcToRaw(w.price ?? w.follow!.limitPrice), w.symbol) : 0n;
  try {
    if (w.side === 'sell') {
      const have = balanceOf(await kit.pha.balances(kit.address.pha), w.symbol) ?? 0n;
      return have >= min ? null : `this bot's Phantasma address holds ${amountText(have, t.decimals)} ${t.symbol}, less than the smallest trade (${w.min} ${t.symbol})`;
    }
    const have = (await kit.base.readFunds(kit.address.base)).usdc;
    return have >= need ? null : `this bot's Base address holds ${amountText(have, USDC_DECIMALS)} ${usdcSymbol}, less than the smallest trade needs (${amountText(need, USDC_DECIMALS)} ${usdcSymbol})`;
  } catch {
    return null;
  }
}

// ── Offers that track SOUL's price (`track`, soul-price.ts) ──────────────────
//
// The bot reads the entry's sources (a PriceReader, at their own pace), works out the entry's price now
// (referenceOf, entryPrice, and pricesNow's rule that the bot never meets its own other side) and lists the entry at
// it. At each price step it reprices a listed offer in place once the price has moved MOVE_BPS, and cancels it while
// the entry has no price, or when the kit would refuse it at its new price; the accept guard holds any take that does
// not fit the price now.

/**
 * An entry's price now: raw USDC per whole SOUL, whether its limitPrice held
 * it there, and the reference it comes from; or why it has none (`cross`: its
 * price now would meet the bot's own other side, pricesNow).
 */
export type TrackedPrice = { raw: bigint; clamped: boolean; ref: PriceReference } | { why: string; kind: NoPrice['kind'] | 'cross' };

/** Whether `p` is a price, not the reason for none. */
const isPriced = (p: TrackedPrice | null | undefined): p is { raw: bigint; clamped: boolean; ref: PriceReference } => !!p && 'raw' in p;

/** An entry's price now from what `reader` keeps (it reads nothing): referenceOf, then entryPrice. This entry alone: pricesNow adds the rule that looks at the others. */
export function trackedPrice(side: Side, t: TrackSettings, reader: PriceReader): TrackedPrice {
  const ref = referenceOf(t, reader);
  if (isNoPrice(ref)) return { why: ref.why, kind: ref.kind };
  const p = entryPrice(side, t, ref);
  return p ? { raw: p.raw, clamped: p.clamped, ref } : { why: 'its price works out at nothing', kind: 'zero' };
}

/**
 * Every entry's price now, from what `reader` keeps (it reads nothing): for
 * an entry that tracks a price, trackedPrice; null for any other. The bot
 * never meets its own other side: a tracked bid has no price while its price
 * now is at or over the price of one of the config's sells of the same token,
 * and a tracked sell none while its price now is at or under the price of one
 * of its bids (a fixed entry at its price, a tracked one at its own price now
 * before this rule). Both tracked sides that meet have none. A following
 * entry is left out: the bot does not know its price. The price step, the
 * accept guard and the dry run all price the entries here.
 */
export function pricesNow(offers: readonly BotOffer[], reader: PriceReader): Array<TrackedPrice | null> {
  const own = offers.map((w) => (w.track ? trackedPrice(w.side, w.track, reader) : null));
  /** An entry's price as this rule sees it: a fixed price, or a tracked entry's own price now; null when it has none, or follows. */
  const priceOf = (w: BotOffer, j: number): bigint | null => {
    if (w.track) {
      const p = own[j];
      return isPriced(p) ? p.raw : null;
    }
    return w.price !== undefined ? usdcToRaw(w.price) : null;
  };
  return offers.map((w, i) => {
    const p = own[i] ?? null;
    if (!w.track || !isPriced(p)) return p;
    const meets = offers.some((v, j) => {
      if (j === i || v.symbol !== w.symbol || v.side === w.side) return false;
      const other = priceOf(v, j);
      return other !== null && (w.side === 'buy' ? p.raw >= other : p.raw <= other);
    });
    return meets ? { why: `its price now would meet this bot's own ${w.symbol} ${w.side === 'buy' ? 'sell' : 'bid'}`, kind: 'cross' } : p;
  });
}

/** The sources the config's entries track, in the order "average" reads them (TRACK_SOURCES). */
export function trackedSources(offers: readonly BotOffer[]): TrackSource[] {
  return TRACK_SOURCES.filter((s) => offers.some((w) => w.track?.sources.includes(s)));
}

/** An entry as the kit lists it: without `track`, which only the runner reads. */
function bareOffer(w: BotOffer): OfferInput {
  const { track: _track, ...rest } = w;
  return rest;
}

/**
 * The config's entries as one sync (or a dry run) lists them: an entry that
 * tracks a price and has one now gets it as its `price` (one new object, used
 * for every identity check of that sync); any other entry is itself.
 */
function pricedView(offers: readonly BotOffer[], prices: ReadonlyArray<TrackedPrice | null>): BotOffer[] {
  return offers.map((w, i) => {
    const p = prices[i];
    return w.track && isPriced(p) ? { ...w, price: plainAmount(p.raw, USDC_DECIMALS) } : w;
  });
}

/** Per entry: its price now, when it tracks a price and has one (the matcher's tie-break). */
const targetsOf = (prices: ReadonlyArray<TrackedPrice | null>): Array<bigint | null> => prices.map((p) => (isPriced(p) ? p.raw : null));

/**
 * Per entry: why an entry that tracks a price cannot be listed at its price
 * now, else null (every other entry: null). It has no price (its reason), or
 * the kit would refuse it at that price (check 7, in words that do not change
 * with the price). Such an entry is not listed, and is not short of anything.
 */
function blockedOf(network: Network, offers: readonly BotOffer[], prices: ReadonlyArray<TrackedPrice | null>): Array<string | null> {
  const view = pricedView(offers, prices);
  return offers.map((w, i) => {
    if (!w.track) return null;
    const p = prices[i];
    if (!isPriced(p)) return p?.why ?? 'its sources have not been read yet';
    const refused = listingProblem(network, view[i]!);
    return refused ? `at its price now the kit would refuse it (${refused})` : null;
  });
}

/** Per entry: whether it can be listed at its price now (the matcher gives such tracked entries their offers first). */
const readyOf = (blocked: ReadonlyArray<string | null>): boolean[] => blocked.map((b) => b === null);

/** A reference price (1e-12 USD per SOUL) in words, as the lines print it: USD to 8 decimals ("0.00288682"). */
export const usdText = (usd: bigint): string => plainAmount((usd + 5_000n) / 10_000n, 8);

/** USDC text of raw units (the kit's own form: no separators). */
const usdcText = (raw: bigint | string): string => plainAmount(BigInt(raw), USDC_DECIMALS);

/**
 * Why the kit refuses an entry at `raw` (check 7: `text`), in words. A
 * smallest trade under the network's least USDC per trade names the min
 * that lists it at that price, in whole tokens.
 */
function refusalWords(network: Network, w: BotOffer, raw: bigint, text: string, usdc: string): string {
  const t = tokenOf(w.symbol)!;
  const least = P2P_CONFIG[network].base.usdcMin;
  if (raw > 0n && usdcFor(tokenToRaw(w.symbol, w.min), raw, w.symbol) < least) {
    const unit = 10n ** BigInt(t.decimals);
    const need = (least * unit + raw - 1n) / raw;
    return `at ${usdcText(raw)} ${usdc} its smallest trade (${w.min} ${w.symbol}) is under ${usdcText(least)} ${usdc}; a min of ${(need + unit - 1n) / unit} ${w.symbol} lists it`;
  }
  return `the kit would refuse it at ${usdcText(raw)} ${usdc} (${text})`;
}

/** The lowest price at which an entry's smallest trade is still worth the network's least USDC per trade (raw USDC per whole token): a bid lists down to it (check 7). */
export function lowestListed(network: Network, w: BotOffer): bigint {
  const t = tokenOf(w.symbol)!;
  const least = P2P_CONFIG[network].base.usdcMin;
  const min = tokenToRaw(w.symbol, w.min);
  return (least * 10n ** BigInt(t.decimals) + min - 1n) / min;
}

/** How far `limit` (raw USDC) is from a reference (1e-12 USD), in words: "12.6% under" or "11.9% over". */
function limitWords(limit: bigint, usd: bigint): string {
  const at = limit * 10n ** BigInt(USD_DECIMALS - USDC_DECIMALS);
  const bps = ((at > usd ? at - usd : usd - at) * 10_000n) / usd;
  return `${(Number(bps) / 100).toFixed(1)}% ${at >= usd ? 'over' : 'under'}`;
}

// ── Offers sized from the balances (cfg.sizeFromBalances) ────────────────────
//
// The board has no call that changes an open offer's amounts: another size is a cancel and a new listing. So the bot
// lists an offer at what it holds when it lists it, and looks again every sizeEveryS seconds. An offer that then
// promises more than the bot can fill, that has less than its smallest trade left, or that differs from what the bot
// could list by one smallest trade or more, is cancelled and listed again. A sale lowers what is left of an offer and
// the balance alike, so it changes nothing here (unless the bot holds more than the entry's total: the offer is then
// filled up to that total again).

/** Raw units as the decimal text the kit takes for an amount ("1234.5": no separators, no trailing zeros). */
export function plainAmount(raw: bigint, decimals: number): string {
  const unit = 10n ** BigInt(decimals);
  const frac = (raw % unit).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${raw / unit}${frac ? `.${frac}` : ''}`;
}

/** `raw` rounded down to hundredths of a whole token: an amount a person can read, and never more than `raw`. */
function roundedDown(raw: bigint, decimals: number): bigint {
  const step = 10n ** BigInt(Math.max(0, decimals - 2));
  return raw - (raw % step);
}

/**
 * A config entry at another total (raw units, at most the entry's own): its
 * largest trade, and a following offer's amount per day, are lowered to that
 * total when they are larger. The entry itself at its own total.
 */
export function sizedOffer(w: BotOffer, total: bigint): BotOffer {
  const raw = (v: string) => tokenToRaw(w.symbol, v);
  if (total === raw(w.total)) return w;
  const as = plainAmount(total, tokenOf(w.symbol)!.decimals);
  const out: BotOffer = { ...w, total: as, max: raw(w.max) > total ? as : w.max };
  if (w.follow?.dailyMax !== undefined && raw(w.follow.dailyMax) > total) out.follow = { ...w.follow, dailyMax: as };
  return out;
}

/**
 * Whether a kept open offer is this config entry as the sizing lists it: the
 * entry at the kept offer's own total, which is at most the config's. So an
 * offer listed at 163.28 is still this entry at the next start, whatever the
 * balance is by then.
 */
export function sizedSame(k: LocalOffer, w: BotOffer, acceptOnTheirOwn: boolean): boolean {
  if (k.side !== w.side || k.symbol !== w.symbol) return false;
  const total = BigInt(k.tazTotal);
  return total <= tokenToRaw(w.symbol, w.total) && sameOffer(k, sizedOffer(w, total), acceptOnTheirOwn);
}

/**
 * Whether a kept open offer is config entry `w` by its terms, as the runner
 * matches them: sameOffer, or with `sized` (sizeFromBalances) sizedSame.
 * While the config has an entry that tracks a price (`tracking`), an entry
 * with a fixed price is only an offer whose price history holds that one
 * price: an offer the bot repriced is never a fixed entry's, even once its
 * price is the entry's.
 */
export function offerFits(k: LocalOffer, w: BotOffer, o: { acceptOnTheirOwn: boolean; sized?: boolean; tracking?: boolean }): boolean {
  if (!(o.sized ? sizedSame(k, w, o.acceptOnTheirOwn) : sameOffer(k, w, o.acceptOnTheirOwn))) return false;
  return !o.tracking || !!w.track || !!w.follow || k.priceHistory.every((h) => h.price === k.price);
}

/** The balance an entry draws on, by name: its token's for a sell offer, the USDC for every buy offer. */
const drawsOn = (w: BotOffer): string => (w.side === 'sell' ? `sell ${w.symbol}` : 'buy');

/**
 * Whether a listing that failed says something of the board as a whole (it
 * is away, it limits the bot, or its answer is not known) rather than of that
 * one offer (an amount or a token it refuses, a reference price it cannot
 * give now, the kit's own refusal).
 */
function boardWide(e: unknown): boolean {
  if (e instanceof SafetyError) return false;
  if (!(e instanceof BoardError)) return true;
  return e.status === 0 || e.status === 429 || e.status >= 500 || e.code === 'RATE_LIMITED' || e.code === 'NO_SHOW_LIMIT';
}

/** Why the kit's own checks would refuse to list this offer (check 7, and a following offer's own rules), or null. */
function listingProblem(network: Network, o: BotOffer): string | null {
  const raw = (v: string) => tokenToRaw(o.symbol, v);
  const amounts = { symbol: o.symbol, tazTotal: raw(o.total), tazMin: raw(o.min), tazMax: raw(o.max) };
  if (!o.follow) return offerCheck(network, { ...amounts, price: usdcToRaw(o.price!) })?.text ?? null;
  const follow = { offsetBps: o.follow.offsetBps, limitPrice: usdcToRaw(o.follow.limitPrice), dailyMax: raw(o.follow.dailyMax ?? o.total) };
  return followOfferProblem({ ...amounts, side: o.side, follow }, P2P_CONFIG[network].base, FOLLOW_TAKE_USD_MAX[network]);
}

/** What a sizing knows of the open listing of one config entry. */
export interface SizedListing {
  id: number;
  /** Raw units listed (the kept offer's total). */
  total: bigint;
  /** Raw units it can still take (the board's `remaining`); null when the board was not asked, or did not answer. */
  left: bigint | null;
  /** 'take': a take on it waits for its answer, and a cancel would cancel that take. 'paused': the board has paused it (a following offer it cannot price now). */
  hold: 'take' | 'paused' | null;
}

/**
 * What a sizing does with one config entry (planSizes). `more`: raw units
 * of its token that no entry lists though the bot could (at least one
 * smallest trade), because this entry is at its `total`; set on the first
 * such entry of a balance. `atMost`: that total is the most one offer holds,
 * so only another entry can list them.
 */
export type SizeStep =
  /** Listed, and left as it is; `why` when the bot would have listed it again but does not. */
  | { do: 'keep'; why?: string; more?: bigint; atMost?: boolean }
  /** Not listed: list this. */
  | { do: 'list'; offer: BotOffer; more?: bigint; atMost?: boolean }
  /** Cancel offer `id`, which has `left` left, then list this. */
  | { do: 'relist'; id: number; left: bigint; offer: BotOffer; more?: bigint; atMost?: boolean }
  /** Cancel offer `id`: the bot cannot fill its smallest trade now. */
  | { do: 'unlist'; id: number; left: bigint; why: string }
  /** A take waits on offer `id`: decided at the next sync. */
  | { do: 'wait'; id: number }
  /** Not listed, and nothing to list now. */
  | { do: 'none'; why: string };

export interface SizeInput {
  network: Network;
  /** The config's offers, in its order (an entry that tracks a price: as the sync's priced view, with its price now when it has one). */
  offers: readonly BotOffer[];
  /** Per entry of `offers`: why an entry that tracks a price cannot be listed at its price now (no price, or the kit's refusal at it: it is then neither listed nor sized), else null. */
  blocked?: ReadonlyArray<string | null>;
  /** The config's recurring orders: one order of each is held back from the balance it spends. */
  take: readonly TakeOrder[];
  /** Per entry of `offers`: its open listing, or null. */
  listed: ReadonlyArray<SizedListing | null>;
  /** Per entry of `offers`: whether its listing may be replaced now (the timed look, or a look at that entry). An entry without a listing is listed either way. */
  look: readonly boolean[];
  /** The bot's liquid Phantasma balances; null when they could not be read. */
  pha: PhaBalances | null;
  /** The bot's raw USDC and its wei on Base; null when they could not be read. */
  base: { usdc: bigint; eth: bigint } | null;
  /** The bot's own trades (the store's), for what the running ones still need from the balances. */
  trades: readonly LocalTrade[];
  /** The bot's kept offers, open and closed (the trades of an instant offer count differently). */
  kept: readonly LocalOffer[];
  address: { pha: string; base: string };
  holdBack: Readonly<Record<string, string>>;
  /** The network's name for its USDC, for the reasons. */
  usdcSymbol: string;
}

export interface SizePlan {
  /** One step per entry of `offers`, in its order. */
  steps: SizeStep[];
  /** Every balance and every listing a look needed was known (a listing that waits for a take is a step of its own). */
  complete: boolean;
}

/**
 * What to list from the balances. Sell offers of one token share that
 * token's balance, and every buy offer shares the USDC: within such a group
 * the config's order decides, the first entry taking what it asks for and
 * the next what is left.
 *
 * What the bot can fill is what an accept would let it (Engine.#sellerFunds,
 * checks.buyerReady) and its lock would need: a token's liquid balance
 * without the KCAL or SOUL its lock needs on top, only while the address
 * keeps the SOUL every seller needs and the KCAL of a lock's gas; the USDC
 * on Base, only while the bot holds the KCAL a buyer keeps for its claim and
 * some ETH for its lock's gas. Each without what the bot's own trades that
 * are not locked yet still take, and without one order of each recurring
 * order that spends the same balance. `holdBack` holds more back.
 */
export function planSizes(x: SizeInput): SizePlan {
  const net = P2P_CONFIG[x.network];
  const pos = (v: bigint) => (v > 0n ? v : 0n);
  const instant = new Set(x.kept.filter((k) => k.mode === 'instant').map((k) => k.id));
  const myBase = x.address.base.toLowerCase();
  // As Engine.sellerCommitted, and counting a take still waiting for the bot's own answer too: the tokens of the bot's
  // trades as the seller that are not locked yet (an instant trade's until its lock reads as its own).
  const owedTokens = (symbol: string): bigint => {
    let sum = 0n;
    for (const r of x.trades) {
      if (r.role !== 'S' || r.symbol !== symbol || r.myPha !== x.address.pha || r.endedAt) continue;
      if (r.h && !(r.maker && instant.has(r.offerId) && r.t1 === undefined)) continue;
      if (r.status === undefined || r.status === 'requested' || r.status === 'accepted' || r.status === 'base_locked') sum += BigInt(r.taz);
    }
    return sum;
  };
  // As checks.waitingUsdc, counting a take still waiting for the bot's own answer too, and a trade whose USDC lock was
  // sent but is not reported yet: its USDC may still be in the balance (then counted twice for a moment, never not at all).
  const owedUsdc = (): bigint => {
    let sum = 0n;
    for (const r of x.trades) {
      if (r.role !== 'B' || r.myBase !== myBase || r.endedAt) continue;
      if (r.status === undefined || r.status === 'requested' || r.status === 'accepted' || r.status === 'pha_locked') sum += BigInt(r.usdc);
    }
    return sum;
  };
  /** What a group of offers can still draw on: `hard` is all the bot could fill, `soft` that without `holdBack`; `have` is the balance itself. */
  interface Pool { hard: bigint; soft: bigint; have: bigint; short: string | null }
  const none = (short: string): Pool => ({ hard: 0n, soft: 0n, have: 0n, short });
  /** The config's `holdBack` of a token, or of the USDC, in raw units. */
  const heldBack = (key: string): bigint => {
    const v = x.holdBack[key];
    if (v === undefined || /^0+(\.0+)?$/.test(v)) return 0n;
    return key === HOLD_USDC ? usdcToRaw(v) : tokenToRaw(key, v);
  };
  const pools = new Map<string, Pool | null>();
  const poolOf = (w: BotOffer): Pool | null => {
    const key = drawsOn(w);
    if (pools.has(key)) return pools.get(key)!;
    let p: Pool | null = null;
    const kcal = balanceOf(x.pha, 'KCAL') ?? 0n;
    const kcalText = (raw: bigint) => `${amountText(raw, tokenOf('KCAL')!.decimals)} KCAL`;
    if (w.side === 'sell' && x.pha) {
      const soul = balanceOf(x.pha, 'SOUL') ?? 0n;
      if (soul < SOUL_RESERVE) {
        p = none(`this bot's Phantasma address keeps ${amountText(soul, 8)} SOUL free, less than the ${amountText(SOUL_RESERVE, 8)} SOUL every seller needs for Phantasma's fees`);
      } else if (kcal < PHA_LOCK_KCAL) {
        p = none(`this bot's Phantasma address holds ${kcalText(kcal)}, less than the ${kcalText(PHA_LOCK_KCAL)} a lock's gas may take`);
      } else {
        const orders = x.take.filter((o) => o.side === 'sell' && o.symbol === w.symbol).reduce((sum, o) => sum + tokenToRaw(o.symbol, o.amount), 0n);
        const have = balanceOf(x.pha, w.symbol) ?? 0n;
        const hard = pos(have - sellerNeeds(net, w.symbol, 0n) - owedTokens(w.symbol) - orders);
        p = { hard, soft: pos(hard - heldBack(w.symbol)), have, short: null };
      }
    } else if (w.side === 'buy' && x.base && x.pha) {
      if (kcal < net.phaClaimKcal) {
        p = none(`this bot's Phantasma address holds ${kcalText(kcal)}, less than the ${kcalText(net.phaClaimKcal)} a buyer keeps to claim its tokens`);
      } else if (x.base.eth <= 0n) {
        p = none('this bot\'s Base address holds no ETH for the gas of its USDC lock');
      } else {
        const orders = x.take.filter((o) => o.side === 'buy').reduce((sum, o) => sum + usdcFor(tokenToRaw(o.symbol, o.amount), usdcToRaw(o.limit), o.symbol), 0n);
        const hard = pos(x.base.usdc - owedUsdc() - orders);
        p = { hard, soft: pos(hard - heldBack(HOLD_USDC)), have: x.base.usdc, short: null };
      }
    }
    pools.set(key, p);
    return p;
  };

  // A buy offer draws on the USDC at its price; one that follows the reference price, or tracks a price, at its limit,
  // the most it pays (its sizes then stay as they are while the price moves).
  const priceOf = (w: BotOffer): bigint | null => (w.side === 'buy' ? usdcToRaw(w.track ? w.track.limitPrice : w.price ?? w.follow!.limitPrice) : null);
  /** What `tokens` of an entry take from its group: tokens of a sell, the USDC of a buy. */
  const takesOf = (w: BotOffer, tokens: bigint): bigint => {
    const price = priceOf(w);
    return price === null ? tokens : usdcFor(tokens, price, w.symbol);
  };
  const useOf = (pool: Pool, amount: bigint): void => {
    pool.hard = pos(pool.hard - amount);
    pool.soft = pos(pool.soft - amount);
  };
  // A listing that is not looked at now stays as it is, wherever its entry stands in the config: what it can still
  // take (its total, when the board was not asked) is set aside before anything else is sized.
  x.offers.forEach((w, i) => {
    const listing = x.listed[i] ?? null;
    const pool = listing && x.look[i] !== true ? poolOf(w) : null;
    if (listing && pool) useOf(pool, takesOf(w, listing.left ?? listing.total));
  });

  // A listing that a look leaves as it is whatever the balances say (the board has paused it, or it has an amount
  // per day) keeps its part of the balance ahead of the entries that stand before it in the config, too.
  const later = x.offers.map((w, i) => x.offers.reduce((sum, v, j) => {
    const l = x.listed[j] ?? null;
    if (j <= i || !l || l.left === null || x.look[j] !== true || drawsOn(v) !== drawsOn(w)) return sum;
    return l.hold === 'paused' || v.follow?.dailyMax !== undefined ? sum + takesOf(v, l.left) : sum;
  }, 0n));

  const steps: SizeStep[] = [];
  let complete = true;
  /** The entries held at their own total while their balance had more. */
  const capped = new Set<number>();
  x.offers.forEach((w, i) => {
    const t = tokenOf(w.symbol)!;
    const raw = (v: string) => tokenToRaw(w.symbol, v);
    const min = raw(w.min);
    const price = priceOf(w);
    const takes = (tokens: bigint): bigint => takesOf(w, tokens);
    const listing = x.listed[i] ?? null;
    const looked = x.look[i] === true;
    const pool = poolOf(w);
    if (!pool) {
      // A balance is not known now: nothing is listed, and nothing is replaced, on a guess. (An entry without a
      // listing is tried again like one the bot holds too little for; it does not make the look unfinished.)
      if (looked && listing) complete = false;
      const unread = w.side === 'sell' || !x.pha ? 'Phantasma balances' : `${x.usdcSymbol} balance`;
      steps.push(listing ? { do: 'keep' } : { do: 'none', why: `its ${unread} could not be read` });
      return;
    }
    // An entry that tracks a price and cannot be listed at its price now (no price, or the kit's refusal at it):
    // nothing is listed for it. A listing it still has (its cancel failed) keeps what it holds.
    const blocked = x.blocked?.[i] ?? null;
    if (blocked !== null) {
      if (listing) {
        steps.push({ do: 'keep' });
        // One that is not looked at now was set aside above already.
        if (looked) useOf(pool, takesOf(w, listing.left ?? listing.total));
      } else {
        steps.push({ do: 'none', why: blocked });
      }
      return;
    }
    const use = (amount: bigint): void => useOf(pool, amount);
    const soft = pos(pool.soft - later[i]!);
    const hard = pos(pool.hard - later[i]!);
    const room = price === null ? soft : (soft * 10n ** BigInt(t.decimals)) / price;
    const cap = raw(w.total);
    const most = room < cap ? room : cap;
    // The entry's own total as it is written, when the bot holds that much; else rounded down, but the smallest
    // trade itself when the bot holds that and the rounding fell under it.
    let want = most === cap ? cap : roundedDown(most, t.decimals);
    if (want < min) want = most >= min ? min : 0n;
    // The balance, and what of it is left for this entry when its other offers, its trades, its orders, a lock's
    // KCAL or SOUL, or holdBack take a part.
    const short = (): string => {
      if (pool.short) return pool.short;
      const what = w.side === 'sell' ? t.symbol : x.usdcSymbol;
      const decimals = w.side === 'sell' ? t.decimals : USDC_DECIMALS;
      const part = soft === pool.have ? '' : `, of which ${amountText(soft, decimals)} ${what} are free for this offer`;
      return w.side === 'sell'
        ? `this bot's Phantasma address holds ${amountText(pool.have, decimals)} ${what}${part}, less than the smallest trade (${w.min} ${what})`
        : `this bot's Base address holds ${amountText(pool.have, decimals)} ${what}${part}, less than the smallest trade needs (${amountText(takes(min), decimals)} ${what})`;
    };
    const sized = want > 0n ? sizedOffer(w, want) : null;
    // The entry's own total is what holds it under what the bot could list (what that leaves unlisted is worked out
    // below, once every entry of the balance is sized).
    if (most === cap) capped.add(i);
    // The kit's own checks of a listing, before anything is cancelled for it (a following offer's largest trade has a
    // cap of its own, which an offer passes while it is small and can fail once it is larger).
    const refused = sized ? listingProblem(x.network, sized) : null;
    if (!listing) {
      if (sized && !refused) {
        steps.push({ do: 'list', offer: sized });
        use(takes(want));
      } else {
        steps.push({ do: 'none', why: refused ? `the kit would refuse it at ${sized!.total} ${t.symbol} (${refused})` : short() });
      }
      return;
    }
    // Not looked at now: left as listed, and already set aside above.
    if (!looked) {
      steps.push({ do: 'keep' });
      return;
    }
    // Left as listed too: a listing the board said nothing of; one the board has paused (it could not be listed
    // again now).
    if (listing.left === null || listing.hold === 'paused') {
      if (listing.left === null) complete = false;
      steps.push({ do: 'keep' });
      use(takes(listing.left ?? listing.total));
      return;
    }
    const left = listing.left;
    const spent = left < min;
    const over = takes(left) > hard;
    const apart = (want > left ? want - left : left - want) >= min;
    // A following offer with an amount per day is never listed again by the sizing: a new listing would start its
    // 24 hours again, and the day's amount with it.
    if (w.follow?.dailyMax !== undefined) {
      const why = spent || over || apart ? { why: 'it has an amount per day (dailyMax), and a new listing would start its 24 hours again; to list it again, stop the bot and start it, or change the entry\'s min, limitPrice or offsetBps' } : {};
      steps.push({ do: 'keep', ...why });
      use(takes(left));
      return;
    }
    if (!spent && !over && !apart) {
      steps.push({ do: 'keep' });
      use(takes(left));
      return;
    }
    if (listing.hold === 'take') {
      steps.push({ do: 'wait', id: listing.id });
      use(takes(left));
      return;
    }
    if (refused) {
      steps.push({ do: 'keep', why: `listed again at ${sized!.total} ${t.symbol} the kit would refuse it (${refused})` });
      use(takes(left));
    } else if (sized) {
      steps.push({ do: 'relist', id: listing.id, left, offer: sized });
      use(takes(want));
    } else {
      steps.push({ do: 'unlist', id: listing.id, left, why: short() });
    }
  });
  // What no entry lists though the bot could: said on the first entry of the balance that is at its total, so that a
  // total written for an earlier balance does not look like a sizing that does nothing. Where that total is the most
  // one offer holds, only another entry can list it.
  const told = new Set<string>();
  steps.forEach((step, i) => {
    const w = x.offers[i]!;
    const pool = pools.get(drawsOn(w));
    if (!capped.has(i) || !pool || told.has(drawsOn(w)) || !(step.do === 'keep' || step.do === 'list' || step.do === 'relist')) return;
    const t = tokenOf(w.symbol)!;
    const price = priceOf(w);
    const spare = roundedDown(price === null ? pool.soft : (pool.soft * 10n ** BigInt(t.decimals)) / price, t.decimals);
    if (spare < tokenToRaw(w.symbol, w.min)) return;
    told.add(drawsOn(w));
    step.more = spare;
    if (tokenToRaw(w.symbol, w.total) === t.offerMax) step.atMost = true;
  });
  return { steps, complete };
}

/** Whether `moduleUrl` is the script node was started with. */
export function isMain(moduleUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(resolve(entry));
  } catch {
    return false;
  }
}

/**
 * Run an example bot (see the file comment). Resolves with the exit code:
 * 0 after a clean stop (or a dry run whose checks passed), 1 when it did not
 * start or run() stopped on a failure, 2 for a bad command line, 130 when a
 * second Ctrl-C ended it at once.
 */
export async function runBot(o: RunBotOptions): Promise<number> {
  const role = o.role;
  const argv = [...(o.argv ?? process.argv.slice(2))];
  const env = o.env ?? process.env;
  const cwd = o.cwd ?? process.cwd();
  const now = o.now ?? o.internals?.now ?? Date.now;
  const sleep = o.sleep ?? o.internals?.sleep ?? realSleep;
  const write = o.out ?? ((l: string) => console.log(l));
  const stamp = () => new Date(now()).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const say = (line: string) => write(`${stamp()} [${role}] ${redact(line, 2000)}`);
  const kitLog = (line: string) => write(`${stamp()} ${redact(line, 2000)}`);

  // Keys are never arguments: one that looks like a key is refused before anything else.
  if (secretShapedArg(argv)) {
    say('Refused: an argument looks like a key or a secret. Keys are read only from the key files the config names; remove it from the command (and from your shell history).');
    return 2;
  }
  let flags: { config?: string; 'dry-run'?: boolean; mainnet?: boolean; help?: boolean };
  try {
    flags = parseArgs({
      args: argv, strict: true, allowPositionals: false,
      options: { config: { type: 'string' }, 'dry-run': { type: 'boolean' }, mainnet: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } }
    }).values;
  } catch (e) {
    say(errorText(e));
    write(usage(role));
    return 2;
  }
  if (flags.help) {
    write(usage(role));
    return 0;
  }
  const configPath = flags.config ? resolve(cwd, flags.config) : role === 'market' ? resolve(cwd, MARKET_CONFIG) : defaultConfigPath(role);
  let cfg: BotConfig;
  try {
    cfg = parseBotConfig(JSON.parse(await readFile(configPath, 'utf8')));
  } catch (e) {
    const noMarketConfig = role === 'market' && !flags.config && (e as { code?: unknown } | null)?.code === 'ENOENT';
    const hint = noMarketConfig ? `. Make it with: sh start.sh mainnet setup (or copy examples/market.mainnet.example.json to ${MARKET_CONFIG}), then add your offers.` : '';
    say(`The config ${configPath} cannot be used: ${e instanceof SafetyError ? e.detail : errorText(e)}${hint}`);
    return 1;
  }
  const mainnet = flags.mainnet === true;
  const gate = networkGate(cfg, { mainnet, env });
  if (gate) {
    say(`Refused: ${gate}`);
    return 1;
  }
  const dryRun = flags['dry-run'] === true;
  let guard: ReturnType<typeof readOnlyTransports> | null = null;
  try {
    guard = dryRun ? readOnlyTransports(cfg.network, o.internals, { pha: cfg.phaRpc, base: cfg.baseRpc }) : null;
  } catch (e) {
    say(`The bot did not start: ${explain(e)}`);
    return 1;
  }
  say(`${dryRun ? 'Dry run' : 'Starting'} on ${cfg.network} with ${configPath}`);
  // The price sources' keys (priceKeyFiles), from their 0600 files like the bot's own keys: never printed. A reader
  // of SOUL's price for the entries that track it, which reads through priceFetch alone (none: it reads nothing).
  let prices: PriceReader | undefined;
  try {
    const keys = await readPriceKeys(cfg.priceKeyFiles, cwd);
    if (cfg.offers.some((w) => w.track)) prices = new PriceReader({ ...(o.priceFetch ? { fetch: o.priceFetch } : {}), keys, now });
  } catch (e) {
    say(`The bot did not start: ${explain(e)}`);
    return 1;
  }
  let kit: BotKit;
  try {
    kit = await (o.makeKit ?? createKit)(kitOptions(cfg, { cwd, mainnet, env, log: kitLog, internals: guard ? guard.internals : o.internals }));
  } catch (e) {
    const missing = e instanceof SafetyError && e.code === 'KEY_FILE' && /cannot be opened \(ENOENT\)/.test(e.detail);
    say(`The bot did not start: ${explain(e)}${missing ? ` Make the key files with: ${role === 'market' ? MARKET_KEYS_COMMAND : 'npx tsx examples/new-keys.ts'}` : ''}`);
    return 1;
  }
  try {
    const usdc = P2P_CONFIG[cfg.network].base.usdcSymbol;
    const report = await kit.preflight();
    const blocking = printPreflight(report, cfg, say);
    if (dryRun) return await dryRunRest(kit, cfg, { say, usdc, blocking, refused: guard!.refused, ...(prices ? { prices } : {}) });
    if (blocking.length) {
      say(`Not starting: ${blocking.join(', ')} (above) stops the start. Nothing was sent.`);
      return 1;
    }
    return await trade(kit, cfg, { say, usdc, now, sleep, signals: o.signals ?? process, ...(prices ? { prices } : {}) });
  } finally {
    await kit.close().catch((e) => say(`The data directory could not be released cleanly (${explain(e)}).`));
  }
}

/** The keys of the price sources from the config's priceKeyFiles (paths resolved against `cwd`): 0600 files, as the bot's own keys. */
async function readPriceKeys(files: PriceKeyFiles | undefined, cwd: string): Promise<PriceKeys> {
  const keys: PriceKeys = {};
  for (const s of KEYED_SOURCES) {
    const name = s as keyof PriceKeyFiles;
    const file = files?.[name];
    if (!file) continue;
    const path = resolve(cwd, file);
    const buf = await readSecretFile(path, `${s} key`);
    let key: string;
    try {
      key = buf.toString('utf8').trim();
    } finally {
      buf.fill(0);
    }
    if (!key) throw new SafetyError(SAFETY.KEY_FILE, `The ${s} key file ${path} is empty.`);
    keys[name] = key;
  }
  return keys;
}

/**
 * Print the preflight; returns the names of the items that stop a start: a
 * failed item, and a token the escrow does not take on this network
 * (TOKEN_OFF, which the kit's report counts as passed) when this config
 * trades it. A failed or off escrow item of a token the config does not
 * trade stops nothing.
 */
export function printPreflight(report: PreflightReport, cfg: Pick<HostedBotConfig, 'offers' | 'take'>, say: (l: string) => void): string[] {
  say(`Addresses: Phantasma ${report.address.pha}, Base ${report.address.base}`);
  const used = new Set([...cfg.offers.map((x) => x.symbol), ...cfg.take.map((x) => x.symbol)]);
  const blocking: string[] = [];
  for (const i of report.items) {
    const off = i.code === 'TOKEN_OFF';
    say(`preflight ${off ? 'off' : i.ok ? 'ok' : 'FAIL'} ${i.name}: ${i.text}`);
    if ((i.ok && !off) || WARN_ONLY.has(i.name)) continue;
    const m = /^escrow (\S+)$/.exec(i.name);
    if (m && !used.has(m[1]!)) continue;
    blocking.push(i.name);
  }
  return blocking;
}

/**
 * The rest of a dry run: the board's GETs and the plan. Sends nothing. With
 * an entry that tracks a price, it also looks at the price sources through
 * `prices` (GETs only, of the sources that are due; without a reader, none is
 * read) and says each source's price and each such entry's price now. `host`
 * names a host the bot runs on in place of this machine ("the Worker", as the
 * kit's own `host` of createHostedKit): a board that gets no answer is then
 * said of that host (unreachableText).
 */
export async function dryRunRest(kit: BotKit, cfg: Pick<HostedBotConfig, 'offers' | 'take' | 'acceptOnTheirOwn'> & Partial<Pick<HostedBotConfig, 'sizeFromBalances' | 'sizeEveryS' | 'holdBack'>>, x: { say: (l: string) => void; usdc: string; blocking: string[]; refused: () => { boardWrites: number; chainSends: number }; prices?: PriceReader; host?: string }): Promise<number> {
  const { say, usdc } = x;
  // The board's open offers (null: not read), which the lines of the kept offers below compare with.
  let book: Offer[] | null = null;
  // A read that got no answer is said in one sentence that names what happened (unreachableText), of this machine or of
  // the host the bot runs on, and the reads after it are not sent.
  let down = false;
  const read = async (what: string, f: () => Promise<void>) => {
    if (down) return;
    try {
      await f();
    } catch (e) {
      const unreachable = unreachableText(e, kit.board.api, { host: x.host });
      down = unreachable !== null;
      say(`Board: ${unreachable ?? `${what} could not be read (${explain(e)}).`}`);
    }
  };
  await read('the offers', async () => {
    const offers = await kit.board.offers();
    book = offers;
    say(`Board: ${offers.length} open offer(s).`);
    for (const line of bookLines(offers, usdc)) say(`  ${line}`);
  });
  await read('the feed', async () => {
    const feed = await kit.board.recent({ limit: 20 });
    say(`Board: ${feed.trades.length} trade(s) in the latest page of the feed of done trades.`);
  });
  await read('the reference price', async () => {
    for (const line of referenceLines(await kit.board.reference(), cfg, usdc)) say(line);
  });
  const kept = (await kit.store.listOffers()).filter((k) => k.closedAt == null);
  const tracking = cfg.offers.some((w) => w.track);
  // One look at the price sources of the entries that track a price, and each entry's price now from it.
  const prices = tracking ? await pricesDryRun(kit.network, cfg.offers, { say, usdc, reader: x.prices ?? new PriceReader({ now: Date.now }) }) : cfg.offers.map(() => null);
  const blocked = blockedOf(kit.network, cfg.offers, prices);
  if (cfg.sizeFromBalances === true) {
    await sizedDryRun(kit, cfg, { say, usdc, book, prices, blocked });
  } else {
    const view = pricedView(cfg.offers, prices);
    const { mine } = matchOffers(kept, view, { acceptOnTheirOwn: cfg.acceptOnTheirOwn, target: targetsOf(prices), ready: readyOf(blocked) });
    for (const [i, w] of view.entries()) {
      const k = mine[i];
      if (w.track) {
        // What the price step would do with its offer, then (when it has none left) what the sync would list.
        if (k && trackedDryStep(kit.network, w, k, prices[i] ?? null, book, { say, usdc }) === 'stays') continue;
        if (!k || isPriced(prices[i])) await trackedDryListing(kit, w, prices[i] ?? null, { say, usdc });
        continue;
      }
      if (k) {
        say(`Would keep offer #${k.id} listed: ${describeOffer(w, usdc)}.`);
        continue;
      }
      const short = await fundsShort(kit, w, usdc);
      say(short ? `Would not list ${describeOffer(w, usdc)} yet: ${short}.` : `Would list: ${describeOffer(w, usdc)}.`);
    }
  }
  for (const t of cfg.take) {
    say(`Would ${t.side} up to ${t.amount} ${t.symbol} every ${t.everyS} s, at ${t.side === 'buy' ? 'most' : 'least'} ${t.limit} ${usdc} per ${t.symbol}.`);
  }
  if (tracking && !prices.some(isPriced)) say(unpricedWords(cfg.offers, prices));
  const r = x.refused();
  say(`Dry run done: nothing was sent (board writes refused: ${r.boardWrites}, chain sends refused: ${r.chainSends}).`);
  if (x.blocking.length) say(`A real start would stop here: ${x.blocking.join(', ')} (above).`);
  return x.blocking.length ? 1 : 0;
}

/**
 * A dry run's closing line when no entry that tracks a price has one now, by
 * the kinds of their reasons (each said above): their sources, the rule that
 * the bot never meets its own other side, or anything else.
 */
function unpricedWords(offers: readonly BotOffer[], prices: ReadonlyArray<TrackedPrice | null>): string {
  const kinds = offers.flatMap((w, i) => {
    const p = prices[i];
    return w.track && !isPriced(p) ? [p?.kind ?? 'stale'] : [];
  });
  const head = 'No entry that tracks a price could be priced now: a start would list none of them';
  if (kinds.every((k) => k === 'stale' || k === 'too_few' || k === 'no_exchange')) return `${head} until their sources give a fresh SOUL price.`;
  if (kinds.every((k) => k === 'cross')) return `${head} while their prices now would meet this bot's own other side of SOUL.`;
  return `${head} until each has a price now (the reasons are above).`;
}

/** The option in words, for a start, a dry run and check-config: what is listed, how often the bot looks, what it holds back. */
export function sizingWords(cfg: Partial<Pick<HostedBotConfig, 'sizeEveryS' | 'holdBack'>>, usdc = 'USDC'): string {
  const held = Object.entries(cfg.holdBack ?? {}).filter(([, v]) => !/^0+(\.0+)?$/.test(v)).map(([k, v]) => `${v} ${k === HOLD_USDC ? usdc : k}`);
  return `Sizes its offers from the balances, looking every ${cfg.sizeEveryS ?? SIZE_EVERY_S} s: each offer lists what the bot holds (a buy offer: what its ${usdc} covers), at most its total${held.length ? `; it holds back ${held.join(', ')}` : ''}`;
}

/** The words after a sized offer that lists less than its config entry allows. */
const underTotal = (w: BotOffer, sized: BotOffer, usdc: string): string => (sized === w ? '' : ` (${w.side === 'sell' ? 'what the bot holds' : `what its ${usdc} covers`}; the config allows up to ${w.total} ${w.symbol})`);

/**
 * The kept open offer of each config entry, and the open offers no entry
 * lists: the one matcher of the runner (its syncs, its price step and its dry
 * runs), by offerFits (`sized`: sizeFromBalances; while an entry tracks a
 * price, a fixed entry never takes an offer the bot repriced). First the
 * entries with a price or a follow, in the config's order: each takes the
 * first open offer that is it as listed, or with `sized` the largest that is
 * it as the sizing lists it. Then each entry that tracks a price keeps the
 * offer `prefer` (offer id to entry: the previous match) gives it, while that
 * offer is open, unused and still fits it. Then the entries that track a
 * price and have no offer yet, in two rounds: first those that can be listed
 * at their price now (`ready`, per entry; missing: ready), then the others,
 * taking only what is left; each round in the config's order, each entry
 * taking an offer on its terms at whatever price it is listed at now: the
 * largest total (with `sized`), then the price nearest the entry's price now
 * (`target`; none: the lowest id). So each entry keeps the offer it had, and
 * an entry that can list keeps its offer, though an earlier one with the same
 * terms cannot list now.
 */
export function matchOffers(open: readonly LocalOffer[], offers: readonly BotOffer[], o: { acceptOnTheirOwn: boolean; sized?: boolean; target?: ReadonlyArray<bigint | null>; ready?: ReadonlyArray<boolean>; prefer?: ReadonlyMap<number, number> }): { mine: Array<LocalOffer | null>; others: LocalOffer[] } {
  const used = new Set<number>();
  const mine: Array<LocalOffer | null> = offers.map(() => null);
  const tracking = offers.some((w) => !!w.track);
  const fits = (k: LocalOffer, w: BotOffer): boolean => offerFits(k, w, { acceptOnTheirOwn: o.acceptOnTheirOwn, sized: o.sized === true, tracking });
  /** Entry `i` takes the best of the unused open offers that fit it and that `may` allows, if any. */
  const take = (i: number, may: (k: LocalOffer) => boolean): void => {
    const w = offers[i]!;
    const target = o.target?.[i] ?? null;
    const gap = (k: LocalOffer): bigint => {
      if (target === null) return 0n;
      const p = BigInt(k.price);
      return p > target ? p - target : target - p;
    };
    let best: LocalOffer | null = null;
    for (const k of open) {
      if (used.has(k.id) || !may(k) || !fits(k, w)) continue;
      if (best === null) {
        best = k;
        continue;
      }
      // The largest that fits: of two entries that differ in their total alone, the larger one keeps the larger listing
      // (the first that fits would hand it the smaller, and the larger would be cancelled as no entry's).
      if (o.sized && BigInt(k.tazTotal) !== BigInt(best.tazTotal)) {
        if (BigInt(k.tazTotal) > BigInt(best.tazTotal)) best = k;
        continue;
      }
      if (!w.track) continue;
      const g = gap(k), h = gap(best);
      if (g < h || (g === h && k.id < best.id)) best = k;
    }
    if (best) {
      used.add(best.id);
      mine[i] = best;
    }
  };
  offers.forEach((w, i) => { if (!w.track) take(i, () => true); });
  // Each entry that tracks a price keeps the offer it had.
  const prefer = o.prefer;
  if (prefer) offers.forEach((w, i) => { if (w.track) take(i, (k) => prefer.get(k.id) === i); });
  for (const ready of [true, false]) {
    offers.forEach((w, i) => { if (w.track && !mine[i] && (o.ready?.[i] ?? true) === ready) take(i, () => true); });
  }
  return { mine, others: open.filter((k) => !used.has(k.id)) };
}

/**
 * Of the entries `js` (indexes, in the config's order), the one whose price
 * now (`prices`) is nearest `price` (raw USDC): an entry with a price before
 * one without, the first on a tie; undefined when `js` is empty.
 */
function nearestEntry(js: readonly number[], prices: ReadonlyArray<TrackedPrice | null>, price: bigint): number | undefined {
  let best: number | undefined;
  let bestGap: bigint | null = null;
  for (const j of js) {
    const p = prices[j];
    const gap = isPriced(p) ? (p.raw > price ? p.raw - price : price - p.raw) : null;
    if (best === undefined || (gap !== null && (bestGap === null || gap < bestGap))) {
      best = j;
      bestGap = gap;
    }
  }
  return best;
}

/**
 * A dry run's offers with sizeFromBalances: what a look at the balances would
 * do now. It reads the balances and the board's public list only (a
 * heartbeat is a write, which a dry run never sends), so it knows what is
 * left of an offer only while the board lists it.
 */
async function sizedDryRun(kit: BotKit, cfg: Pick<HostedBotConfig, 'offers' | 'take' | 'acceptOnTheirOwn'> & Partial<Pick<HostedBotConfig, 'sizeEveryS' | 'holdBack'>>, x: { say: (l: string) => void; usdc: string; book: readonly Offer[] | null; prices: ReadonlyArray<TrackedPrice | null>; blocked: ReadonlyArray<string | null> }): Promise<void> {
  const { say, usdc, blocked } = x;
  say(`${sizingWords(cfg, usdc)}.`);
  const all = await kit.store.listOffers();
  // As a sync sees the entries: one that tracks a price with its price now.
  const view = pricedView(cfg.offers, x.prices);
  const { mine, others } = matchOffers(all.filter((k) => k.closedAt == null), view, { acceptOnTheirOwn: cfg.acceptOnTheirOwn, sized: true, target: targetsOf(x.prices), ready: readyOf(blocked) });
  for (const k of others) say(`Would cancel offer #${k.id}: the config no longer lists it.`);
  // The price step first: an offer it would cancel is left to the sizing as one without a listing.
  mine.forEach((k, i) => {
    const w = view[i]!;
    if (k && w.track && trackedDryStep(kit.network, w, k, x.prices[i] ?? null, x.book, { say, usdc }) === 'gone') mine[i] = null;
  });
  const trades = await kit.store.listTrades();
  const pha = cfg.offers.length ? await kit.pha.balances(kit.address.pha).catch(() => null) : null;
  const base = cfg.offers.some((w) => w.side === 'buy') ? await kit.base.readFunds(kit.address.base).catch(() => null) : null;
  const listed = mine.map((k): SizedListing | null => {
    if (!k) return null;
    const shown = x.book?.find((o) => o.id === k.id);
    return { id: k.id, total: BigInt(k.tazTotal), left: shown ? BigInt(shown.remaining) : null, hold: null };
  });
  const plan = planSizes({ network: kit.network, offers: view, blocked, take: cfg.take, listed, look: cfg.offers.map(() => true), pha, base, trades, kept: all, address: kit.address, holdBack: cfg.holdBack ?? {}, usdcSymbol: usdc });
  plan.steps.forEach((step, i) => {
    const w = view[i]!;
    const k = mine[i];
    const t = tokenOf(w.symbol)!;
    const at = (o: BotOffer): string => (w.track ? `, at ${o.price} ${usdc}` : '');
    const none = blocked[i] ?? null;
    if (step.do === 'list') say(`Would list: ${describeOffer(step.offer, usdc)}${underTotal(w, step.offer, usdc)}${at(step.offer)}.`);
    else if (step.do === 'relist') say(`Would cancel offer #${step.id}, which has ${units(step.left, t.decimals)} ${t.symbol} left, and list it again at ${w.side === 'sell' ? 'what the bot holds' : `what its ${usdc} covers`}: ${describeOffer(step.offer, usdc)}${underTotal(w, step.offer, usdc)}${at(step.offer)}.`);
    else if (step.do === 'unlist') say(`Would cancel offer #${step.id}: ${step.why}.`);
    // An entry that cannot be listed at its price now: that reason, as a start says it, whatever else the plan saw.
    else if (step.do === 'none') say(`Would not list ${describeOffer(w, usdc)} ${none !== null ? 'now' : 'yet'}: ${none ?? step.why}.`);
    // A kept offer of an entry that tracks a price: the price step's line said what becomes of it.
    else if (k && !w.track) say(`Would keep offer #${k.id} listed: ${describeOffer(sizedOffer(w, BigInt(k.tazTotal)), usdc)}${step.do === 'keep' && step.why ? ` (${step.why})` : ''}.`);
  });
}

/**
 * What a price step does with the kept offer `k` of an entry that tracks a
 * price (the RELIST_AFTER rule aside, which needs the board's word on
 * waiting takes): cancel it while the entry has no price, or while the board
 * lists it past the entry's limitPrice; reprice it once its price now is
 * MOVE_BPS from the price it is listed at (`listed`: the board's). When the
 * board does not show it (null), the price the bot last set for it, its
 * record's, stands for the board's; unless `doubt`: a reprice of it failed in
 * this run, so its record may be ahead of the board, and it is repriced to
 * its price now whatever the 0.5% rule says (`from` null: its price on the
 * board is not known). Else leave it.
 */
function trackedMove(w: BotOffer, k: LocalOffer, p: TrackedPrice | null, listed: bigint | null, doubt: boolean, usdc: string): { do: 'pull'; why: string; when: string } | { do: 'reprice'; from: bigint | null; to: bigint } | { do: 'keep'; at: bigint } {
  const t = w.track!;
  if (!isPriced(p)) return { do: 'pull', why: p?.why ?? 'its sources have not been read yet', when: 'once it has a price' };
  const limit = usdcToRaw(t.limitPrice);
  if (listed !== null && (w.side === 'sell' ? listed < limit : listed > limit)) {
    return { do: 'pull', why: `its listed price ${usdcText(listed)} ${usdc} is past its limitPrice ${t.limitPrice} ${usdc}`, when: 'at its price now' };
  }
  if (listed === null && doubt) return { do: 'reprice', from: null, to: p.raw };
  const from = listed ?? BigInt(k.price);
  const gap = p.raw > from ? p.raw - from : from - p.raw;
  return gap * 10_000n >= from * BigInt(MOVE_BPS) ? { do: 'reprice', from, to: p.raw } : { do: 'keep', at: from };
}

/** A dry run's line for the kept offer of an entry that tracks a price: what the price step would do with it; 'gone' when it would cancel it. A dry run has made no reprice: it compares with the board's price, or its record's. */
function trackedDryStep(network: Network, w: BotOffer, k: LocalOffer, p: TrackedPrice | null, book: readonly Offer[] | null, x: { say: (l: string) => void; usdc: string }): 'stays' | 'gone' {
  const shown = book?.find((o) => o.id === k.id);
  const m = trackedMove(w, k, p, shown ? BigInt(shown.price) : null, false, x.usdc);
  if (m.do === 'pull') {
    x.say(`Would cancel offer #${k.id}: ${m.why}.`);
    return 'gone';
  }
  if (k.priceHistory.length >= RELIST_AFTER) {
    x.say(`Would cancel offer #${k.id} to list it afresh: its price history holds ${k.priceHistory.length} prices (a start does so once no take waits on it).`);
    return 'gone';
  }
  if (m.do === 'reprice') {
    const refused = offerCheck(network, { symbol: k.symbol, tazTotal: k.tazTotal, tazMin: k.tazMin, tazMax: k.tazMax, price: m.to });
    if (refused) {
      x.say(`Would cancel offer #${k.id}: ${refusalWords(network, w, m.to, refused.text, x.usdc)}.`);
      return 'gone';
    }
    x.say(`Would reprice offer #${k.id} from ${usdcText(m.from ?? BigInt(k.price))} to ${usdcText(m.to)} ${x.usdc}.`);
    return 'stays';
  }
  x.say(`Would keep offer #${k.id} listed at ${usdcText(m.at)} ${x.usdc}: ${describeOffer(w, x.usdc)}.`);
  return 'stays';
}

/** A dry run's line for an entry that tracks a price and has no offer: what the sync would list (`w`: the priced view). */
async function trackedDryListing(kit: BotKit, w: BotOffer, p: TrackedPrice | null, x: { say: (l: string) => void; usdc: string }): Promise<void> {
  const { say, usdc } = x;
  if (!isPriced(p)) {
    say(`Would not list ${describeOffer(w, usdc)} now: ${p?.why ?? 'its sources have not been read yet'}.`);
    return;
  }
  const refused = listingProblem(kit.network, w);
  if (refused) {
    say(`Would not list ${describeOffer(w, usdc)} now: ${refusalWords(kit.network, w, p.raw, refused, usdc)}.`);
    return;
  }
  const short = await fundsShort(kit, w, usdc);
  say(short ? `Would not list ${describeOffer(w, usdc)} yet: ${short}.` : `Would list: ${describeOffer(w, usdc)}, at ${usdcText(p.raw)} ${usdc}.`);
}

/**
 * Why a source's price is missing, and what to do about it, for a dry run. A
 * source that takes a key and limits or refuses the bot: by whether a key is
 * set now (`keySet`), whether the attempt shown sent one (`sent`), and whether
 * the key set now can be sent (`sendable`, PriceReader.keySendable: a key
 * that a header cannot carry is never sent).
 */
function sourceAdvice(s: TrackSource, kind: FailKind, keySet: boolean, sent: boolean, sendable: boolean): string {
  const leave = `leave ${s} out of track.source`;
  if (kind === 'no_fetch') return '';
  if (KEYED_SOURCES.has(s) && (kind === 'rate_limited' || kind === 'refused')) {
    if (sent && !keySet) return ': its next read is made without a key';
    // A key set since the attempt shown, which sent none (a read without a key, before it was set): sent at the next
    // read, unless a header cannot carry it.
    if (keySet && !sent) return sendable ? ': its next read is made with its key' : `: check its key, or ${leave}`;
    if (kind === 'refused' && keySet) return `: check its key, or ${leave}`;
    if (sent) return `: its key allows no more reads for now; if it stays so, ${leave}`;
    return `: set a key for it (keyless reads from an address that many share, such as a cloud's, run out soon), or ${leave}`;
  }
  if (kind === 'refused' || kind === 'not_listed') return `: ${leave}`;
  return `: if it stays so, ${leave}`;
}

/**
 * A dry run's look at the price sources (GETs only): it reads the ones that
 * are due (a reader of its own: all of them; a host's shared reader: those
 * not read within their pace, nor waiting after failures), then says each
 * source's price or why it has none, as this look read it; a source it did
 * not read now is shown as the reader keeps it, with its times (one that was
 * due when the look began: the look had no time left for it). A source that
 * takes a key says whether one is set now, and whether the attempt shown sent
 * one. Then each entry's price now (pricesNow).
 */
async function pricesDryRun(network: Network, offers: readonly BotOffer[], x: { say: (l: string) => void; usdc: string; reader: PriceReader }): Promise<Array<TrackedPrice | null>> {
  const { say, usdc, reader } = x;
  const sources = trackedSources(offers);
  // A source this look reads has its last attempt at this time or later.
  const lookAt = reader.now();
  await reader.look(sources);
  const stamp = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  for (const s of sources) {
    const st = reader.state(s);
    const keySet = reader.keyed(s);
    const sent = st?.keyed === true;
    const key = !KEYED_SOURCES.has(s) ? '' : keySet ? (sent ? ' (with its key)' : ' (key set, not yet read with it)') : sent ? ' (no key; its last read sent one)' : ' (no key)';
    const head = `SOUL price from ${s}${key}`;
    if (!st) {
      say(`${head}: not read in this dry run.`);
      continue;
    }
    const f = st.failing;
    const failure = f ? `${FAIL_WORDS[f.kind]} (${f.kind})${sourceAdvice(s, f.kind, keySet, sent, reader.keySendable(s))}` : '';
    if (st.triedAt !== null && st.triedAt >= lookAt) {
      if (f) say(`${head}: none now, ${failure}.`);
      else if (st.usd !== null && st.at !== null) say(`${head}: ${usdText(BigInt(st.usd))} USD as of ${stamp(st.at)}.`);
      continue;
    }
    // Not read by this look: a host's shared reader read it within its pace, it waits after failures, or it was due and
    // the look's time ran out before it (slow sources, or other bots' looks holding the shared reader's turn).
    const when = st.nextAt <= lookAt ? 'due, but this look had no time left for it' : `its next read is due at ${stamp(st.nextAt)}`;
    const kept = `${head}: not read now (${when}); kept:`;
    if (f) say(`${kept} none since ${stamp(f.since)}, ${failure}.`);
    else if (st.usd !== null && st.at !== null) say(`${kept} ${usdText(BigInt(st.usd))} USD as of ${stamp(st.at)}.`);
  }
  const prices = pricesNow(offers, reader);
  offers.forEach((w, i) => {
    const p = prices[i];
    if (!w.track) return;
    const head = `Tracked: ${describeOffer(w, usdc)}`;
    if (!isPriced(p)) {
      say(`${head}: no price now: ${p?.why ?? 'its sources have not been read yet'}.`);
      return;
    }
    const apart = p.ref.used.length > 1 ? ` (${(p.ref.spreadBps / 100).toFixed(1)}% apart)` : '';
    const held = p.clamped ? ' (held at its limitPrice)' : '';
    const bid = w.side === 'buy' ? `; as a bid it lists down to ${usdcText(lowestListed(network, w))} ${usdc}, where its smallest trade is worth ${usdcText(P2P_CONFIG[network].base.usdcMin)} ${usdc}` : '';
    say(`${head}: SOUL at ${usdText(p.ref.usd)} USD on ${sourceWords(p.ref.used)}${apart}, so ${usdcText(p.raw)} ${usdc} now${held}; its limitPrice is ${limitWords(usdcToRaw(w.track.limitPrice), p.ref.usd)} SOUL's price${bid}.`);
  });
  return prices;
}

/** The book per token, in words: open asks and bids with the best price of each side. */
function bookLines(offers: readonly Offer[], usdc: string): string[] {
  const out: string[] = [];
  for (const sym of [...new Set(offers.map((o) => o.symbol))].sort()) {
    const asks = offers.filter((o) => o.symbol === sym && o.side === 'sell').map((o) => BigInt(o.price));
    const bids = offers.filter((o) => o.symbol === sym && o.side === 'buy').map((o) => BigInt(o.price));
    const best = (v: bigint[], hi: boolean) => (v.length ? units(v.reduce((a, b) => (hi ? (b > a ? b : a) : (b < a ? b : a))), USDC_DECIMALS) : '-');
    out.push(`${sym}: ${asks.length} ask(s), best ${best(asks, false)} ${usdc}; ${bids.length} bid(s), best ${best(bids, true)} ${usdc}`);
  }
  return out;
}

/** The most the P2P reference lets RA-priced and TAZ-priced trades disagree once TAZ is converted by the pool (build spec 3.2, tazCrossBand). */
const TAZ_CROSS_BAND = 0.15;
/** The most the P2P reference may sit outside the best bid and ask (build spec 3.2, bookBand). */
const BOOK_BAND = 0.1;

/**
 * The reference price of RA and TAZ (display only), and where the config's
 * fixed prices sit, in RA terms (a TAZ price times the reference pool's TAZ
 * per RA). The P2P reference built from trades compares the two tokens that
 * way (they may disagree by at most 15%) and drops trades priced far from
 * the others, so the two tokens' prices must keep one ratio. While the
 * reference price is "via SOUL", its level is information only: offers far
 * from it trade among themselves, but do not count as depth near it.
 */
export function referenceLines(ref: Reference, cfg: Pick<BotConfig, 'offers' | 'take'>, usdc = 'USDC'): string[] {
  const out: string[] = [];
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
  const ra = ref.tokens?.RA, taz = ref.tokens?.TAZ;
  const usd = (v: number | null) => (v == null ? 'none' : `$${v.toFixed(4)}`);
  const fix = (v: number) => v.toFixed(3);
  out.push(`Reference price (display only): RA ${usd(num(ra?.line))} (${ra?.basis ?? 'none'}), TAZ ${usd(num(taz?.line))} (${taz?.basis ?? 'none'}); via SOUL: RA ${usd(num(ra?.viaSoul))}, TAZ ${usd(num(taz?.viaSoul))}${ref.stale ? '; stale' : ''}.`);
  const r = num(ref.twap?.tazPerRa);
  out.push(`Reference pool #${ref.twap?.poolId ?? '?'}: ${r == null ? 'no TAZ per RA average yet' : `${r.toFixed(4)} TAZ per RA`} (${ref.twap?.status ?? 'unknown'}).`);
  if (r == null) {
    out.push('Calibration: not possible now (the reference pool has no TAZ per RA average yet).');
    return out;
  }
  // The config's fixed prices and its orders' limits, in RA terms.
  const inRa = [
    ...cfg.offers.filter((o) => o.price).map((o) => ({ sym: o.symbol, price: Number(o.price) })),
    ...cfg.take.map((t) => ({ sym: t.symbol, price: Number(t.limit) }))
  ].filter((p) => p.sym === 'RA' || p.sym === 'TAZ').map((p) => (p.sym === 'RA' ? p.price : p.price * r));
  if (inRa.length === 0) return out;
  const sorted = [...inRa].sort((a, b) => a - b);
  const level = sorted[Math.floor(sorted.length / 2)]!;
  out.push(`Calibration: in RA terms (TAZ times ${r.toFixed(4)}), the config's prices sit at ${fix(sorted[0]!)} to ${fix(sorted.at(-1)!)} ${usdc} per RA, around ${fix(level)}.`);
  const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
  const raSide = [...cfg.offers.filter((o) => o.price && o.symbol === 'RA').map((o) => Number(o.price)), ...cfg.take.filter((t) => t.symbol === 'RA').map((t) => Number(t.limit))];
  const tazSide = [...cfg.offers.filter((o) => o.price && o.symbol === 'TAZ').map((o) => Number(o.price) * r), ...cfg.take.filter((t) => t.symbol === 'TAZ').map((t) => Number(t.limit) * r)];
  if (raSide.length && tazSide.length) {
    const apart = Math.abs(mean(raSide) / mean(tazSide) - 1);
    out.push(`Calibration: its RA and TAZ prices are ${(apart * 100).toFixed(1)}% apart in RA terms (the P2P reference allows ${TAZ_CROSS_BAND * 100}%)${apart > TAZ_CROSS_BAND ? ': recalibrate the config, or trades at these prices fail the reference\'s TAZ cross-check' : ''}.`);
  }
  const raRef = num(ra?.line) ?? num(ra?.viaSoul);
  if (raRef != null) {
    const pct = (level / raRef) * 100;
    const far = Math.abs(level / raRef - 1) > BOOK_BAND;
    const note = !far ? '' : ra?.basis === 'p2p'
      ? ': far from the P2P reference price; recalibrate the config'
      : ': offers this far from it trade with each other, but do not count as depth near the reference price';
    out.push(`Calibration: that level is ${pct.toFixed(1)}% of the reference price of RA (${usd(raRef)}, ${ra?.basis ?? 'via_soul'})${note}.`);
  }
  return out;
}

/**
 * For a host that runs the bot in sessions rather than as one long process:
 * a Cloudflare Durable Object, whose alarms run for minutes at a time
 * (cloudflare/). Each session builds the kit, runs trade() until `until`
 * aborts, and closes the kit; the next session carries on from the store.
 */
export interface TradeSession {
  /**
   * Aborting it ends the session at once, as a second Ctrl-C ends a run, but
   * as a pause: nothing is cancelled, the offers stay listed (the next
   * session's heartbeats come well inside their 90 s), and every trade stays
   * in the store for the next session. trade() then returns SESSION_PAUSED.
   */
  readonly until: AbortSignal;
  /** The bot was told to stop before this session: it cancels its offers and finishes its trades, as after a first Ctrl-C. */
  readonly stopping?: boolean;
  /** When each recurring order (cfg.take[i]) is next due, kept by the host across sessions: read at the start, written after each order. */
  readonly takeDue?: { load(): number[] | Promise<number[]>; save(due: readonly number[]): void | Promise<void> };
  /**
   * When the offers were last sized from the balances (cfg.sizeFromBalances;
   * ms, or null for never), kept by the host across sessions: read at the
   * start, written after each timed look with that look's sentence (for the
   * host's status). Without it every session would size its offers at its
   * start.
   */
  readonly sized?: { load(): number | null | Promise<number | null>; save(at: number, said?: string): void | Promise<void> };
  /** Where each price step leaves the state of the entries that track a price (for the host's status). A save that fails changes nothing. */
  readonly tracked?: { save(s: TrackedStatus): void | Promise<void> };
}

/** The entries that track a price as the latest price step left them (TradeSession.tracked). */
export interface TrackedStatus {
  /** When that step ran (ms). */
  at: number;
  /** Each such entry, in the config's order. */
  entries: Array<{
    /** The entry in words (describeOffer). */
    offer: string;
    /** Its price now (USDC per SOUL, as text), or null when it has none. */
    price: string | null;
    /** Its offer on the board and the price it is listed at (USDC text), or null when it has none. */
    listed: { id: number; price: string } | null;
    /** Why it has no price now, or null. */
    why: string | null;
  }>;
}

/** What trade() returns when its session ended (TradeSession.until): nothing was stopped, and the next session carries on. */
export const SESSION_PAUSED = 75;

export interface TradeOptions {
  /** Receives the bot's lines (redacted). */
  say: (l: string) => void;
  /** The USDC symbol of the network, for lines. */
  usdc: string;
  now: () => number;
  sleep: SleepFn;
  /** The first SIGINT or SIGTERM stops gracefully (offers cancelled, trades finished); a second one ends at once. */
  signals: SignalSource;
  /** Run as one session of a host (TradeSession) rather than until a Ctrl-C. */
  session?: TradeSession;
  /**
   * Reads SOUL's price for the entries that track it (`track`): runBot
   * makes one, a host one for all of its bots. Without it such an entry gets
   * a reader with no fetch, which reads nothing, and it is never listed.
   */
  prices?: PriceReader;
}

/**
 * The trading part of a run, until a Ctrl-C (see the file comment), or for
 * one session of a host (TradeOptions.session). Returns 0 once a stop has
 * finished every trade, 1 when run() stopped on a failure, 130 after a
 * second Ctrl-C, and SESSION_PAUSED when the session's `until` ended it.
 */
export async function trade(kit: BotKit, cfg: HostedBotConfig, x: TradeOptions): Promise<number> {
  const { say, usdc, now, sleep, signals, session } = x;
  const notes = new Map<string, string>();
  const note = (key: string, line: string) => {
    if (notes.get(key) === line) return;
    notes.set(key, line);
    say(line);
  };
  const runCtl = new AbortController();
  let stopping = session?.stopping === true;
  let forced = false;
  let paused = false;
  let finished = false;
  let presses = 0;
  let lastPress = 0;
  let wake: (() => void) | null = null;
  const wakeUp = () => {
    const w = wake;
    wake = null;
    w?.();
  };
  const onSignal = () => {
    const t = now();
    if (presses > 0 && t - lastPress < DOUBLE_SIGNAL_MS) return;
    presses++;
    lastPress = t;
    if (presses === 1) {
      stopping = true;
      say(session
        ? 'Stopping: no new offers or takes. The bot cancels its offers and finishes its running trades, then stops (its state is kept).'
        : 'Stopping: no new offers or takes. The bot cancels its offers and finishes its running trades, then exits. Press Ctrl-C again to exit now (its state is kept; the next start resumes the trades).');
    } else {
      forced = true;
      say('Exiting now. The bot\'s state is kept: run it again to resume its trades.');
      runCtl.abort();
    }
    wakeUp();
  };
  signals.on('SIGINT', onSignal);
  signals.on('SIGTERM', onSignal);
  // A host's session ends at `until`: a pause, not a stop (nothing is cancelled; the next session carries on).
  const onUntil = () => {
    if (finished) return;
    paused = true;
    runCtl.abort();
    wakeUp();
  };
  if (session?.until.aborted) onUntil();
  else session?.until.addEventListener('abort', onUntil, { once: true });

  /**
   * Until when nothing new of this kind goes out: the store holds a create (a listing, or a take) that was sent a
   * moment ago and whose answer never came, because the session that sent it was cut off or the answer was lost.
   * It may exist on the board, and the bot's records do not show it yet. run() asks the board about it once it is
   * a minute old, keeps what was made (an offer nobody saw listed is then cancelled) and clears it. 0: there is
   * none. One older than SETTLE_MS holds nothing back: an entry the board never answers about, or one kept for the
   * operator, must not stop the bot's listings for good.
   */
  const unsettledUntil = async (kind: 'offer' | 'take'): Promise<number> => {
    let until = 0;
    for (const p of await kit.store.listPending()) {
      if (p.kind === kind && p.sentAt != null && Math.abs(now() - p.sentAt) < SETTLE_MS) until = Math.max(until, p.sentAt + SETTLE_MS);
    }
    return until;
  };

  const halted = (): boolean => stopping || runCtl.signal.aborted;

  // ── Offers that track a price (`track`) ─────────────────────────────────────
  const tracking = cfg.offers.some((w) => w.track);
  /** The sources the entries track: each price step reads the due ones. */
  const trackSources = trackedSources(cfg.offers);
  /** Reads SOUL's price: the host's (shared by its bots) or this run's own; without a fetch it reads nothing. */
  const reader: PriceReader | null = tracking ? x.prices ?? new PriceReader({ now }) : null;
  /** Per entry: its price now (an entry that tracks a price; pricesNow), from the latest price step; null for every other entry. */
  let prices: Array<TrackedPrice | null> = cfg.offers.map(() => null);
  /** Per entry: why an entry that tracks a price cannot be listed at its price now (blockedOf), from the same step; null for every other entry. The syncs and the matcher go by it. */
  let blocked: Array<string | null> = blockedOf(cfg.network, cfg.offers, prices);
  /** The kept open offers of the entries that track a price: offer id, entry. From the latest step's match and every listing since; each match keeps them where it can (`prefer`). */
  const trackedBy = new Map<number, number>();
  /**
   * Such offers that closed since a step mapped them (the board closed one fully taken while its last take may still
   * wait, or a reprice found it closed): offer id, the entry that listed it, and when the bot saw it closed. The accept
   * guard judges a take on one by that entry. Forgotten after TAKE_SEEN_MS (the board cancels a take after two minutes).
   */
  const closedBy = new Map<number, { i: number; at: number }>();
  /** Such offers whose cancel failed (UNCONFIRMED), with what to say once it is done: their takes are held, and each price step tries the cancel again. */
  const unconfirmed = new Map<number, { why: string; when: string }>();
  /**
   * Such offers whose reprice failed in this run (not a refusal of the kit, nor a close): their record may be ahead of
   * the board, so while the board's list does not show them they are repriced to their price now. A reprice that
   * succeeds, or the board's list showing the offer, clears it.
   */
  const boardDoubt = new Set<number>();
  /**
   * When the accept guard first saw each take on such an offer (ms), or just after a reading of its entry's exchanges
   * that the guard saw timed after now (the machine's clock stepped back since that read): a price read before that
   * does not count for it.
   */
  const takeSeen = new Map<number, number>();
  /** The exchange sources a waiting take wants read now: the loop runs a price step for it (FORCE_GAP_MS after the last at the soonest). */
  const forceWanted = new Set<TrackSource>();
  /** When the last price step started (ms). */
  let steppedAt = Number.NEGATIVE_INFINITY;
  /** The key of the note that says why entry `i` is not listed, as its mode's sync keys it. */
  const postKey = (i: number): string => (sizing ? `post:${i}:${describeOffer(cfg.offers[i]!)}` : `post:${describeOffer(cfg.offers[i]!)}`);
  /** Whether a kept offer is entry `w` by its terms, as the syncs match them (offerFits; with sizeFromBalances: at the offer's own total). */
  const fitsEntry = (k: LocalOffer, w: BotOffer): boolean => offerFits(k, w, { acceptOnTheirOwn: cfg.acceptOnTheirOwn, sized: sizing, tracking });

  /** Whether the board shows no take on `k` waiting for the bot's answer (which a cancel would cancel); false when one waits, or the board does not say. */
  const noTakeWaits = async (k: LocalOffer): Promise<boolean> => {
    try {
      const ours = new Set((await kit.store.listTrades()).map((t) => t.id));
      const a = await kit.board.heartbeat(k.id, k.makerToken, { retries: 1, maxRetryAfter: 10 });
      return a.offer.status === 'open' && !a.trades.some((t) => t.status === 'requested' || !ours.has(t.id));
    } catch {
      return false;
    }
  };

  /**
   * Cancel offer `k` of entry `i` (a pull): true once it is cancelled, said as
   * `line` when given. When the cancel fails the offer stays matched and is
   * UNCONFIRMED: its takes are held, its entry is not listed again, and the
   * next price step tries the cancel again. 'wide': it failed for the board as
   * a whole.
   */
  const pull = async (k: LocalOffer, i: number, why: string, when: string, line?: string): Promise<boolean | 'wide'> => {
    try {
      await kit.cancelOffer(k.id);
    } catch (e) {
      unconfirmed.set(k.id, { why, when });
      note(`pull:${k.id}`, `Offer #${k.id} could not be cancelled yet (${explain(e)}): its takes are not accepted until it is.`);
      return boardWide(e) ? 'wide' : false;
    }
    unconfirmed.delete(k.id);
    trackedBy.delete(k.id);
    boardDoubt.delete(k.id);
    notes.delete(`pull:${k.id}`);
    say(line ?? `Offer #${k.id} cancelled: ${why}; the bot lists it again ${when}.`);
    // Its entry's next listing starts afresh, with no waits of a take counted (sizeFromBalances).
    if (i >= 0) {
      waited.delete(i);
      again.delete(i);
    }
    return true;
  };

  /**
   * The price step (with an entry that tracks a price), before each sync and
   * when a waiting take asks for a fresh price: a look at the sources, each
   * such entry's price now, and for each of their kept offers a cancel tried
   * again, a pull, a reprice in place, or nothing. The host's status gets
   * what it left.
   */
  const priceStep = async (): Promise<void> => {
    const force = [...forceWanted];
    forceWanted.clear();
    steppedAt = now();
    for (const [id, at] of takeSeen) {
      if (steppedAt - at <= TAKE_SEEN_MS) continue;
      takeSeen.delete(id);
      notes.delete(`guard:${id}`);
    }
    for (const [id, c] of closedBy) if (steppedAt - c.at > TAKE_SEEN_MS) closedBy.delete(id);
    for (const line of await reader!.look(trackSources, { signal: runCtl.signal, stop: () => stopping, force })) say(line);
    if (halted()) return;
    prices = pricesNow(cfg.offers, reader!);
    blocked = blockedOf(cfg.network, cfg.offers, prices);
    const open = (await kit.store.listOffers()).filter((k) => k.closedAt == null);
    for (const id of [...unconfirmed.keys()]) if (!open.some((k) => k.id === id)) unconfirmed.delete(id);
    // Each entry keeps the offer it had (the latest match, and every listing since).
    const { mine } = matchOffers(open, cfg.offers, { acceptOnTheirOwn: cfg.acceptOnTheirOwn, sized: sizing, target: targetsOf(prices), ready: readyOf(blocked), prefer: trackedBy });
    // Swapped in at once, after the store's answer: the accept guard never sees a map that is half made. An offer the
    // map held that is no longer open (the board closed it fully taken, and its last take may still wait) keeps the
    // entry that listed it, for the guard.
    const openIds = new Set(open.map((k) => k.id));
    for (const [id, i] of trackedBy) if (!openIds.has(id)) closedBy.set(id, { i, at: now() });
    trackedBy.clear();
    const listed = mine.map((k, i) => (k && cfg.offers[i]!.track ? k : null));
    listed.forEach((k, i) => { if (k) trackedBy.set(k.id, i); });
    // Their prices on the board: a reprice writes the bot's record before the board takes it.
    let book: Offer[] | null = null;
    if (listed.some(Boolean)) {
      try {
        book = await kit.board.offers({ symbol: 'SOUL' }, { ...BOOK_CALL, signal: runCtl.signal });
        notes.delete('track:book');
      } catch (e) {
        if (halted()) return;
        note('track:book', `The board's list of SOUL offers could not be read now (${explain(e)}): each tracked offer is compared with the price the bot last set for it, and one whose reprice failed in this run is repriced to its price now.`);
      }
    }
    const repriced = new Map<number, bigint>();
    let pass = true;
    // A cancel that failed is tried again first, whatever the price says now.
    for (const k of open) {
      const u = unconfirmed.get(k.id);
      if (!u || !pass) continue;
      if (halted()) return;
      const i = listed.findIndex((l) => l?.id === k.id);
      // Its reason is the one it was asked for; once its entry can be listed at its price now, the bot says so instead.
      const line = i >= 0 && blocked[i] === null ? `Offer #${k.id} cancelled: its cancel was asked for when ${u.why}; the bot lists its entry again at its price now.` : undefined;
      const r = await pull(k, i, u.why, u.when, line);
      if (r === true && i >= 0) listed[i] = null;
      if (r === 'wide') pass = false;
    }
    for (const [i, w] of cfg.offers.entries()) {
      const k = listed[i];
      if (!w.track || !k || unconfirmed.has(k.id)) continue;
      if (!pass || halted()) break;
      const p = prices[i] ?? null;
      const shown = book?.find((o) => o.id === k.id);
      if (shown) boardDoubt.delete(k.id);
      const m = trackedMove(w, k, p, shown ? BigInt(shown.price) : null, boardDoubt.has(k.id), usdc);
      let why: string | null = null, when = '';
      if (m.do === 'pull') {
        why = m.why;
        when = m.when;
      } else if (k.priceHistory.length >= RELIST_AFTER && (await noTakeWaits(k))) {
        why = `its price history holds ${k.priceHistory.length} prices, and a new listing starts it again`;
        when = 'at its price now';
      }
      if (why !== null) {
        if (halted()) break;
        const r = await pull(k, i, why, when);
        if (r === true) {
          listed[i] = null;
          // Said just now: the sync does not say it again while it stays so.
          if (!isPriced(p)) notes.set(postKey(i), `Not listing ${describeOffer(w, usdc)} now: ${p?.why ?? 'its sources have not been read yet'}.`);
        }
        if (r === 'wide') pass = false;
        continue;
      }
      if (m.do !== 'reprice' || !isPriced(p)) continue;
      if (halted()) break;
      try {
        await kit.repriceOffer(k.id, { price: usdcText(m.to) });
        boardDoubt.delete(k.id);
        repriced.set(k.id, m.to);
        notes.delete(`reprice:${k.id}`);
        const soul = `SOUL at ${usdText(p.ref.usd)} USD on ${sourceWords(p.ref.used)}, ${marginText(w.side, w.track.marginBps)}`;
        say(m.from === null
          ? `Offer #${k.id} repriced to ${usdcText(m.to)} ${usdc} (its price on the board was not known; ${soul}).`
          : `Offer #${k.id} repriced from ${usdcText(m.from)} to ${usdcText(m.to)} ${usdc} (${soul}).`);
      } catch (e) {
        if (e instanceof SafetyError && e.code === 'OFFER_INVALID') {
          // Check 7 at the new price, before anything was sent: listed at the old price no longer, listed again once it can be.
          const r = await pull(k, i, refusalWords(cfg.network, w, m.to, e.detail, usdc), 'once the kit takes it at its price');
          if (r === true) listed[i] = null;
          if (r === 'wide') pass = false;
        } else if (e instanceof BoardError && e.code === 'CLOSED') {
          // Closed on the board (filled, or cancelled where the bot's record missed it): recorded, and listed afresh. Its
          // last take may still wait: the guard judges it by this entry.
          try {
            await kit.cancelOffer(k.id);
            listed[i] = null;
            trackedBy.delete(k.id);
            closedBy.set(k.id, { i, at: now() });
            say(`Offer #${k.id} is closed on the board: the bot lists its entry afresh.`);
          } catch (e2) {
            note(`cancel:${k.id}`, `Offer #${k.id}, which the board has closed, could not be recorded as closed yet (${explain(e2)}).`);
          }
        } else {
          // The record may now be ahead of the board: its price there is not known until the board shows it again.
          boardDoubt.add(k.id);
          note(`reprice:${k.id}`, `Offer #${k.id} could not be repriced yet (${explain(e)}); the bot tries again at its next price step.`);
          if (boardWide(e)) pass = false;
        }
      }
    }
    if (!session?.tracked) return;
    const entries: TrackedStatus['entries'] = [];
    cfg.offers.forEach((w, i) => {
      if (!w.track) return;
      const p = prices[i] ?? null;
      const k = listed[i];
      const shown = k ? book?.find((o) => o.id === k.id) : undefined;
      const at = k ? repriced.get(k.id) ?? (shown ? BigInt(shown.price) : BigInt(k.price)) : null;
      entries.push({
        offer: describeOffer(w, usdc), price: isPriced(p) ? usdcText(p.raw) : null,
        listed: k && at !== null ? { id: k.id, price: usdcText(at) } : null, why: isPriced(p) ? null : p?.why ?? 'its sources have not been read yet'
      });
    });
    try {
      await session.tracked.save({ at: now(), entries });
    } catch {
      // The status only: the next step saves it again.
    }
  };

  /**
   * The accept guard (botPolicy's `tracked`), with an entry that tracks a
   * price. It takes the take's offer by its terms, whatever its record says of
   * being open (the board may have closed it fully taken while this take
   * waits): the tracked entry the latest match gave it, or the one that listed
   * it when it closed since (closedBy), while it still fits it; else an entry
   * without `track` that it fits (offerFits: never an offer the bot repriced),
   * whose takes keep the kit's own rule (a fixed entry's at its price only, a
   * following entry's by its follow settings); else, of the tracked entries it
   * fits, the one whose price now is nearest the offer's price, one that can
   * be listed now first; else it is no entry's (the bot cancels it), and its
   * takes are held. A take on an offer of a tracked entry is accepted only when
   * the offer is not waiting for a cancel (UNCONFIRMED), the entry has a price
   * now (pricesNow), made with a read of one of its exchanges after the take
   * came (when it tracks one; the guard asks the loop to read them now; a
   * reading timed after now, as the machine's clock stepped back since it was
   * read, never counts as one, not even once the clock has passed its time
   * again), the take's price is within the entry's limitPrice, and it is no
   * worse for the bot than the price now by more than TAKE_SLIP_BPS. Else the
   * take is held: the kit asks again a few seconds later, and the board
   * cancels a take never answered after two minutes.
   */
  const guard = async (t: Trade, offer: LocalOffer): Promise<boolean> => {
    const hold = (why: string): boolean => {
      note(`guard:${t.id}`, `Take #${t.id} on offer #${offer.id} waits: ${why}.`);
      return false;
    };
    if (unconfirmed.has(offer.id)) return hold('the offer could not be cancelled yet, and its takes are not accepted until it is');
    let atNow: Array<TrackedPrice | null> | null = null;
    let i = trackedBy.get(offer.id) ?? closedBy.get(offer.id)?.i;
    if (i === undefined || !cfg.offers[i]?.track || !fitsEntry(offer, cfg.offers[i]!)) {
      const plain = cfg.offers.find((w) => !w.track && fitsEntry(offer, w));
      if (plain) {
        if (plain.follow || BigInt(t.price) === usdcToRaw(plain.price!)) return true;
        return hold(`its price ${usdcText(BigInt(t.price))} ${usdc} is not the entry's price ${plain.price} ${usdc}`);
      }
      atNow = pricesNow(cfg.offers, reader!);
      const ready = readyOf(blockedOf(cfg.network, cfg.offers, atNow));
      const fitting = [...cfg.offers.keys()].filter((j) => cfg.offers[j]!.track && fitsEntry(offer, cfg.offers[j]!));
      const canList = fitting.filter((j) => ready[j]);
      i = nearestEntry(canList.length ? canList : fitting, atNow, BigInt(offer.price));
      if (i === undefined) return hold('no entry of the config lists this offer as it is listed now: the bot cancels it');
    }
    const w = cfg.offers[i]!;
    const tr = w.track!;
    const exchanges = tr.sources.filter((s) => EXCHANGES.has(s));
    const seenAt = now();
    if (!takeSeen.has(t.id)) takeSeen.set(t.id, seenAt);
    // A reading of its exchanges timed after now was read before the machine's clock stepped back: it never counts as
    // read after the take, not even once the clock has passed its time again. Only a reading after it does.
    for (const s of exchanges) {
      const readAt = reader!.state(s)?.readAt ?? null;
      if (readAt !== null && readAt > seenAt) takeSeen.set(t.id, Math.max(takeSeen.get(t.id)!, readAt + 1));
    }
    const first = takeSeen.get(t.id)!;
    const p = (atNow ?? pricesNow(cfg.offers, reader!))[i] ?? null;
    if (!isPriced(p)) return hold(p?.why ?? 'its sources have not been read yet');
    if (exchanges.length && p.ref.freshAt < first) {
      for (const s of exchanges) forceWanted.add(s);
      wakeUp();
      return hold(`a price from ${sourceWords(exchanges)} read after it came (the bot reads ${exchanges.length > 1 ? 'them' : 'it'} now)`);
    }
    const price = BigInt(t.price);
    const limit = usdcToRaw(tr.limitPrice);
    if (w.side === 'sell' ? price < limit : price > limit) {
      return hold(`its price ${usdcText(price)} ${usdc} is ${w.side === 'sell' ? 'under' : 'over'} the entry's limitPrice ${tr.limitPrice} ${usdc}`);
    }
    const slip = w.side === 'sell' ? price * 10_000n < p.raw * BigInt(10_000 - TAKE_SLIP_BPS) : price * 10_000n > p.raw * BigInt(10_000 + TAKE_SLIP_BPS);
    if (slip) return hold(`its price ${usdcText(price)} ${usdc} is more than ${TAKE_SLIP_BPS / 100}% ${w.side === 'sell' ? 'under' : 'over'} the offer's price now`);
    notes.delete(`guard:${t.id}`);
    return true;
  };

  const syncOffers = async (): Promise<void> => {
    // Read before the kept offers: run() keeps the offer a create made before it clears the create's entry, so what
    // was made is never missing from both.
    const held = await unsettledUntil('offer');
    const kept = (await kit.store.listOffers()).filter((k) => k.closedAt == null);
    // This sync's entries: one that tracks a price with its price now (one object for every check of this sync).
    const view = pricedView(cfg.offers, prices);
    const { mine, others } = matchOffers(kept, view, { acceptOnTheirOwn: cfg.acceptOnTheirOwn, target: targetsOf(prices), ready: readyOf(blocked), prefer: trackedBy });
    mine.forEach((k, i) => { if (k && view[i]!.track) trackedBy.set(k.id, i); });
    for (const [i, w] of view.entries()) {
      if (stopping || runCtl.signal.aborted) return;
      if (mine[i]) continue;
      const key = `post:${describeOffer(w)}`;
      // An entry that tracks a price and cannot be listed at its price now: no price, or check 7 at it (the kit's own
      // refusal, in words that do not change with the price).
      const none = blocked[i] ?? null;
      if (none !== null) {
        note(key, `Not listing ${describeOffer(w, usdc)} now: ${none}.`);
        continue;
      }
      if (now() < held) {
        // Listed now, it could stand on the board twice: the next sync lists it, once run() has settled the other.
        note(key, `Not listing ${describeOffer(w, usdc)} yet: ${UNSETTLED}.`);
        continue;
      }
      const short = await fundsShort(kit, w, usdc);
      if (short) {
        note(key, `Not listing ${describeOffer(w, usdc)} now: ${short}.`);
        continue;
      }
      try {
        const rec = await kit.postOffer({ ...bareOffer(w), acceptOnTheirOwn: cfg.acceptOnTheirOwn });
        notes.delete(key);
        if (w.track) {
          trackedBy.set(rec.id, i);
          say(`Listed offer #${rec.id}: ${describeOffer(w, usdc)}, at ${w.price} ${usdc} now.`);
        } else {
          say(`Listed offer #${rec.id}: ${describeOffer(w, usdc)}.`);
        }
      } catch (e) {
        note(key, `Could not list ${describeOffer(w, usdc)}: ${explain(e)}`);
      }
    }
    for (const k of others) {
      // An offer whose pull failed is the price step's: it tries that cancel again, with its own reason.
      if (unconfirmed.has(k.id) || stopping || runCtl.signal.aborted) continue;
      try {
        await kit.cancelOffer(k.id);
        say(`Offer #${k.id} cancelled: the config no longer lists it.`);
      } catch (e) {
        note(`cancel:${k.id}`, `Offer #${k.id}, which the config no longer lists, could not be cancelled yet (${explain(e)}).`);
      }
    }
  };

  // ── Offers sized from the balances (cfg.sizeFromBalances) ───────────────────
  const sizing = cfg.sizeFromBalances === true;
  const sizeEveryMs = (cfg.sizeEveryS ?? SIZE_EVERY_S) * 1000;
  /** A look that left something undecided is made again after this long, not after the whole sizeEveryS. */
  const sizeAgainMs = Math.min(SHORT_AGAIN_MS, sizeEveryMs);
  /** The time the next look is counted from (ms; what the host keeps): null, never looked, so the first sync looks. */
  let sizedAt: number | null = null;
  /** When this session last looked at every offer, and whether that look left something undecided other than a waiting take. */
  let lookedAt: number | null = null;
  let loose = false;
  /** The entries a take waited on: looked at again at each sync, until decided; and how many looks in a row each has waited. */
  let again = new Set<number>();
  const waited = new Map<number, number>();
  /** Per kept offer: what its own trades had taken when the bot last looked at it for being used up. */
  const usedUp = new Map<number, bigint>();
  /** Per entry: until when it is not listed, after a listing whose answer from the board was lost. */
  const settling = new Map<number, number>();
  /** The entries that had no listing and nothing to list at the last look, and until when they are not read again. */
  let shortOf = '';
  let shortUntil = 0;

  /**
   * The sync with sizeFromBalances. Every time: an offer no entry lists is
   * cancelled, and an entry without a listing is listed at what the bot
   * holds. When the timed look is due as well: every listing is compared
   * with the balances and, where planSizes says so, cancelled and listed
   * again. An offer whose own trades have used it up is looked at without
   * waiting for the timed look, and so is one a take waited on.
   *
   * A look compares what is listed with what the bot holds, so making it
   * twice changes nothing the second time: a session cut in the middle only
   * makes it again.
   */
  const syncSized = async (): Promise<void> => {
    const halted = (): boolean => stopping || runCtl.signal.aborted;
    // Read before the kept offers, as in syncOffers: an entry without a listing is held while a listing sent a moment
    // ago may still exist on the board.
    const held = await unsettledUntil('offer');
    const heldUntil = (i: number): number => Math.max(settling.get(i) ?? 0, held);
    const all = await kit.store.listOffers();
    // This sync's entries: one that tracks a price with its price now (one object for every check of this sync); why
    // one that cannot be listed at its price now is not listed is the price step's `blocked`.
    const view = pricedView(cfg.offers, prices);
    const { mine, others } = matchOffers(all.filter((k) => k.closedAt == null), view, { acceptOnTheirOwn: cfg.acceptOnTheirOwn, sized: true, target: targetsOf(prices), ready: readyOf(blocked), prefer: trackedBy });
    mine.forEach((k, i) => { if (k && view[i]!.track) trackedBy.set(k.id, i); });
    // An offer no entry lists goes first: what it promised is then free for the entries.
    for (const k of others) {
      if (halted()) return;
      // An offer whose pull failed is the price step's: it tries that cancel again, with its own reason.
      if (unconfirmed.has(k.id)) continue;
      try {
        await kit.cancelOffer(k.id);
        say(`Offer #${k.id} cancelled: the config no longer lists it.`);
      } catch (e) {
        note(`cancel:${k.id}`, `Offer #${k.id}, which the config no longer lists, could not be cancelled yet (${explain(e)}).`);
      }
    }
    if (cfg.offers.length === 0) return;
    if (now() < held && mine.some((k, i) => !k && blocked[i] === null)) note('unsettled', `Not listing what has no listing yet: ${UNSETTLED}.`);
    else notes.delete('unsettled');
    // An entry that tracks a price and cannot be listed at its price now (no price, or the kit's refusal at it) is not
    // listed, and not sized: said here, as a look may not come.
    view.forEach((w, i) => {
      const none = blocked[i] ?? null;
      if (!mine[i] && none !== null) note(`post:${i}:${describeOffer(w)}`, `Not listing ${describeOffer(w, usdc)} now: ${none}.`);
    });
    // The trades first, then the balances: a lock that lands in between is counted twice (still owed, and gone from
    // the balance), never not at all.
    const trades = await kit.store.listTrades();
    const known = new Set(trades.map((t) => t.id));
    const full = sizedAt === null || now() >= sizedAt + sizeEveryMs || now() < sizedAt;
    // What each listing's own trades have taken from it, as the board counts it: a take is given back only when it was
    // never accepted. Under one smallest trade left, the board no longer shows the offer.
    const taken = mine.map((k) => (k ? trades.reduce((sum, r) => {
      const givenBack = r.status === 'cancelled' || (r.endedAt !== undefined && (r.status === undefined || r.status === 'requested'));
      return r.maker && r.offerId === k.id && !givenBack ? sum + BigInt(r.taz) : sum;
    }, 0n) : 0n));
    const look = cfg.offers.map((w, i) => {
      const k = mine[i];
      if (!k) return false;
      if (full || again.has(i)) return true;
      return w.follow?.dailyMax === undefined && BigInt(k.tazTotal) - taken[i]! < tokenToRaw(w.symbol, w.min) && usedUp.get(k.id) !== taken[i];
    });
    // An entry that cannot be listed at its price now is left out: it is not short of anything, and nothing is read for
    // it; it is listed at the first sync after its price allows it.
    const unlisted = cfg.offers.map((_, i) => !mine[i] && now() >= heldUntil(i) && blocked[i] === null);
    const missing = unlisted.map((u, i) => (u ? String(i) : '')).join(',');
    if (!look.some(Boolean) && (!unlisted.some(Boolean) || (missing === shortOf && now() < shortUntil))) return;
    if (halted()) return;
    // An entry without a listing has its balance read also while it is held back after a lost answer.
    const active = new Set(cfg.offers.filter((_, i) => look[i] || !mine[i]).map(drawsOn));
    // A USDC lock of the bot's own that was sent and is not reported yet: its USDC may or may not have left the
    // balance, so a buy offer is not decided on those figures.
    const lockOnItsWay = trades.some((r) => r.role === 'B' && !r.endedAt && r.txs.baseLock !== undefined && (r.status === 'accepted' || r.status === 'pha_locked'));
    let pha: PhaBalances | null = null;
    let base: { usdc: bigint; eth: bigint } | null = null;
    try {
      pha = await kit.pha.balances(kit.address.pha);
      notes.delete('size:pha');
    } catch (e) {
      note('size:pha', `The bot's Phantasma balances could not be read (${explain(e)}): its offers stay as they are, and it looks again later.`);
    }
    if (pha && active.has('buy')) {
      try {
        base = await kit.base.readFunds(kit.address.base);
        notes.delete('size:base');
      } catch (e) {
        note('size:base', `The bot's ${usdc} balance could not be read (${explain(e)}): its buy offers stay as they are, and it looks again later.`);
      }
    }
    /** What the board says of one of the bot's listings now: 'gone' when it is no longer open there, null when it did not say. */
    const heard = async (k: LocalOffer): Promise<{ left: bigint; taking: boolean; paused: boolean } | 'gone' | null> => {
      try {
        const a = await kit.board.heartbeat(k.id, k.makerToken, { retries: 1, maxRetryAfter: 10 });
        notes.delete(`size:left:${k.id}`);
        if (a.offer.status !== 'open') return 'gone';
        // A take that waits for its answer, or one the bot has not kept yet: a cancel now would cancel it.
        return { left: BigInt(a.offer.remaining), taking: a.trades.some((t) => t.status === 'requested' || !known.has(t.id)), paused: a.offer.follow?.state === 'paused' };
      } catch (e) {
        if (e instanceof BoardError && e.code === 'CLOSED') return 'gone';
        note(`size:left:${k.id}`, `The board did not say what is left of offer #${k.id} (${explain(e)}): it stays as it is, and the bot looks again later.`);
        return null;
      }
    };
    /** Whether a take that waits on entry `i` still holds its sizing back (MAX_WAITS looks in a row at most). */
    const patient = (i: number): boolean => (waited.get(i) ?? 0) < MAX_WAITS;
    // The board last, right before deciding: what is left of each listing that shares a balance with an entry to
    // decide, and whether a take waits on it.
    const listed: Array<SizedListing | null> = [];
    for (const [i, k] of mine.entries()) {
      if (!k) {
        listed.push(null);
        continue;
      }
      const w = cfg.offers[i]!;
      const read = w.side === 'sell' ? pha !== null : base !== null;
      const said = active.has(drawsOn(w)) && read && !halted() ? await heard(k) : null;
      if (said === 'gone') {
        // Closed on the board (filled, or cancelled where the bot's record missed it): recorded, and its entry is
        // listed afresh in this same sync.
        try {
          await kit.cancelOffer(k.id);
          say(`Offer #${k.id} is closed on the board: the bot lists its entry afresh.`);
          mine[i] = null;
          listed.push(null);
          continue;
        } catch (e) {
          note(`cancel:${k.id}`, `Offer #${k.id}, which the board has closed, could not be recorded as closed yet (${explain(e)}).`);
        }
      }
      const facts = said && said !== 'gone' ? said : null;
      const waits = facts !== null && (facts.taking || (w.side === 'buy' && lockOnItsWay)) && patient(i);
      listed.push({ id: k.id, total: BigInt(k.tazTotal), left: facts?.left ?? null, hold: waits ? 'take' : facts?.paused ? 'paused' : null });
    }
    if (halted()) return;
    const plan = planSizes({ network: cfg.network, offers: view, blocked, take: cfg.take, listed, look, pha, base, trades, kept: all, address: kit.address, holdBack: cfg.holdBack ?? {}, usdcSymbol: usdc });
    let undecided = !plan.complete;
    /** After a refused cancel, or a listing that failed for more than its own offer's sake: nothing more is cancelled in this look. */
    let noMoreCancels = false;
    /** A listing whose answer was lost: nothing more is sent in this look. */
    let lostNow = false;
    let onlyShort = true;
    const waits = new Set<number>();
    const did = { listed: 0, again: 0, cancelled: 0, same: 0, failed: 0 };
    const atTotal: string[] = [];
    const atItsTotal = (w: BotOffer, step: SizeStep): void => {
      if (!('more' in step) || step.more === undefined) return;
      const amount = `${units(step.more, tokenOf(w.symbol)!.decimals)} ${w.symbol}`;
      atTotal.push(step.atMost
        ? `${w.side} ${w.symbol} (one offer holds at most ${w.total} ${w.symbol}: another ${w.side === 'sell' ? 'offer' : 'bid'} entry for ${w.symbol} would list ${amount} more)`
        : `${w.side} ${w.symbol} (its total is ${w.total} ${w.symbol}, and the bot could list ${amount} more: raise its total and max)`);
    };
    for (const [i, step] of plan.steps.entries()) {
      const w = view[i]!;
      const t = tokenOf(w.symbol)!;
      const k = mine[i];
      const key = `post:${i}:${describeOffer(w)}`;
      if (halted()) return;
      if (step.do === 'keep') {
        did.same++;
        atItsTotal(w, step);
        if (look[i] && k) usedUp.set(k.id, taken[i]!);
        if (k) notes.delete(`size:wait:${k.id}`);
        if (step.why && k) note(key, `Offer #${k.id} stays as it is: ${step.why}.`);
        else notes.delete(key);
        continue;
      }
      if (step.do === 'none') {
        // Too little, or a balance that could not be read: tried again after SHORT_AGAIN_MS, not at every sync. (An entry
        // that cannot be listed at its price now: that reason, whatever else the plan saw.)
        note(key, `Not listing ${describeOffer(w, usdc)} now: ${blocked[i] ?? step.why}.`);
        continue;
      }
      if (step.do === 'wait') {
        waits.add(i);
        note(`size:wait:${step.id}`, `Offer #${step.id} is not sized now: a take on it waits for its answer (a cancel would cancel that take), or a lock of the bot's own is on its way. The bot looks again at the next sync.`);
        continue;
      }
      // After a lost answer nothing more is sent in this look. After a refused cancel, or a listing that failed for
      // more than its own offer's sake, nothing more is cancelled: what is listed stays listed, and an entry without
      // a listing is still tried.
      if (lostNow || (noMoreCancels && step.do !== 'list')) {
        undecided = true;
        onlyShort = false;
        continue;
      }
      if (step.do === 'unlist' || step.do === 'relist') {
        // The board once more, right before the cancel, with nothing sent in between: a take that came in since the
        // plan was made would be cancelled with the offer.
        const said = await heard(k!);
        if (!said) {
          undecided = true;
          continue;
        }
        if (said === 'gone' || (said.taking && patient(i)) || said.left !== step.left) {
          waits.add(i);
          continue;
        }
        if (halted()) return;
        try {
          await kit.cancelOffer(step.id);
          notes.delete(`size:wait:${step.id}`);
          say(step.do === 'unlist'
            ? `Offer #${step.id} cancelled: ${step.why}.`
            : `Offer #${step.id} cancelled to list it again at ${step.offer === w ? 'its total' : w.side === 'sell' ? 'what the bot holds' : `what its ${usdc} covers`} (it had ${units(step.left, t.decimals)} ${t.symbol} left).`);
        } catch (e) {
          noMoreCancels = true;
          undecided = true;
          note(`cancel:${step.id}`, `Offer #${step.id} could not be cancelled yet to size it (${explain(e)}); the bot looks again later.`);
          continue;
        }
        if (step.do === 'unlist') {
          did.cancelled++;
          continue;
        }
        // The bot stops, or its session ended, between the two: the next sync or session lists it.
        if (halted()) return;
      } else if (now() < heldUntil(i)) {
        // Its last listing got no clear answer from the board and may exist, or one the bot sent before this session
        // did: not sent again until run() has settled it.
        onlyShort = false;
        continue;
      }
      try {
        const rec = await kit.postOffer({ ...bareOffer(step.offer), acceptOnTheirOwn: cfg.acceptOnTheirOwn });
        notes.delete(key);
        if (step.do === 'relist') did.again++;
        else did.listed++;
        atItsTotal(w, step);
        if (w.track) trackedBy.set(rec.id, i);
        say(`Listed offer #${rec.id}: ${describeOffer(step.offer, usdc)}${underTotal(w, step.offer, usdc)}${w.track ? `, at ${step.offer.price} ${usdc} now` : ''}.`);
      } catch (e) {
        // It is listed at a later sync, as any entry without a listing. A lost answer: the offer may exist, so this
        // look sends nothing more and the entry is held (in this run's memory; a new session tries at its start, as
        // the bot always has). A listing that failed after its cancel, or for more than its own offer's sake (the
        // board is away, or limits the bot): this look cancels nothing more. One the board, or the kit, refuses for
        // that offer alone leaves the rest of the look as it is.
        did.failed++;
        onlyShort = false;
        if (e instanceof CreateError && e.mayExist) {
          settling.set(i, now() + SETTLE_MS);
          lostNow = true;
        }
        if (step.do === 'relist' || boardWide(e)) noMoreCancels = true;
        note(key, `Could not list ${describeOffer(step.offer, usdc)}: ${explain(e)}`);
      }
    }
    for (const i of cfg.offers.keys()) {
      if (waits.has(i)) waited.set(i, (waited.get(i) ?? 0) + 1);
      else if (look[i]) waited.delete(i);
    }
    // An entry that cannot be listed at its price now is not short of anything: it never holds the next look back.
    const none = plan.steps.map((step, i) => (step.do === 'none' && blocked[i] === null ? String(i) : '')).join(',');
    shortOf = onlyShort && plan.steps.some((step, i) => step.do === 'none' && blocked[i] === null) ? none : '';
    shortUntil = shortOf ? now() + SHORT_AGAIN_MS : 0;
    if (full) {
      lookedAt = now();
      loose = undecided;
      again = waits;
      const open = undecided || waits.size > 0;
      // Something undecided: the next look comes after sizeAgainMs, not after the whole sizeEveryS.
      sizedAt = open ? lookedAt - (sizeEveryMs - sizeAgainMs) : lookedAt;
      const parts = [
        did.again ? `${did.again} listed again` : '', did.listed ? `${did.listed} listed` : '', did.cancelled ? `${did.cancelled} cancelled` : '',
        did.same ? `${did.same} left as listed` : '', waits.size ? `${waits.size} waiting for a take's answer` : '',
        did.failed ? `${did.failed} not listed (the listing failed; the bot tries again at its next syncs)` : ''
      ].filter(Boolean);
      const limited = atTotal.length ? ` Not listed because of the config: ${atTotal.join('; ')}.` : '';
      const line = `Sized the offers from the balances: ${parts.join(', ') || 'nothing to list now'}.${limited} The next look is in ${(open ? sizeAgainMs : sizeEveryMs) / 1000} s${open ? ' (not every offer could be decided now)' : ''}.`;
      await session?.sized?.save(sizedAt, line);
      say(line);
      return;
    }
    const had = again.size > 0;
    again = undecided ? new Set([...again, ...waits]) : waits;
    if (undecided) {
      // A balance or the board could not be read for an offer that was looked at on its own: it is not looked at
      // again at every sync for that; every offer is looked at after sizeAgainMs instead.
      for (const [i, k] of mine.entries()) if (k && look[i]) usedUp.set(k.id, taken[i]!);
      const soon = now() - (sizeEveryMs - sizeAgainMs);
      if (sizedAt !== null && sizedAt > soon) {
        sizedAt = soon;
        const line = `An offer could not be sized now (a balance or the board was not read). Every offer is looked at again in ${sizeAgainMs / 1000} s.`;
        await session?.sized?.save(sizedAt, line);
        say(line);
      }
      return;
    }
    // Every offer a take had waited on is decided now: the next look is a whole sizeEveryS after the last one.
    if (had && again.size === 0 && !loose && lookedAt !== null && sizedAt !== lookedAt) {
      sizedAt = lookedAt;
      const line = `Every offer is sized now. The next look is in ${Math.max(0, Math.round((lookedAt + sizeEveryMs - now()) / 1000))} s.`;
      await session?.sized?.save(sizedAt, line);
      say(line);
    }
  };

  /** Cancel every open offer of the bot; true once none is left open. */
  const cancelAll = async (): Promise<boolean> => {
    let all = true;
    for (const k of (await kit.store.listOffers()).filter((o) => o.closedAt == null)) {
      try {
        await kit.cancelOffer(k.id);
        say(`Offer #${k.id} cancelled.`);
      } catch (e) {
        all = false;
        note(`cancel:${k.id}`, `Offer #${k.id} could not be cancelled yet (${explain(e)}); trying again.`);
      }
    }
    return all;
  };

  /** Once a stop has cancelled every offer: the host's status of the entries that track a price says so (none listed, none priced). A save that fails changes nothing. */
  const stoppedStatus = async (): Promise<void> => {
    if (!session?.tracked) return;
    const entries: TrackedStatus['entries'] = cfg.offers.filter((w) => w.track).map((w) => ({ offer: describeOffer(w, usdc), price: null, listed: null, why: 'the bot stops: its offers are cancelled' }));
    try {
      await session.tracked.save({ at: now(), entries });
    } catch {
      // The status only.
    }
  };

  /**
   * Before run() starts, with an entry that tracks a price (run() then starts
   * before the first sync): each open offer that no entry of the config is, by
   * its terms (offerFits, as the syncs match them), is cancelled, as a sync
   * would cancel it; one that some entry is (a second offer of one entry, say)
   * is left to the sync. A cancel that fails is the sync's to try again, and
   * the accept guard holds the takes on such an offer meanwhile.
   */
  const cancelUnlisted = async (): Promise<void> => {
    for (const k of (await kit.store.listOffers()).filter((o) => o.closedAt == null)) {
      if (halted()) return;
      if (cfg.offers.some((w) => fitsEntry(k, w))) continue;
      try {
        await kit.cancelOffer(k.id);
        say(`Offer #${k.id} cancelled: the config no longer lists it.`);
      } catch (e) {
        note(`cancel:${k.id}`, `Offer #${k.id}, which the config no longer lists, could not be cancelled yet (${explain(e)}).`);
      }
    }
  };

  const runTake = async (t: TakeOrder, i: number): Promise<void> => {
    const tok = tokenOf(t.symbol)!;
    const key = `take:${i}`;
    try {
      const legs = t.maxLegs !== undefined ? { maxLegs: t.maxLegs } : {};
      const trades = t.side === 'buy'
        ? await kit.buyUpTo({ symbol: t.symbol, amount: t.amount, maxPrice: t.limit, ...legs })
        : await kit.sellDownTo({ symbol: t.symbol, amount: t.amount, minPrice: t.limit, ...legs });
      if (trades.length === 0) {
        note(key, `No ${t.side === 'buy' ? 'asks' : 'bids'} for ${t.symbol} at ${t.side === 'buy' ? 'or under' : 'or over'} ${t.limit} ${usdc} right now; looking again every ${t.everyS} s.`);
        return;
      }
      notes.delete(key);
      const sum = trades.reduce((a, b) => a + BigInt(b.taz), 0n);
      say(`${t.side === 'buy' ? 'Bought' : 'Sold'} ${units(sum, tok.decimals)} ${t.symbol} in ${trades.length} trade(s): ${trades.map((r) => `#${r.id} at ${units(r.price, USDC_DECIMALS)} ${usdc}`).join(', ')}. run() carries them on.`);
    } catch (e) {
      note(key, `The order to ${t.side} ${t.amount} ${t.symbol} took nothing: ${explain(e)}`);
    }
  };

  /** Sleep up to `ms`, until a signal or run()'s end wakes the loop. */
  const nap = async (ms: number): Promise<void> => {
    if (runCtl.signal.aborted) return;
    const ctl = new AbortController();
    const off = () => ctl.abort();
    runCtl.signal.addEventListener('abort', off, { once: true });
    wake = off;
    try {
      await sleep(ms, ctl.signal);
    } finally {
      runCtl.signal.removeEventListener('abort', off);
      if (wake === off) wake = null;
    }
  };

  let failure: unknown = null;
  let running: Promise<void> | null = null;
  try {
    // As section 6.7 orders it: the offers first, then run(). With sizeFromBalances, or with an entry that tracks a
    // price, the first sync comes right after run() has started instead: a look reads both chains and asks the board
    // about every offer, a price step reads the price sources, and the trades that are running, with their takes to
    // answer and their locks to send, do not wait behind that. With an entry that tracks a price, the offers no entry
    // lists are cancelled before run() starts (that needs no price), and the accept guard holds the takes on an offer
    // that tracks a price until it has a price now that fits them.
    const sync = sizing ? syncSized : syncOffers;
    if (sizing) {
      const at = session?.sized ? await session.sized.load() : null;
      sizedAt = typeof at === 'number' && Number.isFinite(at) ? at : null;
      if (!session && !stopping) say(`${sizingWords(cfg, usdc)}.`);
    } else if (!tracking) {
      await sync();
    }
    if (tracking && !stopping) await cancelUnlisted();
    running = kit.run(botPolicy(cfg, () => stopping, tracking ? guard : undefined), runCtl.signal).catch((e) => { failure = e; }).finally(() => {
      runCtl.abort();
      wakeUp();
    });
    let nextSync = sizing || tracking ? now() : now() + SYNC_EVERY_MS;
    let nextNote = 0;
    let cancelled = false;
    // When each order is next due: kept by a host across its sessions, so a session's start does not take early.
    const keptDue = session?.takeDue ? await session.takeDue.load() : [];
    const due = cfg.take.map((_, i) => (Number.isFinite(keptDue[i]) ? keptDue[i]! : now()));
    while (!runCtl.signal.aborted) {
      /** The orders that are due and held back in this pass: they stay due, and the loop looks at them again a tick later. */
      const heldBack = new Set<number>();
      if (stopping) {
        if (!cancelled) {
          cancelled = await cancelAll();
          if (cancelled && tracking) await stoppedStatus();
        }
        const open = (await kit.store.listTrades()).filter((t) => !t.endedAt);
        if (cancelled && open.length === 0) {
          finished = true;
          say('Every trade of this bot is finished, and its offers are cancelled. Stopped.');
          runCtl.abort();
          break;
        }
        if (now() >= nextNote && open.length) {
          nextNote = now() + NOTE_EVERY_MS;
          const named = open.slice(0, 8).map((t) => `#${t.id} (${t.status ?? 'new'})`).join(', ');
          say(`Waiting for ${open.length} running trade(s) to finish: ${named}${open.length > 8 ? ', and more' : ''}. Ctrl-C again exits now; the next start resumes them.`);
        }
      } else {
        // The price step: before each sync, and sooner when a take waits for a fresh price of an exchange.
        if (tracking && (now() >= nextSync || (forceWanted.size > 0 && now() >= steppedAt + FORCE_GAP_MS))) await priceStep();
        if (now() >= nextSync) {
          await sync();
          nextSync = now() + SYNC_EVERY_MS;
        }
        for (let i = 0; i < cfg.take.length && !stopping && !runCtl.signal.aborted; i++) {
          if (now() < due[i]!) continue;
          // A take of this bot that was sent a moment ago and got no answer here may exist, and the bot's records do
          // not count it yet: an order sent now could promise the same funds twice. It goes out once run() has
          // settled that take.
          if (now() < await unsettledUntil('take')) {
            heldBack.add(i);
            note(`take:${i}`, `The order to ${cfg.take[i]!.side} ${cfg.take[i]!.amount} ${cfg.take[i]!.symbol} waits: a take this bot sent a moment ago got no answer here and may exist on the board; the order goes out once that is settled, within two minutes.`);
            continue;
          }
          // A host's session can be cut at any moment (a deploy, an eviction): the order's next time is kept before
          // the order goes out, so that a cut never sends one order twice.
          if (session?.takeDue) {
            due[i] = now() + cfg.take[i]!.everyS * 1000;
            await session.takeDue.save(due);
          }
          await runTake(cfg.take[i]!, i);
          due[i] = now() + cfg.take[i]!.everyS * 1000;
          await session?.takeDue?.save(due);
        }
      }
      if (runCtl.signal.aborted) break;
      // An order held back is still due, so its time is in the past: it must not make this a wait of 0 on every turn.
      // run() settles the take it waits for, and has to be let run.
      const next = Math.min(nextSync, ...due.filter((_, i) => !heldBack.has(i)), forceWanted.size > 0 ? steppedAt + FORCE_GAP_MS : Number.POSITIVE_INFINITY);
      const soonest = stopping ? TICK_MS : next - now();
      await nap(Math.max(NAP_MIN_MS, Math.min(TICK_MS, soonest)));
    }
  } catch (e) {
    // A failure of the loop itself (the store lost its lock, for one): reported like run()'s, once run() has ended.
    failure ??= e;
  } finally {
    signals.off('SIGINT', onSignal);
    signals.off('SIGTERM', onSignal);
    session?.until.removeEventListener('abort', onUntil);
    // run() returns once its signal aborts; the kit is closed only after that.
    if (!runCtl.signal.aborted) runCtl.abort();
    if (running) await running;
  }
  if (failure) {
    say(`The bot stopped: ${explain(failure)}`);
    return 1;
  }
  if (forced) return 130;
  return paused && !finished ? SESSION_PAUSED : 0;
}

/** Run a role's bot as the process's main script, and exit with its code. */
/** What guardProcess needs of a process: the real one, or a test's. */
export interface GuardableProcess {
  readonly pid: number;
  readonly stdin: { readonly isTTY?: boolean };
  readonly stdout: { on(event: 'error', fn: (e: Error) => void): unknown };
  readonly stderr: { on(event: 'error', fn: (e: Error) => void): unknown };
  on(event: 'SIGHUP', fn: () => void): unknown;
  kill(pid: number, signal: 'SIGTERM'): unknown;
}

/**
 * Before a bot starts (mainOf): a lost output or a hangup never cuts its
 * clean stop short.
 * - Its lines are best effort. A log pipe that closed (EPIPE: `| tee`, which
 *   the same Ctrl-C ends) or a terminal that is gone (EIO) no longer throws
 *   out of a stop that is cancelling offers and finishing trades.
 * - A hangup (the terminal closed, an SSH connection dropped) no longer kills
 *   it mid-trade; Node undoes the ignored SIGHUP that nohup leaves. With no
 *   terminal on its input (a service, `</dev/null`), nobody reads that
 *   terminal and the bot carries on. With one, the person's terminal is
 *   gone, and the bot stops cleanly, as on Ctrl-C (SIGTERM, which the runner
 *   handles).
 */
export function guardProcess(p: GuardableProcess = process): void {
  const lost = (e: Error): void => {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'EPIPE' && code !== 'EIO') throw e;
  };
  p.stdout.on('error', lost);
  p.stderr.on('error', lost);
  const attended = p.stdin.isTTY === true;
  // The kernel and the shell each send their own SIGHUP when a terminal closes: one hangup, one clean stop (a second
  // SIGTERM half a second later would be a second Ctrl-C, which exits at once).
  let hungUp = false;
  p.on('SIGHUP', () => {
    if (!attended || hungUp) return;
    hungUp = true;
    p.kill(p.pid, 'SIGTERM');
  });
}

export async function mainOf(role: Role): Promise<void> {
  guardProcess();
  // The one place that hands the price reader a real fetch: the process's own (NODE_USE_ENV_PROXY=1 applies to it too).
  const code = await runBot({ role, priceFetch: (input, init) => globalThis.fetch(input, init) });
  process.exitCode = code;
  // Exit even when a transport keeps a socket open after the kit closed.
  setTimeout(() => process.exit(code), 2_000).unref();
}

if (isMain(import.meta.url)) await mainOf('seller');
