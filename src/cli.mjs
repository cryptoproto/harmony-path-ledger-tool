// Small helpers shared by the command-line scripts.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** True when the module with this `import.meta.url` is the script being run, not imported. */
export const isMain = (moduleUrl) => Boolean(process.argv[1])
  && realpathSync(process.argv[1]) === fileURLToPath(moduleUrl);

export const hex = (n) => `0x${n.toString(16)}`;
