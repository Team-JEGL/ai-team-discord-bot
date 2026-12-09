import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** True when the module at `importMetaUrl` is the process entry point — also when started through a symlink (e.g. a `current` release link). */
export function isMain(importMetaUrl: string): boolean {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    return fs.realpathSync(path.resolve(arg)) === fs.realpathSync(fileURLToPath(importMetaUrl));
  } catch {
    return false;
  }
}
