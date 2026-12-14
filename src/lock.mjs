import fs from "node:fs";
import path from "node:path";
import { LOCK_FILE_PATH } from "./env.mjs";

export function isPidAlive(pid) {
  if (!pid || !Number.isInteger(Number(pid)) || Number(pid) <= 0) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (err) {
    // EPERM means process exists but owned by another user; ESRCH means dead
    return err?.code === "EPERM";
  }
}

export function readLock(lockPath = LOCK_FILE_PATH) {
  if (!fs.existsSync(lockPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(lockPath, "utf8"));
  } catch {
    return null;
  }
}

export function cleanupStaleLock(lockPath = LOCK_FILE_PATH, { pidChecker = isPidAlive } = {}) {
  const existing = readLock(lockPath);
  if (!existing) {
    if (fs.existsSync(lockPath)) {
      fs.rmSync(lockPath, { force: true });
      return { cleared: true, reason: "corrupt_lock" };
    }
    return { cleared: false };
  }
  const ownerAlive = existing.daemonPid ? pidChecker(existing.daemonPid) : false;
  const childAlive = existing.childPid ? pidChecker(existing.childPid) : false;
  if (!ownerAlive && !childAlive) {
    fs.rmSync(lockPath, { force: true });
    return { cleared: true, reason: "dead_pids", previous: existing };
  }
  return { cleared: false, lock: existing };
}

export function acquireLock(
  { jobId, projectId, runtime = "windows", childPid = null },
  lockPath = LOCK_FILE_PATH,
  { pidChecker = isPidAlive } = {}
) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  cleanupStaleLock(lockPath, { pidChecker });

  const payload = {
    jobId,
    projectId,
    runtime,
    daemonPid: process.pid,
    childPid,
    acquiredAt: new Date().toISOString(),
  };

  try {
    const fd = fs.openSync(lockPath, "wx");
    try {
      fs.writeFileSync(fd, JSON.stringify(payload, null, 2), "utf8");
    } finally {
      fs.closeSync(fd);
    }
    return { acquired: true, lock: payload };
  } catch (err) {
    if (err?.code === "EEXIST") {
      return { acquired: false, holder: readLock(lockPath) };
    }
    throw err;
  }
}

export function updateLockChildPid(jobId, childPid, lockPath = LOCK_FILE_PATH) {
  const existing = readLock(lockPath);
  if (!existing || existing.jobId !== jobId) return null;
  const next = { ...existing, childPid, updatedAt: new Date().toISOString() };
  fs.writeFileSync(lockPath, JSON.stringify(next, null, 2), "utf8");
  return next;
}

export function releaseLock(jobId = null, lockPath = LOCK_FILE_PATH) {
  const existing = readLock(lockPath);
  if (!existing) {
    if (fs.existsSync(lockPath)) fs.rmSync(lockPath, { force: true });
    return true;
  }
  if (jobId && existing.jobId && existing.jobId !== jobId) {
    return false;
  }
  fs.rmSync(lockPath, { force: true });
  return true;
}
