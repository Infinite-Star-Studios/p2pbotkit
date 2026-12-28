/**
 * npm run test:workerd: the fleet on a real Durable Object in workerd
 * (wrangler dev), with test/workerd/worker.ts (a fake kit on the real store,
 * sessions of 6 s). In order, through the control API:
 *   1. a start: the first session lists the bot's offer and runs it, and
 *      holds its order back while a take sent before may still exist;
 *   2. the next session follows on its own, lists nothing twice and says
 *      nothing of a cut (the watchdog, 3 s, is shorter than a session here:
 *      the session moves it on every second); the order that was held goes
 *      out once that take is settled, so holding it stalled nothing;
 *   3. a call for a new price in the middle of a session: the runner, which
 *      sleeps in the alarm, is woken by it and reprices the offer in place
 *      right away; status says where the price comes from; a price outside
 *      the range of the config is refused;
 *   4. a reset of the object in the middle of a session (an eviction, a
 *      deploy): within seconds (the watchdog) a new instance runs the next
 *      session, says that the one before it was cut off, takes the store's
 *      lock over (and logs it), still has the price the call gave, and lists
 *      and reprices nothing twice (the offer is in the store);
 *   5. a stop: the offer cancelled, the bot stopped, no session after it;
 *   6. a start, then a halt: its new offer listed at the price the call
 *      gave; stopped at once, that offer left listed;
 *   7. a second bot, whose offer tracks SOUL's price on KuCoin and Gate: its
 *      first session reads both through the fleet's one feed (the test
 *      Worker's fetch answers them, and nothing else, and logs each read it
 *      answers) and lists the offer at their average +4%; status shows each
 *      source and the entry; the sessions after it read neither source
 *      again before its minute is over (the reads are counted in the
 *      Worker's output), reprice nothing that has not moved, and keep the
 *      feed in the object's storage; a halt.
 * About a minute. Local only: it deploys nothing and reads no secret.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const dir = fileURLToPath(new URL('.', import.meta.url));
const wrangler = fileURLToPath(new URL('../../node_modules/wrangler/bin/wrangler.js', import.meta.url));
const token = randomBytes(32).toString('hex');
const port = 8700 + Math.floor(Math.random() * 200);
const state = mkdtempSync(join(tmpdir(), 'p2p-bots-workerd-'));
const base = `http://127.0.0.1:${port}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const dev = spawn(process.execPath, [wrangler, 'dev', '-c', 'wrangler.jsonc', '--port', String(port), '--ip', '127.0.0.1', '--persist-to', state, '--var', `CONTROL_TOKEN:${token}`], {
  cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false' }
});
let out = '';
dev.stdout.on('data', (d) => { out += d; });
dev.stderr.on('data', (d) => { out += d; });

// A call that gets no answer in 15 s fails: an object that lets nothing else run must fail this test, not hang it.
const call = async (method, path, body) => {
  const r = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15_000) });
  return { status: r.status, body: await r.json() };
};
const bot = async (name = 'fake') => (await call('GET', '/status')).body.bots.find((b) => b.name === name);
const lines = async (name = 'fake') => (await call('GET', `/bots/${name}/logs?n=400`)).body.lines ?? [];
const count = async (re, name = 'fake') => (await lines(name)).filter((l) => re.test(l)).length;
async function until(what, cond, ms = 20_000, name = 'fake', every = 300) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if (await cond()) return; } catch { /* the object may be resetting */ }
    await sleep(every);
  }
  throw new Error(`${what} did not happen within ${ms / 1000} s.\nLast lines:\n${(await lines(name).catch(() => [])).slice(-15).join('\n')}`);
}
const step = (s) => console.log(`workerd: ${s}`);

try {
  for (let i = 0; i < 120 && !/Ready on/.test(out); i++) await sleep(500);
  assert.match(out, /Ready on/, `wrangler dev did not start:\n${out.slice(-2000)}`);

  // 1. A start, and the first session.
  const started = await call('POST', '/bots/fake/start');
  assert.equal(started.status, 200, JSON.stringify(started.body));
  await until('the first session', async () => (await count(/fake run #/)) >= 1);
  await until('the offer listed', async () => (await count(/Listed offer #1/)) === 1);
  assert.equal((await bot()).mode, 'running');
  // The store says a take was sent a moment ago and not answered: the order waits, and the object still answers.
  // (Each session says it once while the take is held, so a second session may have said it too by now.)
  await until('the order held back', async () => (await count(/The order to sell 1 TAZ waits: a take this bot sent a moment ago/)) >= 1);
  assert.equal(await count(/fake order #/), 0, 'no order goes out while that take may exist');
  step('1. started; the first session listed the offer and runs it, and holds its order back');

  // 2. The next session, on its own. The watchdog (3 s) is shorter than a session (6 s), and the session moves it on
  // every second. (Whether the next session came by the alarm set at the first one's end or by the watchdog is not
  // told apart here: test/fleet.test.ts pins that, on a virtual clock.)
  await until('the second session', async () => (await count(/fake run #/)) >= 2, 15_000);
  assert.equal(await count(/Listed offer/), 1, 'nothing listed twice');
  assert.equal(await count(/was cut off in the middle/), 0, 'no session was cut off');
  assert.deepEqual((await bot()).openOffers, [1]);
  // The held order did not stall the object: its sessions went on, and the order goes out once the take is settled.
  await until('the order, once the take is settled', async () => (await count(/fake order #1/)) === 1, 20_000);
  step('2. the next session followed on its own; nothing listed twice, no cut reported, and the held order went out');

  // 3. A call for a new price, a second into a session: the runner's loop sleeps for 5 s then, in the alarm; the call is
  // another request, and has to wake it. Without that the change would wait for the rest of those 5 s.
  const runsThen = await count(/fake run #/);
  await until('a session that has just started', async () => (await count(/fake run #/)) > runsThen, 15_000);
  await sleep(1_000);
  assert.equal((await call('POST', '/bots/fake/prices', { offers: { TAZ: '1.25' } })).status, 409, 'outside its range');
  const priced = await call('POST', '/bots/fake/prices', { offers: { TAZ: '1.12' } });
  const calledAt = Date.now();
  assert.equal(priced.status, 200, JSON.stringify(priced.body));
  assert.match(priced.body.note, /^Its session has them now/);
  await until('the offer repriced', async () => (await count(/Offer #1 repriced from 1\.08 to 1\.12 mUSDC\./)) === 1, 10_000, 'fake', 100);
  const pricedMs = Date.now() - calledAt;
  assert.ok(pricedMs < 3_000, `repriced only ${pricedMs} ms after the call: the running session was not woken`);
  const priceOf = async () => (await bot()).prices.entries.map((e) => [e.entry, e.price, e.from, e.botsJson]);
  assert.deepEqual(await priceOf(), [['sell TAZ', '1.12', 'call', '1.08']]);
  assert.equal(await count(/fake reprice/), 1);
  assert.equal(await count(/Listed offer|cancelled/), 1, 'the same offer');
  step(`3. a call gave the offer a new price: the session that ran set it in place ${pricedMs} ms later; one outside the range was refused`);

  // 4. A reset in the middle of a session: a second after one has started (a session lasts 6 s here), so that the
  // reset finds the store's lock held, whatever the moment step 3 ended at.
  const runsBefore = await count(/fake run #/);
  await until('a session that has just started', async () => (await count(/fake run #/)) > runsBefore, 15_000);
  assert.equal((await bot()).sessionRunning, true);
  await sleep(1_000);
  const cutAt = Date.now();
  await fetch(`${base}/crash`).catch(() => undefined);
  await until('the lock taken over by a new instance', async () => (await count(/an earlier instance held durable-object:fake\/devnet .*taking over its lock/)) === 1, 12_000);
  const backMs = Date.now() - cutAt;
  await until('a session of the new instance', async () => (await count(/fake run #/)) >= 1);
  assert.equal(await count(/The object was cut off in the middle of a session/), 1, 'its lines say what happened');
  assert.equal(await count(/Listed offer/), 0, 'the new instance lists nothing: the offer is still in the store');
  await until('its status', async () => JSON.stringify((await bot()).openOffers) === '[1]');
  assert.deepEqual(await priceOf(), [['sell TAZ', '1.12', 'call', '1.08']], 'the price of the call is kept with the object');
  assert.equal(await count(/fake reprice/), 0, 'and it is on the offer already');
  step(`4. after a reset mid-session, a new instance ran the next session ${(backMs / 1000).toFixed(1)} s later (the watchdog: 3 s), took the store's lock over, kept the price the call gave and listed nothing twice`);

  // 5. A stop.
  assert.equal((await call('POST', '/bots/fake/stop')).status, 200);
  await until('stopped', async () => (await bot()).mode === 'stopped', 15_000);
  const stopped = await bot();
  assert.match(stopped.note, /Stopped cleanly/);
  assert.deepEqual(stopped.openOffers, [], 'its offer cancelled');
  const runs = await count(/fake run #/);
  await sleep(3_000);
  assert.equal(await count(/fake run #/), runs, 'no session after the stop');
  assert.equal((await bot()).sessionRunning, false);
  step('5. stopped: its offer cancelled, no session after it');

  // 6. A start, then a halt.
  assert.equal((await call('POST', '/bots/fake/start')).status, 200);
  await until('the new offer', async () => (await count(/Listed offer #2: sell 6 TAZ \(1 to 2 per trade\) at 1\.12 mUSDC\./)) === 1);
  const halted = await call('POST', '/bots/fake/halt');
  assert.equal(halted.status, 200);
  await until('halted', async () => (await bot()).mode === 'stopped' && (await bot()).sessionRunning === false);
  const after = await bot();
  assert.match(after.note, /Halted/);
  assert.ok(after.openOffers.includes(2), 'a halt cancels nothing');
  step('6. started again, it listed at the price the call gave; a halt stopped it at once and cancelled nothing');

  // 7. A bot whose offer tracks SOUL's price. KuCoin's mid is 0.00286 and Gate's 0.0029565; their average, 0.00290825,
  // +4% is 0.0030245800, rounded up to 0.003025 for a sell.
  assert.equal((await call('POST', '/bots/soul/start')).status, 200);
  const listed = /Listed offer #1: sell 200000 SOUL \(1000 to 50000 per trade\) tracking the average of SOUL on kucoin and gate \+4%, never below 0\.0025 mUSDC, at 0\.003025 mUSDC now\./;
  await until('the tracked offer listed', async () => (await count(listed, 'soul')) === 1, 20_000, 'soul');
  await until('its price step kept for status', async () => (await bot('soul')).pricing?.tracked?.entries?.[0]?.listed?.id === 1, 20_000, 'soul');
  const soul = await bot('soul');
  assert.deepEqual(soul.pricing.sources.map((x) => [x.name, x.key, x.usd, x.failing]), [['kucoin', 'n/a', '0.00286', null], ['gate', 'n/a', '0.0029565', null]]);
  assert.ok(soul.pricing.sources.every((x) => typeof x.at === 'string' && typeof x.nextAt === 'string'), 'each with its time and its next read');
  assert.deepEqual(soul.pricing.tracked.entries.map((e) => [e.price, e.listed, e.why]), [['0.003025', { id: 1, price: '0.003025' }, null]]);
  // The reads the test Worker's fetch answered ("test: price read kucoin"), and the soul bot's sessions (its kit's
  // "fake run #N" as each starts), as the Worker's output gives them: in the order made, so that a line there comes
  // after every read made before it.
  const readsOf = (s) => out.split('\n').filter((l) => l.includes(`test: price read ${s}`)).length;
  const soulRunsOut = () => (out.match(/\[soul\] \S+ \[kit\] fake run #/g) ?? []).length;
  await until('the listing in the Worker\'s output', async () => listed.test(out), 10_000, 'soul');
  const readAtListing = { kucoin: readsOf('kucoin'), gate: readsOf('gate') };
  assert.deepEqual(readAtListing, { kucoin: 1, gate: 1 }, 'each source read once, for the listing');
  // The sessions after it (6 s each) price it from what the feed keeps: neither source is read again before its minute
  // is over, and a price that has not moved is not repriced. Two more sessions: the first one's price step is over
  // once the second has started.
  const runsAtListing = soulRunsOut();
  await until('two later sessions of the tracked bot', async () => soulRunsOut() >= runsAtListing + 2, 20_000, 'soul');
  const readLater = { kucoin: readsOf('kucoin'), gate: readsOf('gate') };
  const checkedAt = Date.now();
  // Each source was read a minute before the next read status named for it, and is read at most once a minute: none
  // again by now (only a machine so slow that a minute had passed since would allow one more read).
  for (const x of soul.pricing.sources) {
    const sinceS = (checkedAt - (Date.parse(x.nextAt) - 60_000)) / 1000;
    const more = readLater[x.name] - readAtListing[x.name];
    assert.ok(more <= Math.max(0, Math.floor(sinceS / 60)), `${x.name} read ${more} more time(s) within ${sinceS.toFixed(1)} s of its read for the listing`);
  }
  assert.equal(await count(/Listed offer/, 'soul'), 1, 'nothing listed twice');
  assert.equal(await count(/fake reprice|repriced/, 'soul'), 0, 'nothing repriced');
  assert.equal(await count(/No SOUL price from/, 'soul'), 0, 'no source failed');
  assert.equal(await count(/could not be kept/, 'soul'), 0, 'the feed kept in the object\'s storage');
  assert.equal((await call('POST', '/bots/soul/halt')).status, 200);
  await until('the tracked bot halted', async () => (await bot('soul')).mode === 'stopped' && (await bot('soul')).sessionRunning === false, 20_000, 'soul');
  assert.equal((await bot('soul')).pricing.sources[0].nextAt, null, 'a stopped bot names no next read');
  step(`7. a bot that tracks SOUL's price listed its offer at the average of KuCoin and Gate +4%, read through the fleet's one feed; status showed each source and the entry; its next sessions read neither source again within its minute (${readLater.kucoin} and ${readLater.gate} reads), listed and repriced nothing, and kept the feed; halted`);
  console.log('workerd: all passed');
} catch (e) {
  console.error(`workerd: FAILED: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
} finally {
  dev.kill('SIGTERM');
  await sleep(500);
  rmSync(state, { recursive: true, force: true });
}
