// The Windows unit launcher is a small .NET Framework console program (unit-launcher.cs). It is compiled once per
// machine with the C# compiler that ships with Windows (the .NET Framework 4 csc.exe), so installing the factory needs no
// native addon and no SDK. The result is cached by the hash of the source, so a changed source builds a new file.
//
// Why a program of its own and not PowerShell: the unit leader is started detached (no console, no dependence on the
// runner's own job), and Windows PowerShell exits at once without running anything when it has no console.
import { execFileHidden as execFile } from "../process-hygiene/hidden-process.ts";
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { OwnedDir } from '../deploy/owned.ts';

const SOURCE = fileURLToPath(new URL('./unit-launcher.cs', import.meta.url));

function cscPath(): string {
  const windir = process.env['windir'] ?? process.env['SystemRoot'] ?? 'C:\\Windows';
  for (const framework of ['Framework64', 'Framework']) {
    const candidate = join(windir, 'Microsoft.NET', framework, 'v4.0.30319', 'csc.exe');
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('the C# compiler of .NET Framework 4 (csc.exe) was not found; the Windows unit launcher cannot be built');
}

function cacheDir(): string {
  const base = process.env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local');
  return join(base, 'reginleif-agent-factory', 'runner');
}

function compile(csc: string, output: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(csc, ['/nologo', '/optimize+', '/target:exe', `/out:${output}`, SOURCE], { windowsHide: true, timeout: 60_000 }, (error, stdout, stderr) => {
      if (error === null) return resolve();
      reject(new Error(`building the unit launcher failed: ${(stdout + stderr).trim() || error.message}`));
    });
  });
}

let building: Promise<string> | null = null;

/** The path of the compiled launcher, built on first use. Concurrent callers and runners share one file. */
export function ensureUnitLauncher(): Promise<string> {
  building ??= build().catch((err) => {
    building = null;
    throw err;
  });
  return building;
}

async function build(): Promise<string> {
  const hash = createHash('sha256').update(await readFile(SOURCE)).digest('hex').slice(0, 16);
  const dir = cacheDir();
  const target = join(dir, `unit-launcher-${hash}.exe`);
  if (existsSync(target)) return target;
  await mkdir(dir, { recursive: true });
  // Built in a private folder of its own and moved into place whole: a runner that starts meanwhile never sees half a file.
  // The compiler is this run's own child, so what it leaves in the folder is this run's; the folder and what stays in it
  // (a failed build) are removed by the identity recorded when it was made.
  const work = await OwnedDir.make(dir, `build-${hash}-`);
  const partial = join(work.path, 'unit-launcher.exe');
  try {
    await compile(cscPath(), partial);
    try {
      await rename(partial, target);
    } catch (err) {
      // Another runner moved its own build into place first (the file is in use, so the rename is refused): use that one.
      if (!existsSync(target)) throw err;
    }
  } finally {
    await work.adoptChildren().then(() => work.remove()).catch(() => undefined);
  }
  return target;
}
