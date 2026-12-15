/**
 * Single-router guard. Only one process may change agents at a time: the
 * Paperclip plugin worker, the CLI daemon, or a one-off `cli.js once`.
 * The lock file records the holder's pid; a holder whose process has exited
 * is treated as stale and replaced.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const DEFAULT_LOCK_PATH = path.join(os.homedir(), ".paperclip", "quota-router.lock");

export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return err?.code === "EPERM";
  }
}

async function readHolder(lockPath) {
  try {
    const raw = JSON.parse(await fs.readFile(lockPath, "utf8"));
    return raw && Number.isInteger(raw.pid) ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Take the lock for this process (or confirm we already hold it).
 * Returns { ok: true } or { ok: false, holder: { pid, kind, startedAt } }.
 */
export async function acquireRouterLock({ kind, lockPath = DEFAULT_LOCK_PATH, pid = process.pid, isAlive = processAlive } = {}) {
  const holder = await readHolder(lockPath);
  if (holder && holder.pid !== pid && isAlive(holder.pid)) return { ok: false, holder };
  if (holder?.pid === pid) return { ok: true, holder };
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  const mine = { pid, kind, startedAt: new Date().toISOString() };
  const tmp = `${lockPath}.${pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(mine), "utf8");
  await fs.rename(tmp, lockPath);
  // Re-read: if two processes raced, the last rename wins and the other backs off.
  const after = await readHolder(lockPath);
  return after?.pid === pid ? { ok: true, holder: after } : { ok: false, holder: after };
}

export async function releaseRouterLock({ lockPath = DEFAULT_LOCK_PATH, pid = process.pid } = {}) {
  const holder = await readHolder(lockPath);
  if (holder?.pid === pid) await fs.rm(lockPath, { force: true });
}

export function describeHolder(holder) {
  if (!holder) return "another router";
  const what = holder.kind === "daemon" ? "the CLI daemon" : holder.kind === "plugin" ? "the Paperclip plugin" : `a router (${holder.kind})`;
  return `${what} (pid ${holder.pid}, since ${holder.startedAt ?? "?"})`;
}
