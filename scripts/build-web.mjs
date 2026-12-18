// Builds the static page into dist/. Everything is bundled: the page loads no third-party scripts.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const PLACEHOLDER = '__VERSION__';

// Browsers may keep the script and stylesheet of an earlier release. Naming the commit in their
// addresses makes a new page load its own.
const ASSETS = ['href="style.css"', 'src="app.js"'];

/** The page with its version written in. The placeholder and each asset must appear exactly once. */
export function stamp(html, version) {
  if (html.split(PLACEHOLDER).length !== 2) throw new Error(`index.html must contain ${PLACEHOLDER} exactly once`);
  if (!/^[0-9a-f]{40}( \(modified\))?$/.test(version)) throw new Error('The version must be a commit hash');
  let page = html.replace(PLACEHOLDER, version);
  for (const asset of ASSETS) {
    if (page.split(asset).length !== 2) throw new Error(`index.html must contain ${asset} exactly once`);
    page = page.replace(asset, `${asset.slice(0, -1)}?v=${version.slice(0, 12)}"`);
  }
  return page;
}

/** The commit being built, marked if the files differ from it. */
function version() {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  return `${git('rev-parse', 'HEAD')}${git('status', '--porcelain') ? ' (modified)' : ''}`;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  rmSync(`${root}dist`, { recursive: true, force: true });
  mkdirSync(`${root}dist`);
  cpSync(`${root}web/style.css`, `${root}dist/style.css`);
  // Google Search Console's ownership file: it must sit at the root of the site.
  cpSync(`${root}web/googleddf1ad5cb0d76a09.html`, `${root}dist/googleddf1ad5cb0d76a09.html`);
  writeFileSync(`${root}dist/index.html`, stamp(readFileSync(`${root}web/index.html`, 'utf8'), version()));
  await build({
    absWorkingDir: root,
    entryPoints: ['web/src/app.mjs'],
    outfile: 'dist/app.js',
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    // Not minified, so that what is served can be read and compared with a local build.
    minify: false,
    legalComments: 'eof',
    logLevel: 'info',
  });
}
