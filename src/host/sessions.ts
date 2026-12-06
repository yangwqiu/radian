/**
 * G1: list pi sessions for a workspace.
 * Storage: ~/.pi/agent/sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl
 * (override: PI_CODING_AGENT_SESSION_DIR). Directory names are cwd-encoded, but
 * the first JSONL line is a session header carrying the exact `cwd` — we match on
 * that instead of reverse-engineering the encoding (version-drift safe).
 * L2: async IO + short TTL cache so the picker never blocks the extension host.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface SessionInfo {
  path: string;
  id: string;
  name?: string;
  snippet: string;
  mtime: number;
  userMessages: number;
}

export function sessionRoot(env: NodeJS.ProcessEnv = process.env, homedir: string = os.homedir()): string {
  return env.PI_CODING_AGENT_SESSION_DIR || path.join(homedir, ".pi", "agent", "sessions");
}

function normalizeCwd(p: string): string {
  const unified = p.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? unified.toLowerCase() : unified;
}

interface Inspected {
  id: string;
  cwd: string;
  name?: string;
  snippet: string;
  userMessages: number;
}

/** Read header + scan for name/first user text without loading whole sessions. */
async function inspect(file: string): Promise<Inspected | undefined> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(file, "r");
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    const text = buf.slice(0, bytesRead).toString("utf8");
    const lines = text.split("\n");
    let header: { type?: string; id?: string; cwd?: string } | undefined;
    let name: string | undefined;
    let snippet = "";
    let userMessages = 0;
    for (const line of lines) {
      if (!line.trim()) continue;
      let rec: Record<string, unknown>;
      try {
        rec = JSON.parse(line);
      } catch {
        continue; // partial last line within the 64K window
      }
      if (rec.type === "session" && !header) header = rec as { type?: string; id?: string; cwd?: string };
      else if (rec.type === "session_info" && typeof rec.name === "string") name = rec.name;
      else if (rec.type === "message") {
        const msg = rec.message as { role?: string; content?: unknown } | undefined;
        if (msg?.role === "user") {
          userMessages++;
          if (!snippet && Array.isArray(msg.content)) {
            const tb = (msg.content as { type?: string; text?: string }[]).find((b) => b.type === "text");
            if (tb?.text) snippet = tb.text.replace(/\s+/g, " ").slice(0, 80);
          }
        }
      }
    }
    if (!header?.id || !header.cwd) return undefined;
    return { id: header.id, cwd: header.cwd, name, snippet, userMessages };
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

const CACHE_TTL_MS = 10000;
const cache = new Map<string, { at: number; entries: (Inspected & { path: string; mtime: number })[] }>();

/** N4: drop cached listing after mutations (delete) so the picker stays truthful. */
export function invalidateSessions(root?: string): void {
  if (root === undefined) cache.clear();
  else cache.delete(root);
}

/** Pinned sessions (workspace-level), stored beside the permission config. */
export function readPins(file: string): string[] {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(raw) ? raw.filter((p) => typeof p === "string") : [];
  } catch {
    return [];
  }
}

export function togglePin(file: string, sessionPath: string): string[] {
  const pins = readPins(file);
  const next = pins.includes(sessionPath) ? pins.filter((p) => p !== sessionPath) : [...pins, sessionPath];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + "\n", "utf8");
  return next;
}

export async function listSessions(cwd: string, root = sessionRoot()): Promise<SessionInfo[]> {
  const target = normalizeCwd(cwd);
  const now = Date.now();
  let entries = cache.get(root);
  if (!entries || now - entries.at > CACHE_TTL_MS) {
    const collected: (Inspected & { path: string; mtime: number })[] = [];
    let dirs: string[];
    try {
      dirs = await fs.promises.readdir(root);
    } catch {
      dirs = [];
    }
    for (const dir of dirs) {
      const dirPath = path.join(root, dir);
      let files: string[];
      try {
        files = await fs.promises.readdir(dirPath);
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.endsWith(".jsonl")) continue;
        const file = path.join(dirPath, f);
        const info = await inspect(file);
        if (!info) continue;
        const stat = await fs.promises.stat(file).catch(() => undefined);
        collected.push({ ...info, path: file, mtime: stat?.mtimeMs ?? 0 });
      }
    }
    entries = { at: now, entries: collected };
    cache.set(root, entries);
  }
  return entries.entries
    .filter((e) => normalizeCwd(e.cwd) === target)
    .map(({ cwd: _cwd, ...rest }) => rest)
    .sort((a, b) => b.mtime - a.mtime);
}