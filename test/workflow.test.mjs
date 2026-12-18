// The publishing workflow may only use actions pinned to a full commit hash: a tag such as v4 can be
// moved by the action's owner to different code. The build also stamps the page with its commit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

import { stamp } from '../scripts/build-web.mjs';

const folder = new URL('../.github/workflows/', import.meta.url);

test('the build writes the commit hash into the page, exactly once', () => {
  const page = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const hash = 'ab'.repeat(20);
  assert.ok(stamp(page, hash).includes(`<code>${hash}</code>`));
  assert.ok(!stamp(page, `${hash} (modified)`).includes('__VERSION__'));
  assert.throws(() => stamp('no placeholder', hash), /exactly once/);
  assert.throws(() => stamp(page, '<script>'), /commit hash/);
  const stamped = stamp(page, hash);
  assert.ok(stamped.includes(`href="style.css?v=${hash.slice(0, 12)}"`));
  assert.ok(stamped.includes(`src="app.js?v=${hash.slice(0, 12)}"`));
  assert.throws(() => stamp('__VERSION__', hash), /exactly once/);
});

test('every action in the workflows is pinned to a commit hash', () => {
  const uses = readdirSync(folder).flatMap((file) => readFileSync(new URL(file, folder), 'utf8')
    .split('\n').filter((line) => /^\s*(-\s+)?uses:/.test(line)));
  assert.ok(uses.length > 0);
  for (const line of uses) assert.match(line, /uses: [\w./-]+@[0-9a-f]{40}( #.*)?$/, line.trim());
});
