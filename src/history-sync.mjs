import fs from "node:fs";

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Imports historical runs & benchmarks from each project's configured `paths.historyFile` (train-history.json).
 */
export function syncHistoryFromProjects(db) {
  const imported = { jobs: 0, benchmarks: 0 };

  for (const proj of db.listProjects()) {
    const historyPath = proj?.paths?.historyFile;
    const hist = readJsonSafe(historyPath);
    if (!hist || !Array.isArray(hist.runs)) continue;

    for (const run of hist.runs) {
      const version = Number(run.version || 0);
      const jobId = `hist_${proj.id}_v${version}`;
      const existedJob = db.getJob(jobId);
      const trainedAt = run.trainedAt || new Date().toISOString();

      db.upsertHistoricalJob({
        id: jobId,
        projectId: proj.id,
        mode: "train",
        status: "succeeded",
        triggerSource: "history_import",
        stage: "complete",
        summary: run,
        createdAt: trainedAt,
        startedAt: trainedAt,
        finishedAt: trainedAt,
      });
      if (!existedJob) imported.jobs += 1;

      for (const item of [
        { role: "challenger", data: run.challengerEval },
        { role: "champion", data: run.championEval },
      ]) {
        if (!item.data?.model) continue;
        if (
          !db.benchmarkExists({
            jobId,
            projectId: proj.id,
            modelName: item.data.model,
            role: item.role,
            createdAt: trainedAt,
          })
        ) {
          db.insertBenchmark({
            jobId,
            projectId: proj.id,
            version,
            modelName: item.data.model,
            championBefore: run.championBefore || null,
            role: item.role,
            primaryScore: Number(item.data.avgScore ?? item.data.primaryScore ?? 0),
            passed: item.role === "challenger" ? Number(item.data.avgScore ?? 0) >= 75 : true,
            promoted: item.role === "challenger" ? Boolean(run.promoted) : false,
            metrics: item.data,
            createdAt: trainedAt,
          });
          imported.benchmarks += 1;
        }
      }
    }

    if (hist.champion && !proj.championModel) {
      db.updateProject(proj.id, { championModel: hist.champion });
    }
  }

  return imported;
}
