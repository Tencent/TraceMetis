import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

type Patched = 'rm' | 'unlink' | 'rmdir';

// Node binds `rmdir` and `unlink` into its recursive removal when that is first used; load it now
// so it never keeps the patched functions.
await fs.promises.rm(await fs.promises.mkdtemp(join(tmpdir(), 'tracemetis-guard-')), {
  recursive: true,
});

/**
 * Imitates the delete-protection hook of CodeBuddy and WorkBuddy agent shells for paths below
 * `root`: removing anything that exists throws its marker, while removing a missing path with
 * `force` succeeds as before. Patches `node:fs` and `node:fs/promises` the way the hook does, so
 * named ESM imports see it too. Returns the paths whose removal was refused.
 */
export function guardDeletions(root: string): { readonly refused: string[]; restore(): void } {
  const refused: string[] = [];
  const base = resolve(root) + sep;
  const guarded = (path: unknown) => {
    const absolute = resolve(String(path));
    if (!absolute.startsWith(base)) return false;
    try {
      fs.lstatSync(absolute);
    } catch {
      return false;
    }
    refused.push(absolute);
    return true;
  };
  const refusal = (path: unknown) =>
    new Error(
      `[safe-delete][SAFE_DELETE_BULK_CONFIRM_REQUIRED] {"count":50,"threshold":50,"targets":[${JSON.stringify(String(path))}]}`,
    );
  const promises = fs.promises as unknown as Record<Patched, (...args: unknown[]) => unknown>;
  const callbacks = fs as unknown as Record<Patched, (...args: unknown[]) => unknown>;
  const originals = {
    promises: { rm: promises.rm, unlink: promises.unlink, rmdir: promises.rmdir },
    callbacks: { rm: callbacks.rm, unlink: callbacks.unlink, rmdir: callbacks.rmdir },
  };
  for (const name of ['rm', 'unlink', 'rmdir'] as const) {
    const promise = originals.promises[name]!;
    promises[name] = async (path: unknown, ...rest: unknown[]) => {
      if (guarded(path)) throw refusal(path);
      return promise(path, ...rest);
    };
    const callback = originals.callbacks[name]!;
    callbacks[name] = (path: unknown, ...rest: unknown[]) => {
      if (!guarded(path)) return callback(path, ...rest);
      const done = rest.at(-1);
      if (typeof done === 'function') process.nextTick(() => done(refusal(path)));
    };
  }
  syncBuiltinESMExports();
  return {
    refused,
    restore() {
      Object.assign(promises, originals.promises);
      Object.assign(callbacks, originals.callbacks);
      syncBuiltinESMExports();
    },
  };
}
