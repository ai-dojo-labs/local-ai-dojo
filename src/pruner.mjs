import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CACHE_ROOT, getConfig } from "./env.mjs";
import { getDirSizeBytes } from "./hardware.mjs";

const execFileAsync = promisify(execFile);

function parseVersionNumber(name) {
  const m = String(name).match(/v(\d+)$/i) || String(name).match(/(\d+)$/);
  return m ? Number(m[1]) : null;
}

async function defaultOllamaRemove(modelTag) {
  const cfg = getConfig();
  await execFileAsync("ollama", ["rm", modelTag], {
    timeout: 15000,
    windowsHide: true,
    env: {
      ...process.env,
      OLLAMA_MODELS: cfg.ollamaModels,
      OLLAMA_HOST: cfg.ollamaHost,
    },
  });
}

function listDirectoriesSortedDesc(rootDir) {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  const entries = fs.readdirSync(rootDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  return entries
    .map((d) => {
      const fullPath = path.join(rootDir, d.name);
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(fullPath).mtimeMs;
      } catch {
        // ignore
      }
      return {
        name: d.name,
        fullPath,
        version: parseVersionNumber(d.name),
        mtimeMs,
      };
    })
    .sort((a, b) => {
      if (a.version !== null && b.version !== null && a.version !== b.version) {
        return b.version - a.version;
      }
      return b.mtimeMs - a.mtimeMs;
    });
}

function findMatchingFiles(dirPath, predicate) {
  if (!fs.existsSync(dirPath)) return [];
  const out = [];
  for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, ent.name);
    if (ent.isFile() && predicate(ent.name, full)) {
      out.push(full);
    }
  }
  return out;
}

function getDefaultProjectSpecs(db) {
  const projects = db ? db.listProjects() : [];
  return projects
    .filter((p) => p.paths?.outputsDir)
    .map((p) => ({
      projectId: p.id,
      outputsDir: p.paths.outputsDir,
      keepLastVersions: p.budgets?.keepLastVersions ?? 2,
      championModel: p.championModel || null,
      ollamaTagForDir: (dirName) => {
        const m = dirName.match(/^(v\d+)$/i);
        return m ? `${p.id}:${m[1]}` : `${p.id}:${dirName}`;
      },
    }));
}

export async function runPrune({
  db = null,
  dryRun = false,
  projectSpecs = null,
  tempDirs = null,
  tempMaxAgeHours = 24,
  activeProjectId = null,
  ollamaRm = defaultOllamaRemove,
} = {}) {
  const specs = projectSpecs || getDefaultProjectSpecs(db);
  const temps = tempDirs || [path.join(CACHE_ROOT, "tmp")];

  const deletedPaths = [];
  const removedOllamaModels = [];
  const keptProtected = [];
  const errors = [];
  let freedBytes = 0;

  const removePath = (targetPath, reason) => {
    if (!fs.existsSync(targetPath)) return;
    const stat = fs.statSync(targetPath);
    const bytes = stat.isDirectory() ? getDirSizeBytes(targetPath) : stat.size;
    freedBytes += bytes;
    deletedPaths.push({ path: targetPath, bytes, reason });
    if (!dryRun) {
      fs.rmSync(targetPath, { recursive: true, force: true });
    }
  };

  for (const spec of specs) {
    const isProjectActive = activeProjectId && activeProjectId === spec.projectId;
    const dirs = listDirectoriesSortedDesc(spec.outputsDir);
    if (dirs.length === 0) continue;

    const keepCount = Math.max(1, Number(spec.keepLastVersions ?? 2));
    const newestName = dirs[0]?.name;
    const championNormalized = String(spec.championModel || "").replace(/:latest$/, "");

    for (let idx = 0; idx < dirs.length; idx += 1) {
      const d = dirs[idx];
      const tag = spec.ollamaTagForDir ? spec.ollamaTagForDir(d.name) : null;
      const isChampion =
        Boolean(championNormalized) &&
        (d.name === championNormalized ||
          tag === spec.championModel ||
          tag === championNormalized ||
          `${spec.projectId}:${d.name}` === championNormalized);
      const isNewest = d.name === newestName;
      const withinKeepWindow = idx < keepCount;

      if (isProjectActive && isNewest) {
        keptProtected.push({ projectId: spec.projectId, dir: d.name, reason: "active_run" });
        continue;
      }

      if (withinKeepWindow || isChampion) {
        keptProtected.push({
          projectId: spec.projectId,
          dir: d.name,
          reason: isChampion ? "champion" : "recent_version",
        });
        // Still clean large leftover intermediate files inside finished kept versions
        const mergedDir = path.join(d.fullPath, "merged");
        if (fs.existsSync(mergedDir)) {
          removePath(mergedDir, "intermediate_merged_weights");
        }
        const f16Files = findMatchingFiles(
          d.fullPath,
          (name) => /-(f16|bf16)\.gguf$/i.test(name)
        );
        for (const f of f16Files) {
          removePath(f, "intermediate_f16_gguf");
        }
        // Remove stale training checkpoints on all except the very newest run
        if (!isNewest) {
          for (const ckpt of ["checkpoints", "dpo_checkpoints"]) {
            const ckptPath = path.join(d.fullPath, ckpt);
            if (fs.existsSync(ckptPath)) {
              removePath(ckptPath, "old_version_checkpoints");
            }
          }
        }
      } else {
        removePath(d.fullPath, "exceeded_keep_last_versions");
        if (tag && !tag.endsWith(":latest")) {
          removedOllamaModels.push(tag);
          if (!dryRun) {
            try {
              await ollamaRm(tag);
            } catch (err) {
              errors.push(`ollama rm ${tag}: ${err?.message || err}`);
            }
          }
        }
      }
    }
  }

  // Clean old temp files
  const cutoffMs = Date.now() - tempMaxAgeHours * 3600 * 1000;
  for (const tmpRoot of temps) {
    if (!tmpRoot || !fs.existsSync(tmpRoot)) continue;
    for (const ent of fs.readdirSync(tmpRoot, { withFileTypes: true })) {
      const full = path.join(tmpRoot, ent.name);
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs < cutoffMs) {
          removePath(full, "expired_temp");
        }
      } catch {
        // ignore
      }
    }
  }

  return {
    dryRun,
    freedBytes,
    freedGb: Number((freedBytes / 1024 ** 3).toFixed(3)),
    deletedCount: deletedPaths.length,
    deletedPaths,
    removedOllamaModels,
    keptProtected,
    errors,
  };
}
