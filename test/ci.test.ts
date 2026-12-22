/**
 * The kit's CI job (.github/workflows/kit.yml): it runs the type check and the
 * tests on every push and pull request, from the lockfile with install scripts
 * off, on the Node.js start.sh downloads and on a current one, with read-only
 * rights, no secret, and actions pinned to full commit SHAs. A step that is
 * removed, skipped or allowed to fail breaks this test.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const FILE = new URL('../.github/workflows/kit.yml', import.meta.url);
const START = new URL('../start.sh', import.meta.url);
// A copy of the kit without its repository's hidden folders has no workflow to hold.
const skip = existsSync(FILE) ? false : 'this copy of the kit has no .github folder';

test('CI: kit.yml runs the type check and the tests on every push and pull request, and nothing lets them be skipped', { skip }, () => {
  const lines = readFileSync(FILE, 'utf8').split('\n').filter((l) => l.trim() !== '' && !l.trimStart().startsWith('#'));
  const y = lines.join('\n');
  assert.match(y, /^on:\n {2}push:\n {2}pull_request:\n {2}workflow_dispatch:$/m, 'no branch or path filter');
  assert.deepEqual([...y.matchAll(/^ +(?:- )?run: (.+)$/gm)].map((m) => m[1]), ['npm ci --ignore-scripts --no-audit --no-fund', 'npm run check', 'npm test']);
  assert.doesNotMatch(y, /continue-on-error|\bif:|secrets\./);
  assert.match(y, /^permissions:\n {2}contents: read$/m);
  assert.match(y, /persist-credentials: false/);
  const uses = [...y.matchAll(/uses: (\S+)/g)].map((m) => m[1]!);
  assert.equal(uses.length, 2);
  for (const u of uses) assert.match(u, /^actions\/(checkout|setup-node)@[0-9a-f]{40}$/);
});

test('CI: one of the Node.js versions is the one start.sh downloads', { skip }, () => {
  const kitNode = /^KIT_NODE_VERSION=(.+)$/m.exec(readFileSync(START, 'utf8'))?.[1];
  const nodes = [.../node: \[(.+)\]/.exec(readFileSync(FILE, 'utf8'))![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(kitNode && nodes.includes(kitNode), `kit.yml tests ${nodes.join(' and ')}, start.sh uses ${kitNode}`);
});
