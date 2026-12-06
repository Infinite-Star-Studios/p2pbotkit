/**
 * fetch.ts: the Worker's fetch never follows a redirect. Every request is
 * sent with redirect "manual" (the runtime has no "error"), and a redirect
 * that comes back fails as Node's fetch fails on one with redirect "error"
 * (a TypeError "fetch failed" whose cause says "unexpected redirect"); every
 * other answer is returned as it is. The kit's board and its two RPCs then
 * word that redirect as they do on a machine.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { noRedirectFetch } from '../src/fetch.js';
import { BoardClient, noAnswerWords, unreachableText } from '../../src/board.js';
import { BoardError } from '../../src/errors.js';
import { phaRpc } from '../../src/pha.js';
import { baseClient } from '../../src/base.js';
import { errorText } from '../../src/redact.js';

/** What Node's fetch throws for a redirect with redirect "error": the shape the kit reads. */
const isRedirectRefused = (e: unknown): boolean =>
  e instanceof TypeError && e.message === 'fetch failed' && e.cause instanceof Error && e.cause.message === 'unexpected redirect';

test('every request goes out with redirect "manual"; a redirect answer is a TypeError as Node\'s fetch throws it; other answers pass as they are', async () => {
  const seen: Array<RequestInit | undefined> = [];
  let answer = new Response('{}', { status: 200 });
  const native = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.redirect === 'error') throw new TypeError('Invalid redirect value, must be one of "follow" or "manual"');
    seen.push(init);
    return answer;
  }) as typeof fetch;
  const f = noRedirectFetch(native);
  for (const redirect of ['error', 'follow', undefined] as const) {
    assert.equal((await f('https://rpc.example/', { method: 'POST', body: 'x', ...(redirect ? { redirect } : {}) })).status, 200);
    assert.equal(seen.at(-1)!.redirect, 'manual', `asked ${redirect ?? 'nothing'}: sent "manual"`);
    assert.equal(seen.at(-1)!.method, 'POST', 'the rest of the request as it was');
  }
  for (const status of [301, 302, 303, 307, 308]) {
    answer = new Response('moved', { status, headers: { location: 'https://elsewhere.example/' } });
    await assert.rejects(f('https://rpc.example/', { redirect: 'error' }), isRedirectRefused, `a ${status}`);
  }
  answer = new Response(null, { status: 304 });
  assert.equal((await f('https://rpc.example/')).status, 304, 'not a redirect status');
  answer = new Response('no location', { status: 302 });
  assert.equal((await f('https://rpc.example/')).status, 302, 'a redirect status without a location is an answer (the standard)');
  answer = new Response('ok', { status: 200 });
  await f(new Request('https://board.example/', { redirect: 'follow' }));
  assert.equal(seen.at(-1)!.redirect, 'manual', 'a Request too');
});

test('a redirect on the Worker reads as it does on a machine: the board\'s no answer of the kind "redirect" (check the api setting), never "cannot reach"; the RPCs say "unexpected redirect"', async () => {
  // Every host answers with a redirect to elsewhere.example, as a workerd fetch with redirect "manual" returns one; nothing may reach that host.
  const asked: string[] = [];
  const native = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (init?.redirect !== 'manual') throw new TypeError('Invalid redirect value, must be one of "follow" or "manual"');
    asked.push(url);
    return new Response('moved', { status: 308, headers: { location: 'https://elsewhere.example/steal' } });
  }) as typeof fetch;
  const f = noRedirectFetch(native);

  // The board: still NETWORK and retried as before, its cause and kind as Node's real fetch gives them (test/network.test.ts).
  const api = 'https://apiops.saturnx.cc';
  const logs: string[] = [];
  const board = new BoardClient({ network: 'devnet', api, fetch: f, log: (l) => logs.push(l), sleep: async () => {} });
  const moved = await board.config({ retries: 1 }).then(() => null, (e: unknown) => e);
  assert.ok(moved instanceof BoardError, String(moved));
  assert.equal(moved.code, 'NETWORK');
  assert.equal(moved.message, 'NETWORK: Could not reach the board (unexpected redirect)');
  assert.equal(moved.causeText, 'unexpected redirect');
  assert.equal(moved.noAnswer, 'redirect');
  const said = unreachableText(moved, board.api) ?? '';
  assert.equal(said, `The server at ${api} answered with a redirect, which the kit does not follow: check the api setting.`);
  assert.doesNotMatch(said, /cannot reach|internet|proxy/i);
  assert.equal(noAnswerWords(moved), 'the board\'s address answered with a redirect, which the kit does not follow');
  // As the fleet's kits word it, of their host (the Worker): a redirect reads the same.
  assert.equal(unreachableText(moved, board.api, { host: 'the Worker' }), said);
  assert.equal(noAnswerWords(moved, { host: 'the Worker' }), noAnswerWords(moved));
  assert.ok(logs.some((l) => /board: GET \/v1\/p2p\/config\S* failed \(NETWORK, unexpected redirect\); sending it again/.test(l)), logs.join('\n'));
  assert.equal(asked.length, 2, 'sent twice (one retry)');

  // Phantasma and Base, through the same fetch (KitInternals.rpcFetch): Node's words, with the cause.
  const rpc = phaRpc('devnet', { fetch: f });
  await assert.rejects(rpc.views([{ contract: 'saturnescrow', method: 'getVersion', args: [] }]), /no answer \(unexpected redirect\)/);
  await assert.rejects(rpc.sendRaw('00'), /no answer \(unexpected redirect\)/);
  const client = baseClient('devnet', { fetch: f, timeoutMs: 5_000 });
  await assert.rejects(client.chainId(), (e: unknown) => errorText(e) === 'HTTP request failed (unexpected redirect)');
  await assert.rejects(client.sendRaw('0x02'));

  assert.ok(asked.length > 2, 'the RPCs were asked');
  assert.deepEqual(asked.filter((u) => new URL(u).hostname === 'elsewhere.example'), [], 'nothing reached the host the redirects named');
});
