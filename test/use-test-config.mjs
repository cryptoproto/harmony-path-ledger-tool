// Loaded by `npm test` (node --import). Makes every import of private/my-config.mjs resolve to the
// made-up test/fixtures/my-config.mjs, so the tests need no private settings and never read them.
// Scripts started by the tests inherit this through NODE_OPTIONS.
import { register } from 'node:module';
import { fileURLToPath } from 'node:url';

register(new URL('./config-hook.mjs', import.meta.url));
const flag = `--import=${JSON.stringify(fileURLToPath(import.meta.url))}`;
if (!(process.env.NODE_OPTIONS ?? '').includes(flag)) {
  process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} ${flag}`.trim();
}
