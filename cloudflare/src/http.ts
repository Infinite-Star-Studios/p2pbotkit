/**
 * The Worker's control API (worker.ts), in front of the fleet (fleet.ts):
 *
 *   GET  /status                   every bot: its state, offers, prices, trades and latest lines
 *   GET  /bots/<name>/logs?n=200   a bot's latest lines
 *   POST /bots/<name>/dry-run      what it would list and take; sends nothing (a stopped bot)
 *   POST /bots/<name>/start        the preflight, then it runs (mainnet: the body {"mainnet": true})
 *   POST /bots/<name>/prices       new prices for its entries, at once: the body {"offers": {"C": "1.05"}, "bids": {"C": "0.97"}}
 *   POST /bots/<name>/stop         its offers cancelled, its trades finished, then it stops
 *   POST /bots/<name>/halt         it stops at once; its trades wait for the next start
 *
 * Every call needs `Authorization: Bearer <CONTROL_TOKEN>`, a Worker secret of
 * 32 or more characters; while CONTROL_TOKEN is not set, every call is
 * refused (503). `?text` answers in plain lines rather than JSON. What a bot
 * trades is bots.json, deployed with the Worker: a call can change its prices
 * alone, each only inside the range bots.json gives that entry (`priceRange`,
 * prices.ts), and none of an entry without one.
 */
import type { Reply } from './fleet.js';
import type { PriceRow } from './prices.js';

/** The fleet's control calls, as the Durable Object's stub serves them. */
export interface FleetApi {
  status(): Reply | Promise<Reply>;
  logs(name: string, n?: number): Reply | Promise<Reply>;
  dryRun(name: string): Promise<Reply>;
  start(name: string, mainnet: boolean): Promise<Reply>;
  prices(name: string, body: unknown): Reply | Promise<Reply>;
  stop(name: string): Promise<Reply>;
  halt(name: string): Promise<Reply>;
}

/** The shortest control token accepted. */
export const TOKEN_MIN = 32;

const plain = (status: number, text: string, headers: Record<string, string> = {}) =>
  new Response(text.endsWith('\n') ? text : `${text}\n`, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers } });

/** Whether two secrets are equal, compared in constant time (their SHA-256 digests, byte for byte). */
export async function sameSecret(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  const u = new Uint8Array(x), v = new Uint8Array(y);
  let d = 0;
  for (let i = 0; i < u.length; i++) d |= u[i]! ^ v[i]!;
  return d === 0;
}

/** The refusal of a call without the control token, or null when it carries it. */
export async function refusal(request: Request, token: unknown): Promise<Response | null> {
  const want = typeof token === 'string' ? token.trim() : '';
  if (want.length < TOKEN_MIN) {
    return plain(503, `The control API is off until the CONTROL_TOKEN secret is set, ${TOKEN_MIN} or more random characters: openssl rand -hex 32 | npx wrangler secret put CONTROL_TOKEN`);
  }
  const got = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
  if (!got || !(await sameSecret(got, want))) return plain(401, 'Unauthorized.', { 'www-authenticate': 'Bearer' });
  return null;
}

/** A request's JSON body; undefined when it has none, or it is not JSON. */
async function jsonOf(request: Request): Promise<unknown> {
  try {
    return (await request.json()) as unknown;
  } catch {
    return undefined;
  }
}

/** The body of a start: {"mainnet": true} is the yes a mainnet bot needs; anything else is no. */
async function mainnetYes(request: Request): Promise<boolean> {
  const b = await jsonOf(request);
  return !!b && typeof b === 'object' && (b as { mainnet?: unknown }).mainnet === true;
}

/** A bot's fixed prices in lines: which counts now, where it comes from, and what a call may set it to. */
const priceLines = (p: { usdc: string; entries: PriceRow[] }): string[] => p.entries.map((r) => {
  const from = r.from === 'call' ? `given by a call at ${r.at} (bots.json: ${r.botsJson})` : 'from bots.json';
  const range = r.range ? `a call may set it from ${r.range.min} to ${r.range.max}` : 'only a deploy changes it (no priceRange)';
  return `  ${r.entry} at ${r.price} ${p.usdc}: ${from}; ${range}`;
});

/** A bot's prices as status gives them (fleet.ts, Pricing), read loosely: the reply is plain JSON. */
interface PricingText {
  usdc?: string;
  sources?: Array<{ name: string; key: string; lastWithKey?: boolean; usd: string | null; at: string | null; failing: { kind: string; since: string } | null; nextAt: string | null }>;
  tracked?: { at: string; entries: Array<{ offer: string; price: string | null; listed: { id: number; price: string } | null; why: string | null }> } | null;
}

/**
 * A source's key in words, as the dry run says it, by whether a key is set now and whether its last read sent one:
 * set and sent, set and not sent yet, none now though its last read sent one (a key deleted since), or none and not
 * sent. A source that takes no key: nothing.
 */
const keyWords = (s: { key: string; lastWithKey?: boolean }): string => {
  const sent = s.lastWithKey === true;
  if (s.key === 'set') return sent ? ' (with its key)' : ' (key set, not yet read with it)';
  if (s.key === 'none') return sent ? ' (no key; its last read sent one)' : ' (no key)';
  return '';
};

/** A bot's prices in lines: each source its entries track (its key named, never shown, and whether its last read sent it), then each such entry as its last price step left it. */
function pricingLines(p: PricingText): string[] {
  const out: string[] = [];
  const usdc = p.usdc ?? 'USDC';
  for (const s of p.sources ?? []) {
    const key = keyWords(s);
    const last = s.usd !== null ? `${s.usd} USD as of ${s.at}` : null;
    const now = s.failing ? `none now, ${s.failing.kind} since ${s.failing.since}${last ? `; its last was ${last}` : ''}` : last ?? 'not read yet';
    out.push(`  SOUL price from ${s.name}${key}: ${now}${s.nextAt ? `; next read ${s.nextAt}` : ''}`);
  }
  if (!p.tracked) {
    out.push('  its entries that track a price: no price step kept: its next session prices them');
    return out;
  }
  for (const e of p.tracked.entries) {
    const price = e.price !== null ? `${e.price} ${usdc} now` : `no price now (${e.why ?? 'no reason kept'})`;
    const listed = e.listed ? `listed as offer #${e.listed.id} at ${e.listed.price} ${usdc}` : 'not listed';
    out.push(`  ${e.offer}: ${price}; ${listed} (as of ${p.tracked.at})`);
  }
  return out;
}

/** A reply as plain lines: its lines, then its note and error; for status, each bot in a few lines. */
function asText(r: Reply): string {
  const b = r.body as Record<string, unknown>;
  const out: string[] = [];
  if (Array.isArray(b.bots)) {
    for (const x of b.bots as Array<Record<string, unknown>>) {
      out.push(`${x.name} (${x.network ?? 'no config'}): ${x.mode}${x.since ? ` since ${x.since}` : ''}${x.sessionRunning ? '; a session runs it now' : ''}`);
      if (x.configError) out.push(`  config: ${x.configError}`);
      if (x.secrets !== 'set') out.push(`  secrets: ${x.secrets}`);
      if (x.note) out.push(`  ${x.note}`);
      if (x.lastError) out.push(`  last failure: ${x.lastError} (tries again at ${x.retryAt})`);
      const a = x.address as { pha?: string; base?: string } | undefined;
      if (a) out.push(`  addresses: ${a.pha}, ${a.base}`);
      // Each open offer with the amount it was listed at, where the fleet gives it; else its number alone.
      const listed = Array.isArray(x.listedOffers) ? (x.listedOffers as string[]) : Array.isArray(x.openOffers) ? (x.openOffers as number[]).map((id) => `#${id}`) : null;
      if (listed) out.push(`  open offers: ${listed.join(', ') || 'none'}`);
      const z = x.sizing as { everyS?: number; lastLookAt?: string | null; nextLookAt?: string | null; lastLook?: string | null } | undefined;
      if (z) {
        const next = z.nextLookAt ? `next ${z.nextLookAt}` : 'the next when it runs again (a start looks at once)';
        out.push(`  offers sized from the balances every ${z.everyS} s: ${z.lastLookAt ? `last look ${z.lastLookAt}, ${next}` : 'no look kept: its next session looks'}`);
        if (z.lastLook) out.push(`  last look: ${z.lastLook}`);
      }
      if (x.prices && typeof x.prices === 'object') out.push(...priceLines(x.prices as Parameters<typeof priceLines>[0]));
      // Entries that track SOUL's price: each source as the fleet's feed keeps it, then each entry.
      if (x.pricing && typeof x.pricing === 'object') out.push(...pricingLines(x.pricing as PricingText));
      if (Array.isArray(x.runningTrades)) out.push(`  running trades: ${(x.runningTrades as Array<{ id: number; status: string }>).map((t) => `#${t.id} (${t.status})`).join(', ') || 'none'}`);
      for (const l of (x.lastLines as string[] | undefined) ?? []) out.push(`  ${l}`);
    }
  }
  if (b.prices && typeof b.prices === 'object') out.push(`${String(b.name)}: ${String(b.mode)}`, ...priceLines(b.prices as Parameters<typeof priceLines>[0]));
  if (Array.isArray(b.lines)) out.push(...(b.lines as string[]));
  if (typeof b.note === 'string') out.push(b.note);
  if (Array.isArray(b.runningTrades)) out.push(`Running trades: ${(b.runningTrades as Array<{ id: number; status: string }>).map((t) => `#${t.id} (${t.status})`).join(', ')}`);
  if (typeof b.error === 'string') out.push(`Error: ${b.error}`);
  return out.join('\n');
}

const respond = (r: Reply, text: boolean): Response => text
  ? plain(r.status, asText(r))
  : new Response(`${JSON.stringify(r.body, null, 2)}\n`, { status: r.status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

const ROUTE = /^\/bots\/([a-z][a-z0-9-]{0,30})\/(logs|dry-run|start|prices|stop|halt)\/?$/;

/** Serve one control call. */
export async function handle(request: Request, token: unknown, fleet: FleetApi): Promise<Response> {
  const denied = await refusal(request, token);
  if (denied) return denied;
  const url = new URL(request.url);
  const text = url.searchParams.has('text');
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (path === '/status' || path === '/') {
    if (request.method !== 'GET') return plain(405, 'GET /status.', { allow: 'GET' });
    return respond(await fleet.status(), text);
  }
  const m = ROUTE.exec(url.pathname);
  if (!m) return plain(404, 'Not found. The calls: GET /status, GET /bots/<name>/logs, POST /bots/<name>/dry-run, /start, /prices, /stop, /halt.');
  const [, name, action] = m as unknown as [string, string, string];
  if (action === 'logs') {
    if (request.method !== 'GET') return plain(405, `GET /bots/${name}/logs.`, { allow: 'GET' });
    return respond(await fleet.logs(name, Number(url.searchParams.get('n') ?? 200)), text);
  }
  if (request.method !== 'POST') return plain(405, `POST /bots/${name}/${action}.`, { allow: 'POST' });
  switch (action) {
    case 'dry-run': return respond(await fleet.dryRun(name), text);
    case 'start': return respond(await fleet.start(name, await mainnetYes(request)), text);
    case 'prices': return respond(await fleet.prices(name, await jsonOf(request)), text);
    case 'stop': return respond(await fleet.stop(name), text);
    default: return respond(await fleet.halt(name), text);
  }
}
