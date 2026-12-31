/**
 * Where a folder's live process listens: a socket named after the folder and
 * after the version of Vena's own code, in a directory only this user can use.
 */
import { lstatSync, mkdirSync, readdirSync, realpathSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const CODE = join(import.meta.dir, "..");

/** Changes when Vena's own code does, so an old process never answers for new code. */
function codeVersion(): string {
  let newest = 0;
  for (const file of readdirSync(CODE, { recursive: true }) as string[]) {
    if (file.endsWith(".ts")) newest = Math.max(newest, statSync(join(CODE, file)).mtimeMs);
  }
  return `${CODE} ${newest}`;
}

/** The folder by its real path, so every way of naming it meets in one process. */
export const realFolder = (dir: string): string => realpathSync(dir);

export function socketFor(folder: string): string {
  const uid = process.getuid?.() ?? 0;
  const home = join(tmpdir(), `vena-live-${uid}`);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  // The temp folder can be shared, so make sure nobody else made this first:
  // whoever owns it could answer in Vena's place.
  const made = lstatSync(home);
  if (!made.isDirectory() || (process.getuid && (made.uid !== uid || (made.mode & 0o077) !== 0))) {
    throw new Error(`${home} is not a private folder of yours; remove it and try again`);
  }
  // Short on purpose: a socket's path can't be longer than about 100 characters.
  return join(home, `${Bun.hash(`${folder}\n${codeVersion()}`).toString(16)}.sock`);
}
