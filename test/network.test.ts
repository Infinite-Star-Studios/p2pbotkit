/**
 * A request that got no answer says why. Node's fetch throws
 * `TypeError: fetch failed` and keeps the reason in `cause` (getaddrinfo
 * ENOTFOUND, connect ECONNREFUSED, an expired certificate, ...); the kit used
 * to drop it, so a machine that cannot reach the board only saw
 * `GET /v1/prices/reference failed (NETWORK)`.
 *
 *   - fetchCause: the code and the message of the cause, redacted and cut to
 *     about 120 characters, with a clock hint for a certificate that is not
 *     valid at this machine's time; nothing more than "fetch failed" adds
 *     nothing;
 *   - the board: NETWORK as before, retried exactly as before, with the
 *     cause in its message, its causeText and its retry log lines, and what
 *     kind of no answer it was (noAnswer); one plain sentence for people
 *     (unreachableText) that says this machine cannot reach the board only
 *     when there was no connection;
 *   - the Phantasma and Base transports and the devnet faucet the same way;
 *   - a server's own JSON-RPC error is never taken for Node's cause, and a
 *     thrown value whose properties throw when read adds nothing.
 *
 * The fake fetches throw what Node's fetch throws (the shapes were read from
 * Node 22 and later: the cause is an Error with a string code, or an
 * AggregateError with an empty message when every address refused).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile } from 'node:fs/promises';
import { TimeoutError } from 'viem';
import { BoardClient, CreateError, noAnswerWords, unreachableText } from '../src/board.js';
import { devnetFaucet } from '../src/faucet.js';
import { phaRpc } from '../src/pha.js';
import { baseClient, BaseReader, baseErrorText, notSendable, type BaseClient, type PreparedTx } from '../src/base.js';
import { BoardError } from '../src/errors.js';
import { errorText, fetchCause, redact, timedOutText, CAUSE_MAX } from '../src/redact.js';
import { newControlToken, tokenHashOf } from '../src/codec.js';
import { main as faucetMain, faucetRefusalText } from '../examples/faucet.js';

const API = 'https://apiops.saturnx.cc';
const S_P = 'P2K' + 'S'.repeat(44);
const S_B = '0x' + '5a'.repeat(20);
const CLOCK = "this machine's clock may be wrong, check it with date -u";
const PROXY = 'check its internet connection, and if it reaches the internet only through a proxy, see "Behind a proxy" in README.md.';

/** Node's error for a host name that does not resolve, as fetch wraps it. */
const notFound = (host = 'x') => new TypeError('fetch failed', { cause: Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' }) });
/** A TLS failure, as fetch wraps it. */
const tlsFailed = (code: string, message: string) => new TypeError('fetch failed', { cause: Object.assign(new Error(message), { code }) });

/** A fetch that throws what `make` builds, and keeps every request it got. */
function failing(make: (url: string, init: RequestInit | undefined) => unknown) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const f = (async (u: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(u), init });
    throw make(String(u), init);
  }) as typeof fetch;
  return { f, calls };
}

/**
 * A fetch that never answers: it rejects as Node's does when its signal aborts
 * (the signal's reason). A real one has an open connection, which keeps Node
 * running until then. The timer stands for it: AbortSignal.timeout keeps
 * nothing running, and Node 22 would end the test before the wait is over.
 */
function silent() {
  const calls: string[] = [];
  const f = ((u: string | URL | Request, init?: RequestInit) => new Promise<Response>((_ok, fail) => {
    calls.push(String(u));
    const s = init?.signal;
    const connection = setInterval(() => {}, 1_000);
    const stop = () => { clearInterval(connection); fail(s?.reason ?? new DOMException('This operation was aborted', 'AbortError')); };
    if (s?.aborted) stop();
    else s?.addEventListener('abort', stop, { once: true });
  })) as typeof fetch;
  return { f, calls };
}

/** A board client over `f` whose waits are recorded, not slept (jitter 1: the waits are exact). */
function boardOver(f: typeof fetch, o: { timeoutMs?: number; apiKey?: string } = {}) {
  const sleeps: number[] = [];
  const logs: string[] = [];
  const board = new BoardClient({ network: 'devnet', api: API, fetch: f, sleep: async (ms) => { sleeps.push(ms); }, random: () => 0.5, log: (l) => logs.push(l), ...o });
  return { board, sleeps, logs };
}

async function noAnswer(p: Promise<unknown>): Promise<BoardError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof BoardError, `a BoardError, got ${(e as Error)?.name}: ${(e as Error)?.message}`);
    assert.equal(e.code, 'NETWORK', e.message);
    assert.equal(e.status, 0);
    assert.equal(e.retryable, true);
    return e;
  }
  assert.fail('expected a BoardError NETWORK');
}

/** The waits between the 6 sends of a request that never got an answer, as before this change. */
const BACKOFF = [1000, 2000, 4000, 8000, 16000];

/** A port on this machine where nothing listens. */
async function closedPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

const listen = (s: Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));
const shut = (s: Server) => new Promise<void>((r) => s.close(() => r()));

/** A server that answers every request with a 308 to a second one, which counts what reaches it. */
async function redirecting(): Promise<{ from: string; hits: () => number; close: () => Promise<void> }> {
  let hits = 0;
  const target = createServer((req, res) => { hits++; req.resume(); res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":{}}'); });
  const tPort = await listen(target);
  const origin = createServer((req, res) => { req.resume(); res.writeHead(308, { location: `http://127.0.0.1:${tPort}/v1/p2p/config` }).end(); });
  const oPort = await listen(origin);
  return { from: `http://127.0.0.1:${oPort}`, hits: () => hits, close: async () => { await shut(origin); await shut(target); } };
}

/** An offer to create (its token hash is new each time). */
const newOffer = () => ({ side: 'sell' as const, symbol: 'TAZ', makerPha: S_P, makerBase: S_B, tazTotal: '30000000000', tazMin: '1000000000', tazMax: '5000000000', price: '1080000', makerTokenHash: tokenHashOf(newControlToken()) });

/** A Base transaction about to be sent (what notSendable reads). */
const PREPARED = { from: S_B, nonce: 0, maxFeePerGas: 1n } as unknown as PreparedTx;

// ── fetchCause ───────────────────────────────────────────────────────────────

test('fetchCause: the code and the message under "fetch failed"; nothing more than "fetch failed" adds nothing', () => {
  assert.equal(fetchCause(notFound()), 'ENOTFOUND: getaddrinfo ENOTFOUND x');
  // Every address of the host refused: an AggregateError without a message of its own.
  const refused = (a: string) => Object.assign(new Error(`connect ECONNREFUSED ${a}`), { code: 'ECONNREFUSED' });
  const all = new TypeError('fetch failed', { cause: Object.assign(new AggregateError([refused('::1:443'), refused('127.0.0.1:443')], ''), { code: 'ECONNREFUSED' }) });
  assert.equal(fetchCause(all), 'ECONNREFUSED: connect ECONNREFUSED ::1:443; connect ECONNREFUSED 127.0.0.1:443');
  const slow = new TypeError('fetch failed', { cause: Object.assign(new Error('Connect Timeout Error (attempted address: apiops.saturnx.cc:443, timeout: 10000ms)'), { name: 'ConnectTimeoutError', code: 'UND_ERR_CONNECT_TIMEOUT' }) });
  assert.equal(fetchCause(slow), 'UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error (attempted address: apiops.saturnx.cc:443, timeout: 10000ms)');
  // No code under fetch's words: the reason itself (a redirect the kit refuses).
  assert.equal(fetchCause(new TypeError('fetch failed', { cause: new Error('unexpected redirect') })), 'unexpected redirect');
  // An answer cut off: "terminated", the socket's error under it.
  assert.equal(fetchCause(new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) })), 'UND_ERR_SOCKET: other side closed');
  // No cause: nothing to add.
  assert.equal(fetchCause(new TypeError('fetch failed')), '');
  assert.equal(fetchCause(new Error('fetch failed')), '');
  assert.equal(fetchCause(null), '');
  // A fetch of the caller's own that throws a plain error: its own words. A DOMException's number code is not Node's.
  assert.equal(fetchCause(new Error('boom')), 'boom');
  assert.equal(fetchCause(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), 'The operation was aborted due to timeout');
});

test('fetchCause: a certificate that is not valid at this machine\'s time says the clock may be wrong (date -u)', () => {
  assert.equal(fetchCause(tlsFailed('CERT_NOT_YET_VALID', 'certificate is not yet valid')), `CERT_NOT_YET_VALID: certificate is not yet valid; ${CLOCK}`);
  assert.equal(fetchCause(tlsFailed('CERT_HAS_EXPIRED', 'certificate has expired')), `CERT_HAS_EXPIRED: certificate has expired; ${CLOCK}`);
  // Other certificate failures are not about the clock.
  assert.equal(fetchCause(tlsFailed('DEPTH_ZERO_SELF_SIGNED_CERT', 'self-signed certificate')), 'DEPTH_ZERO_SELF_SIGNED_CERT: self-signed certificate');
});

test('fetchCause: redacted and cut to about 120 characters, so no URL query, header, API key or token gets through', () => {
  const key = 'sat_' + 'Q'.repeat(24);
  const token = newControlToken();
  const echo = new TypeError('fetch failed', { cause: Object.assign(new Error(`X-API-Key: ${key} Bearer ${token} at https://h.example/v1?network=devnet&q=1`), { code: 'ECONNRESET' }) });
  const text = fetchCause(echo);
  assert.equal(text, 'ECONNRESET: X-API-Key: <redacted> Bearer <redacted> at https://h.example/v1?…');
  const long = fetchCause(new TypeError('fetch failed', { cause: Object.assign(new Error('x'.repeat(500)), { code: 'EPROTO' }) }));
  assert.equal(long, `EPROTO: ${'x'.repeat(CAUSE_MAX - 1)}…`);
  assert.equal(timedOutText(15_000), 'timed out after 15 s');
  assert.equal(timedOutText(40_000), 'timed out after 40 s');
  assert.equal(timedOutText(1_500), 'timed out after 1.5 s');
  assert.equal(timedOutText(20), 'timed out after 20 ms');
});

// ── The board ────────────────────────────────────────────────────────────────

test('the board: no answer is NETWORK with the cause in its message, its causeText and its retry lines; the retries are as before', async () => {
  const { f, calls } = failing(() => notFound());
  const { board, sleeps, logs } = boardOver(f);
  const e = await noAnswer(board.reference());
  assert.equal(e.message, 'NETWORK: Could not reach the board (ENOTFOUND: getaddrinfo ENOTFOUND x)');
  assert.equal(e.causeText, 'ENOTFOUND: getaddrinfo ENOTFOUND x');
  assert.equal(calls.length, 6, 'sent 6 times in all, as before');
  assert.deepEqual(sleeps, BACKOFF);
  assert.deepEqual(logs, BACKOFF.map((ms, i) => `board: GET /v1/prices/reference failed (NETWORK, ENOTFOUND: getaddrinfo ENOTFOUND x); sending it again in ${(ms / 1000).toFixed(1)} s (retry ${i + 1} of 5)`));
});

test('the board: a certificate that is not valid yet says this machine\'s clock may be wrong; the retries are as before', async () => {
  const { f, calls } = failing(() => tlsFailed('CERT_NOT_YET_VALID', 'certificate is not yet valid'));
  const { board, sleeps, logs } = boardOver(f);
  const e = await noAnswer(board.offers());
  assert.equal(e.message, `NETWORK: Could not reach the board (CERT_NOT_YET_VALID: certificate is not yet valid; ${CLOCK})`);
  assert.equal(calls.length, 6);
  assert.deepEqual(sleeps, BACKOFF);
  assert.ok(logs.every((l) => l.includes(`(NETWORK, CERT_NOT_YET_VALID: certificate is not yet valid; ${CLOCK})`)), logs.join('\n'));
});

test('the board: no answer in time is "did not answer in time" with the wait that ran out; the retries are as before', async () => {
  const { f, calls } = silent();
  const { board, sleeps, logs } = boardOver(f, { timeoutMs: 20 });
  const e = await noAnswer(board.offers());
  assert.equal(e.message, 'NETWORK: The board did not answer in time (timed out after 20 ms)');
  assert.equal(e.causeText, 'timed out after 20 ms');
  assert.equal(calls.length, 6);
  assert.deepEqual(sleeps, BACKOFF);
  assert.equal(logs[0], 'board: GET /v1/p2p/offers failed (NETWORK, timed out after 20 ms); sending it again in 1.0 s (retry 1 of 5)');
});

test('the board: an error without a cause keeps the message it had, and the same retries', async () => {
  const { f, calls } = failing(() => new TypeError('fetch failed'));
  const { board, sleeps, logs } = boardOver(f);
  const e = await noAnswer(board.offers());
  assert.equal(e.message, 'NETWORK: Could not reach the board');
  assert.equal(e.causeText, null);
  assert.equal(calls.length, 6);
  assert.deepEqual(sleeps, BACKOFF);
  assert.equal(logs[0], 'board: GET /v1/p2p/offers failed (NETWORK); sending it again in 1.0 s (retry 1 of 5)');
  assert.equal(unreachableText(e, API), `This machine cannot reach the board at ${API}: ${PROXY}`);
});

test('the board: the cause is redacted: no query, header, API key or token reaches the message, causeText or the log', async () => {
  const key = 'sat_' + 'Q'.repeat(24);
  const token = newControlToken();
  // A transport that echoes what it was given (the URL with its query, both headers, read in any letter case) in its error.
  const raw: string[] = [];
  const { f } = failing((url, init) => {
    const h = new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]);
    raw.push(`${url} X-API-Key: ${h.get('x-api-key')} Authorization: ${h.get('authorization')}`);
    return new TypeError('fetch failed', { cause: Object.assign(new Error(raw.at(-1)), { code: 'ECONNRESET' }) });
  });
  const { board, logs } = boardOver(f, { apiKey: key });
  const e = await noAnswer(board.cancel(41, token, { retries: 2 }));
  assert.equal(raw.length, 3);
  for (const r of raw) assert.ok(r.includes(key) && r.includes(token) && r.includes('network=devnet'), 'the fake really echoes the API key, the token and the query');
  assert.equal(logs.length, 2);
  assert.match(e.message, /^NETWORK: Could not reach the board \(ECONNRESET: https:\/\/apiops\.saturnx\.cc\/v1\/p2p\/offers\/41\/\S*\?… X-API-Key: <redacted>/);
  for (const text of [e.message, e.causeText ?? '', ...logs]) {
    assert.ok(!text.includes(key), `no API key: ${text}`);
    assert.ok(!text.includes(token), `no control token: ${text}`);
    assert.doesNotMatch(text, /network=devnet/, `no query: ${text}`);
  }
});

test('the board: a create whose answer was lost keeps the cause (CreateError, mayExist)', async () => {
  const { f } = failing(() => notFound());
  const { board } = boardOver(f);
  const offer = { side: 'sell' as const, symbol: 'TAZ', makerPha: S_P, makerBase: S_B, tazTotal: '30000000000', tazMin: '1000000000', tazMax: '5000000000', price: '1080000' };
  try {
    await board.createOffer({ ...offer, makerTokenHash: tokenHashOf(newControlToken()) }, { retries: 0 });
    assert.fail('expected a CreateError');
  } catch (e) {
    assert.ok(e instanceof CreateError, String(e));
    assert.equal(e.code, 'NETWORK');
    assert.equal(e.mayExist, true);
    assert.equal(e.message, 'NETWORK: Could not reach the board (ENOTFOUND: getaddrinfo ENOTFOUND x)');
    assert.equal(e.causeText, 'ENOTFOUND: getaddrinfo ENOTFOUND x');
  }
});

test('unreachableText: one plain sentence with the board\'s address, the cause and README "Behind a proxy"; null for an answer', async () => {
  const { f } = failing(() => notFound('apiops.saturnx.cc'));
  const e = await noAnswer(boardOver(f).board.config({ retries: 0 }));
  assert.equal(unreachableText(e, API), `This machine cannot reach the board at ${API} (ENOTFOUND: getaddrinfo ENOTFOUND apiops.saturnx.cc): ${PROXY}`);
  assert.equal(unreachableText(new BoardError('INTERNAL', 500, true, 10), API), null, 'the board answered');
  assert.equal(unreachableText(new Error('fetch failed'), API), null);
  assert.match(await readFile(new URL('../README.md', import.meta.url), 'utf8'), /^## Behind a proxy$/m, 'the section it points to');
});

test('unreachableText: a wait that ran out, a redirect and an answer cut off each say what happened; only no connection says this machine cannot reach the board', async () => {
  // The wait for one send ran out: the board may be busy; the sentence names the wait.
  const late = await noAnswer(boardOver(silent().f, { timeoutMs: 20 }).board.config({ retries: 0 }));
  assert.equal(late.noAnswer, 'timeout');
  const slow = unreachableText(late, API) ?? '';
  assert.equal(slow, `The board at ${API} did not answer in time (timed out after 20 ms): it may be busy, or this machine's network may be slow; try again in a few minutes.`);
  assert.ok(!slow.startsWith('This machine cannot reach'), slow);
  // A redirect, from a real server over the real fetch: refused, nothing reaches the host it names, and the advice is the api setting.
  const pair = await redirecting();
  let moved: BoardError;
  try {
    const board = new BoardClient({ network: 'devnet', api: pair.from, sleep: async () => {} });
    moved = await noAnswer(board.config({ retries: 0 }));
    assert.equal(moved.message, 'NETWORK: Could not reach the board (unexpected redirect)');
    assert.equal(moved.noAnswer, 'redirect');
    const said = unreachableText(moved, board.api) ?? '';
    assert.equal(said, `The server at ${pair.from} answered with a redirect, which the kit does not follow: check the api setting.`);
    assert.doesNotMatch(said, /internet|proxy/i);
    assert.equal(pair.hits(), 0, 'the host the redirect named got nothing');
  } finally {
    await pair.close();
  }
  // An answer that began (its status came) and was cut off part way.
  const cutOff = (async () => new Response(new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode('{"data":'));
      c.error(new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) }));
    }
  }), { status: 200 })) as typeof fetch;
  const cut = await noAnswer(boardOver(cutOff).board.config({ retries: 0 }));
  assert.equal(cut.message, 'NETWORK: Could not reach the board (UND_ERR_SOCKET: other side closed)');
  assert.equal(cut.noAnswer, 'cut');
  assert.equal(unreachableText(cut, API), `The board at ${API} began to answer, but the answer was cut off (UND_ERR_SOCKET: other side closed): try again in a few minutes.`);
  // No connection: the sentence of the tests above.
  const down = await noAnswer(boardOver(failing(() => notFound()).f).board.config({ retries: 0 }));
  assert.equal(down.noAnswer, 'connect');
  // The same kinds in a few words, for a line that points to the sentence (the preflight's api key item).
  assert.deepEqual([down, late, moved!, cut].map((e) => noAnswerWords(e)), [
    'this machine cannot reach the board',
    'the board did not answer in time',
    'the board\'s address answered with a redirect, which the kit does not follow',
    'the board\'s answer was cut off part way'
  ]);
  // Handed to .map as it is, it gets each index as its second argument: no host, so this machine, as before.
  assert.deepEqual([down, late].map(noAnswerWords as (e: unknown) => string | null), ['this machine cannot reach the board', 'the board did not answer in time']);
  assert.equal(noAnswerWords(new BoardError('INTERNAL', 500, true, 10)), null, 'the board answered');
  // A NETWORK error made without a kind reads as no connection, as before.
  assert.equal(unreachableText(new BoardError('NETWORK', 0, true), API), `This machine cannot reach the board at ${API}: ${PROXY}`);
  // A create keeps the kind.
  const c = await boardOver(silent().f, { timeoutMs: 20 }).board.createOffer(newOffer(), { retries: 0 }).then(() => null, (x: unknown) => x);
  assert.ok(c instanceof CreateError && c.mayExist && c.noAnswer === 'timeout', String(c));
  // The faucet script: the same sentence with the board's address, and the same kinds without it.
  assert.equal(faucetRefusalText(late, API), slow);
  assert.equal(faucetRefusalText(late), 'The board did not answer in time (timed out after 20 ms).');
  assert.equal(faucetRefusalText(moved!), 'The board\'s address answered with a redirect, which the kit does not follow.');
  assert.equal(faucetRefusalText(cut), 'The board\'s answer was cut off part way (UND_ERR_SOCKET: other side closed).');
});

test('unreachableText and noAnswerWords on a host the kit runs on (createHostedKit\'s host, the Worker): that host in place of this machine, and no word of a machine\'s internet connection, a proxy or README.md', async () => {
  const worker = { host: 'the Worker' };
  // No connection, as workerd's fetch fails when it finds none (no code under it, its own words).
  const lost = await noAnswer(boardOver(failing(() => new TypeError('Network connection lost.')).f).board.config({ retries: 0 }));
  assert.equal(lost.noAnswer, 'connect');
  assert.equal(unreachableText(lost, API, worker), `The Worker cannot reach the board at ${API} (Network connection lost): check the api setting, and try again in a few minutes.`);
  const down = await noAnswer(boardOver(failing(() => notFound('apiops.saturnx.cc')).f).board.config({ retries: 0 }));
  assert.equal(unreachableText(down, API, worker), `The Worker cannot reach the board at ${API} (ENOTFOUND: getaddrinfo ENOTFOUND apiops.saturnx.cc): check the api setting, and try again in a few minutes.`);
  // A wait that ran out: the host's network, not this machine's.
  const late = await noAnswer(boardOver(silent().f, { timeoutMs: 20 }).board.config({ retries: 0 }));
  assert.equal(unreachableText(late, API, worker), `The board at ${API} did not answer in time (timed out after 20 ms): it may be busy, or the Worker's network may be slow; try again in a few minutes.`);
  // A redirect and an answer cut off name no one who asked: the same sentences as on a machine.
  const moved = new BoardError('NETWORK', 0, true, null, null, 'Could not reach the board (unexpected redirect)', 'unexpected redirect', 'redirect');
  const cut = new BoardError('NETWORK', 0, true, null, null, 'Could not reach the board (Network connection lost)', 'Network connection lost', 'cut');
  assert.equal(unreachableText(moved, API, worker), unreachableText(moved, API));
  assert.equal(unreachableText(cut, API, worker), unreachableText(cut, API));
  // A NETWORK error made without a kind reads as no connection, as on a machine.
  const bare = new BoardError('NETWORK', 0, true);
  assert.equal(unreachableText(bare, API, worker), `The Worker cannot reach the board at ${API}: check the api setting, and try again in a few minutes.`);
  for (const e of [lost, down, late, moved, cut, bare]) assert.doesNotMatch(unreachableText(e, API, worker) ?? '', /machine|internet|proxy|README/i);
  // The few words of the preflight's api key item.
  assert.deepEqual([lost, late, moved, cut, bare].map((e) => noAnswerWords(e, worker)), [
    'the Worker cannot reach the board',
    'the board did not answer in time',
    'the board\'s address answered with a redirect, which the kit does not follow',
    'the board\'s answer was cut off part way',
    'the Worker cannot reach the board'
  ]);
  // Another host's name, as given; no host, or a blank one: this machine, as before.
  assert.equal(noAnswerWords(lost, { host: 'the host' }), 'the host cannot reach the board');
  assert.match(unreachableText(lost, API, { host: 'the host' }) ?? '', /^The host cannot reach the board at /);
  for (const o of [{}, { host: '' }, { host: ' \n ' }]) {
    assert.equal(unreachableText(lost, API, o), `This machine cannot reach the board at ${API} (Network connection lost): ${PROXY}`);
    assert.equal(unreachableText(late, API, o), unreachableText(late, API));
    assert.equal(noAnswerWords(lost, o), 'this machine cannot reach the board');
  }
  // An answer is not a no answer, whoever asked.
  assert.equal(unreachableText(new BoardError('INTERNAL', 500, true, 10), API, worker), null);
  assert.equal(noAnswerWords(new BoardError('INTERNAL', 500, true, 10), worker), null);
});

test('a thrown value whose properties throw when read (a getter, a revoked Proxy) is still no answer: NETWORK, retried as before, and the Base reads keep their sentences', async () => {
  const odd = (): unknown[] => {
    const causeGetter = new TypeError('fetch failed');
    Object.defineProperty(causeGetter, 'cause', { get() { throw new Error('cause getter boom'); } });
    const inner = new Error('connect ECONNREFUSED 127.0.0.1:443');
    Object.defineProperty(inner, 'code', { get() { throw new Error('code getter boom'); } });
    const codeGetter = new TypeError('fetch failed', { cause: inner });
    const { proxy, revoke } = Proxy.revocable(new TypeError('fetch failed'), {});
    revoke();
    return [causeGetter, codeGetter, proxy];
  };
  for (const thrown of odd()) {
    const { f, calls } = failing(() => thrown);
    const { board, sleeps } = boardOver(f);
    const e = await noAnswer(board.config());
    assert.equal(e.message, 'NETWORK: Could not reach the board');
    assert.equal(calls.length, 6, 'sent 6 times, as for any other no answer');
    assert.deepEqual(sleeps, BACKOFF);
    const c = await boardOver(failing(() => thrown).f).board.createOffer(newOffer(), { retries: 0 }).then(() => null, (x: unknown) => x);
    assert.ok(c instanceof CreateError && c.code === 'NETWORK' && c.mayExist === true, String(c));
    const reader = new BaseReader({ chainId: async () => { throw thrown; } } as unknown as BaseClient, 'devnet');
    assert.equal(await reader.chainIdProblem(), 'Could not read the Base RPC\'s chain id.');
    const before = { block: async () => { throw thrown; }, nonce: async () => 0 } as unknown as BaseClient;
    assert.equal(await notSendable(before, PREPARED), 'Could not read Base right before sending, so nothing was sent.');
  }
  // errorText keeps the error's own words (its message reads; only its cause or a code throws).
  const [causeGetter, codeGetter] = odd();
  assert.equal(errorText(causeGetter), 'fetch failed');
  assert.equal(errorText(codeGetter), 'fetch failed');
});

// ── Phantasma ────────────────────────────────────────────────────────────────

test('Phantasma: no answer says why: the cause, the wait that ran out, or the error\'s name as before', async () => {
  const at = (f: typeof fetch, timeoutMs?: number) => phaRpc('devnet', { fetch: f, ...(timeoutMs ? { timeoutMs } : {}) }).balances(S_P);
  await assert.rejects(at(failing(() => notFound()).f), { message: 'Phantasma getAccount: no answer (ENOTFOUND: getaddrinfo ENOTFOUND x)' });
  await assert.rejects(at(failing(() => tlsFailed('CERT_HAS_EXPIRED', 'certificate has expired')).f), { message: `Phantasma getAccount: no answer (CERT_HAS_EXPIRED: certificate has expired; ${CLOCK})` });
  await assert.rejects(at(silent().f, 30), { message: 'Phantasma getAccount: no answer (timed out after 30 ms)' });
  await assert.rejects(at(failing(() => new DOMException('The operation was aborted due to timeout', 'TimeoutError')).f), { message: 'Phantasma getAccount: no answer (timed out after 15 s)' });
  await assert.rejects(at(failing(() => new TypeError('fetch failed')).f), { message: 'Phantasma getAccount: no answer (TypeError)' });
  // An answer cut off half way is no answer either (it used to read as "not JSON").
  const cut = (async () => new Response(new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0","res'));
      c.error(new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) }));
    }
  }), { status: 200 })) as typeof fetch;
  await assert.rejects(at(cut), { message: 'Phantasma getAccount: no answer (UND_ERR_SOCKET: other side closed)' });
  await assert.rejects(at((async () => new Response('<html>', { status: 200 })) as typeof fetch), { message: 'Phantasma getAccount: the answer is not JSON' });
});

// ── Base ─────────────────────────────────────────────────────────────────────

test('Base: an RPC that cannot be reached says why in the chain id check, errorText and baseErrorText (viem keeps it in cause)', async () => {
  const client = baseClient('devnet', { url: `http://127.0.0.1:${await closedPort()}`, timeoutMs: 5_000 });
  const reader = new BaseReader(client, 'devnet');
  assert.match(await reader.chainIdProblem() ?? '', /^Could not read the Base RPC's chain id \(ECONNREFUSED: connect ECONNREFUSED 127\.0\.0\.1:\d+\)\.$/);
  const e = await reader.readSwapParams().then(() => null, (x: unknown) => x);
  assert.ok(e, 'the read fails');
  assert.match(errorText(e), /^HTTP request failed \(ECONNREFUSED: connect ECONNREFUSED 127\.0\.0\.1:\d+\)$/);
  assert.match(baseErrorText(e), /^HTTP request failed \(ECONNREFUSED: connect ECONNREFUSED 127\.0\.0\.1:\d+\)$/);
  // viem's own timeout: its short words, never the request body it holds.
  const secret = 'ab'.repeat(32);
  const late = new BaseReader({ chainId: async () => { throw new TimeoutError({ body: { method: 'eth_sendRawTransaction', params: [`0x${secret}`] }, url: 'https://sepolia.base.org' }); } } as unknown as BaseClient, 'devnet');
  assert.equal(await late.chainIdProblem(), 'Could not read the Base RPC\'s chain id (The request took too long to respond).');
  // A read right before a send.
  const down = { block: async () => { throw notFound('sepolia.base.org'); }, nonce: async () => 0 } as unknown as BaseClient;
  assert.equal(await notSendable(down, PREPARED), 'Could not read Base right before sending (ENOTFOUND: getaddrinfo ENOTFOUND sepolia.base.org), so nothing was sent.');
  // An error with no answer missing under it keeps its words as they were.
  const answered = Object.assign(new Error('HTTP request failed.\n\nDetails: fetch failed'), { shortMessage: 'HTTP request failed.', cause: new Error('fetch failed') });
  assert.equal(errorText(answered), 'HTTP request failed.');
});

test('Base: a server\'s own JSON-RPC error is not Node\'s cause, so an RPC that echoes its key gets it into no message', async () => {
  const key = 'k3yABCDEFGHIJKLMNOPQRSTUVWXYZ0123';
  assert.equal(redact(`invalid key ${key} for /v2/${key}`), `invalid key ${key} for /v2/${key}`, 'redact() alone would let this key through');
  // An RPC that answers 200 with an error of its own: a string code (not JSON-RPC 2.0), or an integer code with a nested cause.
  const answers = [
    { code: 'UNAUTHORIZED', message: `invalid key ${key} for /v2/${key}` },
    { code: -32000, message: 'denied', cause: { code: 'FORBIDDEN', message: `key ${key} refused` } }
  ];
  for (const error of answers) {
    const rpc = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const one = (r: { id?: unknown }) => ({ jsonrpc: '2.0', id: r.id ?? 1, error });
        const q = JSON.parse(body) as { id?: unknown } | Array<{ id?: unknown }>;
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(Array.isArray(q) ? q.map(one) : one(q)));
      });
    });
    const port = await listen(rpc);
    try {
      const client = baseClient('devnet', { url: `http://127.0.0.1:${port}/v2/${key}`, timeoutMs: 5_000 });
      const reader = new BaseReader(client, 'devnet');
      const e = await reader.readSwapParams().then(() => null, (x: unknown) => x);
      assert.ok(e, 'the read fails');
      const texts = [await reader.chainIdProblem() ?? '', errorText(e), baseErrorText(e), fetchCause(e), await notSendable(client, PREPARED) ?? ''];
      for (const t of texts) {
        assert.ok(t, 'a text');
        assert.ok(!t.includes(key) && !t.includes('k3yABC'), `no key: ${t}`);
        assert.doesNotMatch(t, /UNAUTHORIZED|FORBIDDEN|invalid key|refused/, `none of the server's own words: ${t}`);
      }
      if (error.code === 'UNAUTHORIZED') {
        assert.deepEqual(texts, [
          'Could not read the Base RPC\'s chain id (RPC Request failed).', 'RPC Request failed.', 'RPC Request failed.', 'RPC Request failed',
          'Could not read Base right before sending (RPC Request failed), so nothing was sent.'
        ]);
      }
    } finally {
      await shut(rpc);
    }
  }
  // The same rule without a server: an object that is not an Error, as a cause, is never read; nor is a code on a viem error.
  const plain = new Error('RPC Request failed.', { cause: { code: 'FORBIDDEN', message: `key ${key}` } });
  assert.equal(errorText(plain), 'RPC Request failed.');
  assert.equal(fetchCause(plain), 'RPC Request failed');
  const viemLike = Object.assign(new Error(`RPC Request failed.\n\nDetails: invalid key ${key}`), { shortMessage: 'RPC Request failed.', code: 'UNAUTHORIZED', cause: { code: 'UNAUTHORIZED', message: `invalid key ${key}` } });
  assert.equal(fetchCause(viemLike), 'RPC Request failed');
  assert.equal(errorText(viemLike), 'RPC Request failed.');
});

// ── The devnet faucet ────────────────────────────────────────────────────────

test('the faucet: its "asking again" lines carry the cause, the same three sends as before, and the script names the board', async () => {
  const { f, calls } = failing(() => notFound('apiops.saturnx.cc'));
  const logs: string[] = [];
  const board = new BoardClient({ network: 'devnet', api: API, fetch: f, sleep: async () => {} });
  let thrown: unknown = null;
  await devnetFaucet(board, { pha: S_P }, { log: (l) => logs.push(l), sleep: async () => {} }).catch((e) => { thrown = e; });
  const e = await noAnswer(Promise.reject(thrown));
  assert.equal(calls.length, 3, 'a lost answer is asked about twice more, as before');
  assert.deepEqual(logs, [1, 2].map(() => 'faucet: no clear answer (NETWORK, ENOTFOUND: getaddrinfo ENOTFOUND apiops.saturnx.cc); asking again in 5 s (the faucet serves an address once a day, so nothing is sent twice)'));
  assert.equal(faucetRefusalText(e), 'This machine cannot reach the board (ENOTFOUND: getaddrinfo ENOTFOUND apiops.saturnx.cc).');
  assert.equal(faucetRefusalText(e, API), `This machine cannot reach the board at ${API} (ENOTFOUND: getaddrinfo ENOTFOUND apiops.saturnx.cc): ${PROXY}`);
  // The script: --info against a board this machine cannot reach (its two waits are real: about 3 s).
  const out: string[] = [];
  assert.equal(await faucetMain({ argv: ['--info', '--api', 'https://board.example'], fetch: failing(() => notFound('board.example')).f, out: (l) => out.push(l) }), 1);
  assert.deepEqual(out, [`This machine cannot reach the board at https://board.example (ENOTFOUND: getaddrinfo ENOTFOUND board.example): ${PROXY}`]);
});
