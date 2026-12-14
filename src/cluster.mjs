// Cluster view: which tailnet machines are connected and the combined resources of the online ones.
// Sources: `tailscale status --json` (presence), the local hardware snapshot (desktop) and a key-based
// SSH probe (Linux nodes). Probing runs in the background and is cached so /api calls never block on SSH.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CENTER_ROOT } from "./env.mjs";
import { getHardwareSnapshot } from "./hardware.mjs";

const execFileAsync = promisify(execFile);
const CLUSTER_CONFIG = path.join(CENTER_ROOT, "config", "cluster.json");
const TAILSCALE_CANDIDATES = ["tailscale", "C:\\Program Files\\Tailscale\\tailscale.exe"];
const REFRESH_MS = 60_000;

const GB = 1024 ** 3;
const round1 = (n) => (n == null || Number.isNaN(n) ? null : Math.round(n * 10) / 10);

export function loadClusterConfig(file = CLUSTER_CONFIG) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")).nodes || [];
  } catch {
    return [];
  }
}

async function runTailscaleStatus() {
  for (const bin of TAILSCALE_CANDIDATES) {
    try {
      const { stdout } = await execFileAsync(bin, ["status", "--json"], { timeout: 8000, windowsHide: true, maxBuffer: 8 << 20 });
      return JSON.parse(stdout);
    } catch {
      // try next candidate
    }
  }
  return null;
}

const shortName = (p) => String(p?.DNSName || p?.HostName || "").split(".")[0].toLowerCase();

export function parseTailscale(json) {
  if (!json) return [];
  const toNode = (p, self) => ({
    name: shortName(p),
    hostName: p.HostName,
    os: p.OS,
    ip: (p.TailscaleIPs || [])[0] || null,
    online: self ? true : Boolean(p.Online),
    self,
    lastSeen: p.LastSeen && !String(p.LastSeen).startsWith("0001") ? p.LastSeen : null,
  });
  return [toNode(json.Self || {}, true), ...Object.values(json.Peer || {}).map((p) => toNode(p, false))];
}

// Output order of the remote probe script below.
const SSH_PROBE = [
  "nproc",
  "grep -m1 'model name' /proc/cpuinfo | cut -d: -f2",
  "free -b | awk '/Mem:/{print $2, $7}'",
  "df -B1 --output=size,avail STORAGE | tail -1",
  "cut -d' ' -f1 /proc/loadavg",
  "cut -d' ' -f1 /proc/uptime",
  "(docker ps -q 2>/dev/null | wc -l) || echo 0",
].join("; echo '@@'; ");

export function parseSshProbe(stdout) {
  const parts = String(stdout).split("@@").map((s) => s.trim());
  const [threads, cpuModel, mem, disk, load1, uptime, containers] = parts;
  const [memTotal, memAvail] = (mem || "").split(/\s+/).map(Number);
  const [diskSize, diskAvail] = (disk || "").split(/\s+/).map(Number);
  const nThreads = Number(threads) || null;
  return {
    cpu: { model: (cpuModel || "").trim() || null, threads: nThreads, loadPct: nThreads ? round1((100 * Number(load1)) / nThreads) : null },
    ram: memTotal ? { totalGb: round1(memTotal / GB), usedGb: round1((memTotal - memAvail) / GB) } : null,
    gpus: [],
    storage: diskSize ? [{ name: "Storage", totalGb: round1(diskSize / GB), freeGb: round1(diskAvail / GB) }] : [],
    uptimeHours: round1(Number(uptime) / 3600),
    containers: Number(containers) || 0,
  };
}

async function probeSsh(node) {
  const script = SSH_PROBE.replace("STORAGE", node.storagePath || "/");
  const { stdout } = await execFileAsync(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=6", "-o", "StrictHostKeyChecking=accept-new", `${node.ssh.user}@${node.ssh.host}`, script],
    { timeout: 15_000, windowsHide: true }
  );
  return parseSshProbe(stdout);
}

let lastCpuSample = null;
function localCpuLoadPct() {
  const cpus = os.cpus();
  const tot = cpus.reduce(
    (a, c) => {
      const t = Object.values(c.times).reduce((s, v) => s + v, 0);
      return { idle: a.idle + c.times.idle, total: a.total + t };
    },
    { idle: 0, total: 0 }
  );
  const prev = lastCpuSample;
  lastCpuSample = tot;
  if (!prev || tot.total === prev.total) return null;
  return round1(100 * (1 - (tot.idle - prev.idle) / (tot.total - prev.total)));
}

async function probeLocal() {
  const hw = await getHardwareSnapshot();
  const cpus = os.cpus();
  return {
    cpu: { model: cpus[0]?.model?.trim() || null, threads: cpus.length, loadPct: localCpuLoadPct() },
    ram: { totalGb: round1(hw.ram.totalGb), usedGb: round1(hw.ram.usedGb) },
    gpus: (hw.gpus || []).map((g) => ({
      name: g.name,
      totalGb: round1((g.memoryTotalMb ?? g.memoryTotalMiB ?? 0) / 1024),
      usedGb: round1((g.memoryUsedMb ?? g.memoryUsedMiB ?? 0) / 1024),
      utilizationPct: g.utilizationPct ?? null,
      temperatureC: g.temperatureC ?? null,
    })),
    storage: Object.entries(hw.disks || {})
      .filter(([, d]) => d?.ok !== false && d?.totalGb)
      .map(([k, d]) => ({ name: `${k.toUpperCase()}:`, totalGb: round1(d.totalGb), freeGb: round1(d.freeGb) })),
    uptimeHours: round1(os.uptime() / 3600),
  };
}

function sum(list, pick) {
  return round1(list.reduce((s, x) => s + (Number(pick(x)) || 0), 0));
}

export function buildClusterView(peers, configNodes, probes, now = new Date()) {
  const byName = new Map(peers.map((p) => [p.name, p]));
  const nodes = [];
  const seen = new Set();
  for (const cfg of configNodes) {
    const ts = byName.get(cfg.match.toLowerCase()) || null;
    seen.add(cfg.match.toLowerCase());
    const probe = probes[cfg.match] || null;
    nodes.push({
      id: cfg.match,
      label: cfg.label,
      kind: cfg.kind || "compute",
      role: cfg.role || "",
      os: ts?.os || null,
      ip: ts?.ip || null,
      online: Boolean(ts?.online),
      onTailnet: Boolean(ts),
      lastSeen: ts?.lastSeen || null,
      probeMode: cfg.probe || "none",
      resources: ts?.online && probe?.ok ? probe.data : null,
      probeError: ts?.online && probe && !probe.ok ? probe.error : null,
      probedAt: probe?.at || null,
    });
  }
  // Machines that joined the tailnet but are not described in config yet.
  for (const p of peers) {
    if (seen.has(p.name)) continue;
    nodes.push({
      id: p.name, label: p.hostName || p.name, kind: /ios|android/i.test(p.os || "") ? "client" : "compute",
      role: "New on the tailnet (not configured)", os: p.os, ip: p.ip, online: p.online, onTailnet: true,
      lastSeen: p.lastSeen, probeMode: "none", resources: null, probeError: null, probedAt: null,
    });
  }

  const compute = nodes.filter((n) => n.kind === "compute");
  const live = compute.filter((n) => n.online && n.resources);
  const res = live.map((n) => n.resources);
  const gpus = res.flatMap((r) => r.gpus || []);
  const storage = res.flatMap((r) => r.storage || []);
  const totals = {
    onlineCompute: compute.filter((n) => n.online).length,
    totalCompute: compute.length,
    reporting: live.length,
    unknownOnline: compute.filter((n) => n.online && !n.resources).map((n) => n.label),
    cpuThreads: res.reduce((s, r) => s + (r.cpu?.threads || 0), 0),
    ram: { totalGb: sum(res, (r) => r.ram?.totalGb), usedGb: sum(res, (r) => r.ram?.usedGb) },
    gpu: { count: gpus.length, totalGb: sum(gpus, (g) => g.totalGb), usedGb: sum(gpus, (g) => g.usedGb) },
    storage: { totalGb: sum(storage, (s) => s.totalGb), freeGb: sum(storage, (s) => s.freeGb) },
  };
  return { ok: true, generatedAt: now.toISOString(), totals, nodes };
}

// ------------------------------------------------------------------ background cache
let cache = null;
let inflight = null;
const probeCache = {};

export async function refreshCluster() {
  if (inflight) return inflight;
  inflight = (async () => {
    const cfg = loadClusterConfig();
    const peers = parseTailscale(await runTailscaleStatus());
    const online = new Set(peers.filter((p) => p.online).map((p) => p.name));
    await Promise.all(
      cfg
        .filter((n) => n.probe && n.probe !== "none" && online.has(n.match.toLowerCase()))
        .map(async (n) => {
          try {
            const data = n.probe === "local" ? await probeLocal() : await probeSsh(n);
            probeCache[n.match] = { ok: true, data, at: new Date().toISOString() };
          } catch (err) {
            probeCache[n.match] = { ok: false, error: String(err?.message || err).split("\n")[0].slice(0, 200), at: new Date().toISOString() };
          }
        })
    );
    cache = peers.length
      ? buildClusterView(peers, cfg, probeCache)
      : { ok: false, error: "tailscale status unavailable", generatedAt: new Date().toISOString(), totals: null, nodes: [] };
    return cache;
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

export async function getCluster({ maxAgeMs = 30_000 } = {}) {
  const age = cache ? Date.now() - Date.parse(cache.generatedAt) : Infinity;
  if (!cache) return refreshCluster();
  if (age > maxAgeMs) refreshCluster().catch(() => {});
  return cache;
}

export function getClusterSummary() {
  if (!cache?.totals) return null;
  const t = cache.totals;
  return { onlineCompute: t.onlineCompute, totalCompute: t.totalCompute, generatedAt: cache.generatedAt };
}

export function startClusterMonitor() {
  refreshCluster().catch(() => {});
  const timer = setInterval(() => refreshCluster().catch(() => {}), REFRESH_MS);
  timer.unref?.();
  return timer;
}
