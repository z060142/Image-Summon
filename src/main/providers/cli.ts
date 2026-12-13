import { ChildProcessWithoutNullStreams, execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Shared helpers for generators that drive a local agent CLI (codex, agy). */

export const IMG_RE = /\.(png|jpe?g|webp)$/i;

const isFile = (p: string) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

/**
 * Find an executable: explicit path → extra candidates → `<name>.exe` / `<name>.cmd` / `<name>` on PATH.
 * Returns null when an explicit path is set but missing (so the UI can say so instead of silently falling back).
 */
export function findExecutable(configured: string, names: string[], extra: string[] = []): string | null {
  const c = configured.trim();
  if (c) return fs.existsSync(c) ? c : null;
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd'] : [''];
  const candidates = [...extra];
  for (const ext of exts) for (const name of names) for (const dir of dirs) candidates.push(path.join(dir, name + ext));
  return candidates.find(isFile) ?? null;
}

/**
 * Spawn a CLI. `.cmd`/`.bat` shims need a shell on Windows, so only pass paths and flags as arguments there —
 * never user text (send that through stdin or a file instead).
 */
export function spawnCli(exe: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): ChildProcessWithoutNullStreams {
  const base = { cwd: opts.cwd, env: opts.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'] };
  if (isShellShim(exe)) {
    const quoted = [exe, ...args].map((a) => `"${a.replace(/"/g, '""')}"`).join(' ');
    return spawn(quoted, { ...base, shell: true });
  }
  return spawn(exe, args, base);
}

export function isShellShim(exe: string) {
  return /\.(cmd|bat)$/i.test(exe);
}

/** Kill a process and its children (codex / agy start helper processes). */
export function killTree(child?: { pid?: number; kill?: (s?: NodeJS.Signals) => boolean }) {
  const pid = child?.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    try { execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {}); } catch { /* ignore */ }
  } else {
    try { child?.kill?.('SIGTERM'); } catch { /* ignore */ }
  }
}

/** Run a short CLI command (status / version checks), capturing stdout+stderr. */
export function runQuick(exe: string, args: string[], timeoutMs = 15_000): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try { child = spawnCli(exe, args); } catch (e) { resolve({ code: null, out: String(e) }); return; }
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.stdin.end();
    const t = setTimeout(() => killTree(child), timeoutMs);
    child.on('close', (code) => { clearTimeout(t); resolve({ code, out: out.trim() }); });
    child.on('error', (e) => { clearTimeout(t); resolve({ code: null, out: String(e) }); });
  });
}

/** Image files under `dir` (up to `maxDepth` levels) modified at or after `since`, oldest first. */
export function listImagesSince(dir: string, since: number, maxDepth = 3, filter: (p: string) => boolean = () => true): string[] {
  const out: { p: string; t: number }[] = [];
  const walk = (d: string, depth: number) => {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory() && depth < maxDepth) walk(p, depth + 1);
      else if (e.isFile() && IMG_RE.test(e.name) && filter(p)) {
        try { const t = fs.statSync(p).mtimeMs; if (t >= since) out.push({ p, t }); } catch { /* ignore */ }
      }
    }
  };
  walk(dir, 0);
  return out.sort((a, b) => a.t - b.t).map((x) => x.p);
}

/** Absolute image paths mentioned in free text (Windows drive paths and POSIX paths). */
export function imagePathsInText(text: string): string[] {
  const re = /(?:[A-Za-z]:[\\/]|\/)[^"'`\s<>|*?]*?\.(?:png|jpe?g|webp)\b/gi;
  return [...new Set([...text.matchAll(re)].map((m) => m[0].replace(/\\\\/g, '\\')))];
}

/** Split a user-entered argument string, honouring double quotes. */
export function splitArgs(s: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2]);
  return out;
}
