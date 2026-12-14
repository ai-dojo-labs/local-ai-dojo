import fs from "node:fs";
import path from "node:path";
import { CENTER_ROOT } from "./env.mjs";

export const RESEARCH_DIR = path.join(CENTER_ROOT, "research");
export const DEFAULT_RESEARCH_STATE_PATH = path.join(RESEARCH_DIR, "state.json");

export const DEFAULT_CURATED_PATHS = {
  "chat-assistant": {
    sft: path.join(RESEARCH_DIR, "curated", "chat-assistant", "sft.jsonl"),
    dpo: path.join(RESEARCH_DIR, "curated", "chat-assistant", "dpo.jsonl"),
    quarantineDir: path.join(RESEARCH_DIR, "curated", "chat-assistant", "quarantined"),
  },
  "domain-writer": {
    sft: path.join(RESEARCH_DIR, "curated", "domain-writer", "sft.jsonl"),
    dpo: path.join(RESEARCH_DIR, "curated", "domain-writer", "dpo.jsonl"),
    quarantineDir: path.join(RESEARCH_DIR, "curated", "domain-writer", "quarantined"),
  },
};

/**
 * Distinct research strategies per project.
 * The rotation engine enforces a 3-run cooldown so consecutive days never repeat
 * the same research source, method, or angle.
 */
export const RESEARCH_STRATEGIES = {
  "chat-assistant": [
    {
      id: "relative-iso-time-math",
      name: "Relative Time & ISO-8601 Reminder Math",
      audience: "reminder",
      outputFocus: "sft+dpo",
      tags: ["reminder", "iso_time"],
      method: "Craft tricky natural-language reminder expressions with exact ISO-8601 due_at calculation relative to current local time.",
    },
    {
      id: "multi-action-tool-chaining",
      name: "Multi-Action Turn Chaining",
      audience: "multi_action",
      outputFocus: "sft+dpo",
      tags: ["tool_calling", "multi_action", "json"],
      method: "Create realistic turns combining two intents in one message (completing an existing task while scheduling a follow-up reminder).",
    },
    {
      id: "memory-update-and-abstain",
      name: "Long-Term Memory Update & Honest Abstention",
      audience: "memory",
      outputFocus: "sft+dpo",
      tags: ["memory", "abstain"],
      method: "Build multi-turn memory capture, contradiction replacement, and honest abstention examples where unknown facts are never invented.",
    },
    {
      id: "document-plan-synthesis",
      name: "Long-Document Unpacking & Task Extraction",
      audience: "document",
      outputFocus: "sft+dpo",
      tags: ["document", "summary", "tasks"],
      method: "Craft realistic turns where the user pastes a multi-section plan or meeting notes and asks for a structured summary or extracted tasks.",
    },
    {
      id: "champion-tool-defect-dpo",
      name: "Champion JSON & Format Defect DPO Mining",
      audience: "dpo",
      outputFocus: "dpo",
      tags: ["dpo", "json"],
      method: "Target common tool-calling defects (invalid JSON, natural-language dates instead of ISO-8601, leaked <think> tags, or spurious actions).",
    },
  ],
  "domain-writer": [
    {
      id: "practical-how-to-guides",
      name: "Practical Step-by-Step Domain Guides",
      audience: "endUser",
      outputFocus: "sft+dpo",
      tags: ["guides", "endUser"],
      method: "Research real user pain points and write concise, concrete, zero-fluff guides grounded in verifiable facts.",
    },
    {
      id: "comparison-and-tradeoffs",
      name: "Honest Comparisons & Trade-Off Analyses",
      audience: "b2b",
      outputFocus: "sft+dpo",
      tags: ["comparison", "b2b"],
      method: "Produce balanced technical/business comparisons without hype, invented metrics, or generic AI filler.",
    },
    {
      id: "anti-slop-dpo-mining",
      name: "Anti-Slop & Structure DPO Contrast Mining",
      audience: "dpo",
      outputFocus: "dpo",
      tags: ["dpo", "anti_slop"],
      method: "Mine real champion drafts for filler phrases, weak openings, or schema drift and pair them with crisp corrected rewrites.",
    },
    {
      id: "case-study-synthesis",
      name: "Grounded Case Study Synthesis",
      audience: "b2b",
      outputFocus: "sft",
      tags: ["case_study", "b2b"],
      method: "Turn verified public examples into structured, scannable case studies with concrete takeaways.",
    },
  ],
};

/**
 * Held-out evaluation signatures that curated examples must NEVER duplicate or closely mimic.
 */
export const HELD_OUT_SIGNATURES = {
  "chat-assistant": [
    "Remind me tomorrow at 4pm to call Alex about the contract",
    "My main focus today is finishing the quarterly deck before dinner",
    "Done with #2, staging looks solid",
  ],
  "domain-writer": [
    "How distributed teams cut onboarding time with automated runbooks",
    "Comparing local quantized LLMs against hosted APIs for privacy-first workflows",
  ],
};

const ARABIC_DIACRITICS_RE = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]/g;

export function normalizeText(text) {
  return String(text || "")
    .normalize("NFKC")
    .replace(ARABIC_DIACRITICS_RE, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function tokenize(text) {
  const norm = normalizeText(text);
  if (!norm) return [];
  return norm.split(" ").filter((t) => t.length >= 2);
}

export function buildShingles(tokens, n = 3) {
  const set = new Set();
  if (tokens.length === 0) return set;
  if (tokens.length < n) {
    set.add(tokens.join(" "));
    return set;
  }
  for (let i = 0; i <= tokens.length - n; i += 1) {
    set.add(tokens.slice(i, i + n).join(" "));
  }
  return set;
}

export function jaccardSimilarity(setA, setB) {
  if (!setA.size || !setB.size) return 0;
  let intersection = 0;
  const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  for (const item of small) {
    if (large.has(item)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

export function tokenOverlapSimilarity(textA, textB) {
  const tokA = tokenize(textA);
  const tokB = tokenize(textB);
  const uni = jaccardSimilarity(new Set(tokA), new Set(tokB));
  const tri = jaccardSimilarity(buildShingles(tokA, 3), buildShingles(tokB, 3));
  return Math.max(uni, tri);
}

/**
 * Checks a candidate against held-out eval signatures and existing/prior corpus texts.
 */
export function checkNoveltyAndLeakage({
  projectId,
  topicText,
  bodyText = "",
  existingTopics = [],
  existingBodies = [],
  heldOutList = null,
  topicThreshold = 0.45,
  bodyThreshold = 0.55,
  heldOutThreshold = 0.4,
}) {
  const normTopic = normalizeText(topicText);
  if (!normTopic) {
    return { ok: false, reason: "empty_topic_or_prompt", similarity: 1 };
  }

  const heldOut = heldOutList ?? HELD_OUT_SIGNATURES[projectId] ?? [];
  for (const h of heldOut) {
    const sim = tokenOverlapSimilarity(topicText, h);
    if (sim >= heldOutThreshold) {
      return {
        ok: false,
        reason: "held_out_eval_leakage",
        similarity: Number(sim.toFixed(3)),
        matched: h.slice(0, 100),
      };
    }
  }

  for (const existing of existingTopics) {
    const normEx = normalizeText(existing);
    if (!normEx) continue;
    if (normEx === normTopic) {
      return {
        ok: false,
        reason: "exact_duplicate_topic",
        similarity: 1,
        matched: String(existing).slice(0, 100),
      };
    }
    const sim = tokenOverlapSimilarity(topicText, existing);
    if (sim >= topicThreshold) {
      return {
        ok: false,
        reason: "near_duplicate_topic",
        similarity: Number(sim.toFixed(3)),
        matched: String(existing).slice(0, 100),
      };
    }
  }

  if (bodyText && existingBodies.length > 0) {
    const bodyShingles = buildShingles(tokenize(bodyText), 4);
    for (const exBody of existingBodies) {
      const exShingles = buildShingles(tokenize(exBody), 4);
      const sim = jaccardSimilarity(bodyShingles, exShingles);
      if (sim >= bodyThreshold) {
        return {
          ok: false,
          reason: "near_duplicate_content",
          similarity: Number(sim.toFixed(3)),
          matched: String(exBody).slice(0, 100),
        };
      }
    }
  }

  return { ok: true, reason: null, similarity: 0 };
}

export function createInitialResearchState() {
  const projects = {};
  for (const projectId of Object.keys(RESEARCH_STRATEGIES)) {
    projects[projectId] = {
      strategyHistory: [], // most recent strategyIds (newest last)
      strategyStats: {}, // { [strategyId]: { useCount, lastUsedAt, totalAccepted, totalRejected } }
      topicRegistry: [], // normalized & raw topic fingerprints of curated items
      weakSpots: [], // [{ tag, description, updatedAt }]
      lastReviewedJobId: null,
    };
  }
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    projects,
    batches: [], // { batchId, date, projectId, strategyId, strategyName, status, ... }
    runs: [], // daily run summaries (last 90)
    evidenceCandidatesCount: 0,
  };
}

export function loadResearchState(statePath = DEFAULT_RESEARCH_STATE_PATH) {
  if (!fs.existsSync(statePath)) {
    return createInitialResearchState();
  }
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, "utf8"));
    const base = createInitialResearchState();
    const mergedProjects = { ...base.projects };
    for (const [pid, pdata] of Object.entries(raw.projects || {})) {
      mergedProjects[pid] = {
        ...(base.projects[pid] || {
          strategyHistory: [],
          strategyStats: {},
          topicRegistry: [],
          weakSpots: [],
          lastReviewedJobId: null,
        }),
        ...pdata,
      };
    }
    return {
      ...base,
      ...raw,
      projects: mergedProjects,
      batches: Array.isArray(raw.batches) ? raw.batches : [],
      runs: Array.isArray(raw.runs) ? raw.runs : [],
    };
  } catch {
    return createInitialResearchState();
  }
}

export function saveResearchState(state, statePath = DEFAULT_RESEARCH_STATE_PATH) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const next = {
    ...state,
    updatedAt: new Date().toISOString(),
  };
  const tmpPath = `${statePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), "utf8");
  fs.renameSync(tmpPath, statePath);
  return next;
}

/**
 * Selects the next non-repeating research strategy for a project.
 * Enforces a hard cooldown over the last `cooldownCount` (default 3) strategies
 * so consecutive days never repeat the same method, and prefers strategies that
 * match active eval weak spots while balancing least-recently-used coverage.
 */
export function selectNextStrategy(state, projectId, { cooldownCount = 3 } = {}) {
  const catalog = RESEARCH_STRATEGIES[projectId] || [];
  if (catalog.length === 0) return null;

  const projState = state?.projects?.[projectId] || {
    strategyHistory: [],
    strategyStats: {},
    weakSpots: [],
  };
  const history = Array.isArray(projState.strategyHistory) ? projState.strategyHistory : [];
  const effectiveCooldown = Math.min(cooldownCount, Math.max(0, catalog.length - 1));
  const recentBlocked = new Set(history.slice(-effectiveCooldown));

  const weakTags = new Set(
    (projState.weakSpots || []).flatMap((w) =>
      String(w.tag || w.description || "")
        .toLowerCase()
        .split(/[^a-z0-9_-]+/)
        .filter(Boolean)
    )
  );

  const candidates = catalog.filter((s) => !recentBlocked.has(s.id));
  const pool = candidates.length > 0 ? candidates : catalog;

  const scored = pool.map((s) => {
    const stat = projState.strategyStats?.[s.id] || {};
    const useCount = Number(stat.useCount || 0);
    const lastUsedMs = stat.lastUsedAt ? Date.parse(stat.lastUsedAt) : Number.NEGATIVE_INFINITY;
    const weakMatches = (s.tags || []).filter((t) => weakTags.has(t.toLowerCase())).length;
    return { strategy: s, useCount, lastUsedMs, weakMatches };
  });

  scored.sort((a, b) => {
    // Prioritize strategies that target active weak spots (unless heavily overused vs others)
    if (b.weakMatches !== a.weakMatches && a.useCount - b.useCount <= 1) {
      return b.weakMatches - a.weakMatches;
    }
    // Otherwise rotate strictly by least-used, then oldest-used
    if (a.useCount !== b.useCount) return a.useCount - b.useCount;
    if (a.lastUsedMs !== b.lastUsedMs) return a.lastUsedMs - b.lastUsedMs;
    return 0;
  });

  return {
    selected: scored[0].strategy,
    blockedRecentIds: [...recentBlocked],
    weakSpotMatched: scored[0].weakMatches > 0,
  };
}

export function countJsonlLines(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return 0;
  const content = fs.readFileSync(filePath, "utf8");
  let count = 0;
  for (const line of content.split(/\r?\n/)) {
    if (line.trim()) count += 1;
  }
  return count;
}

export function readJsonl(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const out = [];
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // skip malformed line
    }
  }
  return out;
}

export function appendJsonl(filePath, records) {
  if (!Array.isArray(records) || records.length === 0) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const payload = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
  fs.appendFileSync(filePath, payload, "utf8");
}

export function countMarkdownTableRows(mdPath) {
  if (!mdPath || !fs.existsSync(mdPath)) return 0;
  const lines = fs.readFileSync(mdPath, "utf8").split(/\r?\n/);
  let count = 0;
  for (const line of lines) {
    if (/^\|\s*CAND-[A-Z0-9-]+\s*\|/.test(line.trim())) count += 1;
  }
  return count;
}

export function parseEvidenceCandidates(mdPath) {
  if (!mdPath || !fs.existsSync(mdPath)) return [];
  const lines = fs.readFileSync(mdPath, "utf8").split(/\r?\n/);
  const rows = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!/^\|\s*CAND-[A-Z0-9-]+\s*\|/.test(trimmed)) continue;
    const cols = trimmed
      .slice(1, -1)
      .split("|")
      .map((c) => c.trim());
    if (cols.length >= 6) {
      rows.push({
        id: cols[0],
        date: cols[1],
        source: cols[2],
        doiOrPmid: cols[3],
        typeCertainty: cols[4],
        finding: cols[5],
        appliesTo: cols[6] || "",
        status: cols[7] || "pending_review",
      });
    }
  }
  return rows;
}

/**
 * Records a completed daily curation batch and advances the strategy rotation state.
 */
export function recordCuratedBatch(state, batch) {
  const pid = batch.projectId;
  if (!state.projects[pid]) {
    state.projects[pid] = {
      strategyHistory: [],
      strategyStats: {},
      topicRegistry: [],
      weakSpots: [],
      lastReviewedJobId: null,
    };
  }
  const proj = state.projects[pid];
  const nowIso = batch.createdAt || new Date().toISOString();

  // Advance strategy rotation history even if 0 accepted (so tomorrow still uses a fresh method!)
  if (batch.strategyId) {
    proj.strategyHistory.push(batch.strategyId);
    if (proj.strategyHistory.length > 40) {
      proj.strategyHistory = proj.strategyHistory.slice(-40);
    }
    const prev = proj.strategyStats[batch.strategyId] || {
      useCount: 0,
      lastUsedAt: null,
      totalAccepted: 0,
      totalRejected: 0,
    };
    proj.strategyStats[batch.strategyId] = {
      useCount: prev.useCount + 1,
      lastUsedAt: nowIso,
      totalAccepted: prev.totalAccepted + Number(batch.sftAdded || 0) + Number(batch.dpoAdded || 0),
      totalRejected: prev.totalRejected + Number(batch.rejectedCount || 0),
    };
  }

  if (Array.isArray(batch.acceptedTopics)) {
    for (const topic of batch.acceptedTopics) {
      if (topic && !proj.topicRegistry.includes(topic)) {
        proj.topicRegistry.push(topic);
      }
    }
    if (proj.topicRegistry.length > 500) {
      proj.topicRegistry = proj.topicRegistry.slice(-500);
    }
  }

  const entry = {
    batchId: batch.batchId,
    date: batch.date || nowIso.slice(0, 10),
    createdAt: nowIso,
    projectId: pid,
    strategyId: batch.strategyId || "custom",
    strategyName: batch.strategyName || batch.strategyId || "Custom",
    status: batch.status || "active",
    sftAdded: Number(batch.sftAdded || 0),
    dpoAdded: Number(batch.dpoAdded || 0),
    candidatesEvaluated: Number(batch.candidatesEvaluated || 0),
    rejectedCount: Number(batch.rejectedCount || 0),
    duplicateCount: Number(batch.duplicateCount || 0),
    championProbeStats: batch.championProbeStats || null,
    sources: Array.isArray(batch.sources) ? batch.sources.slice(0, 15) : [],
    notes: batch.notes || null,
    evaluatedByJobId: null,
    evalDeltaSummary: null,
    quarantineReason: null,
  };

  state.batches.unshift(entry);
  if (state.batches.length > 300) {
    state.batches = state.batches.slice(0, 300);
  }
  return entry;
}

/**
 * Physically moves every record belonging to `batchId` out of active curated JSONL
 * files into the project's `quarantined/` directory and updates state.json.
 */
export function quarantineBatch({
  batchId,
  reason = "Quarantined after benchmark regression",
  statePath = DEFAULT_RESEARCH_STATE_PATH,
  curatedPaths = DEFAULT_CURATED_PATHS,
}) {
  const state = loadResearchState(statePath);
  const batch = state.batches.find((b) => b.batchId === batchId);
  if (!batch) {
    return { ok: false, error: `Unknown batchId: ${batchId}` };
  }
  const paths = curatedPaths[batch.projectId];
  if (!paths) {
    return { ok: false, error: `No curated paths configured for ${batch.projectId}` };
  }

  const moved = { sft: 0, dpo: 0, files: [] };
  fs.mkdirSync(paths.quarantineDir, { recursive: true });

  for (const kind of ["sft", "dpo"]) {
    const activePath = paths[kind];
    if (!activePath || !fs.existsSync(activePath)) continue;
    const rows = readJsonl(activePath);
    const keep = [];
    const removed = [];
    for (const row of rows) {
      const rowBatch = row.batchId || row.meta?.batchId || null;
      if (rowBatch === batchId) {
        removed.push(row);
      } else {
        keep.push(row);
      }
    }
    if (removed.length > 0) {
      const qFile = path.join(paths.quarantineDir, `${batchId}.${kind}.jsonl`);
      appendJsonl(qFile, removed);
      const tmp = `${activePath}.tmp.${process.pid}`;
      fs.writeFileSync(
        tmp,
        keep.map((r) => JSON.stringify(r)).join("\n") + (keep.length ? "\n" : ""),
        "utf8"
      );
      fs.renameSync(tmp, activePath);
      moved[kind] = removed.length;
      moved.files.push(qFile);
    }
  }

  batch.status = "quarantined";
  batch.quarantineReason = reason;
  batch.quarantinedAt = new Date().toISOString();
  saveResearchState(state, statePath);

  return { ok: true, batch, moved };
}

export function markBatchStatus({
  batchId,
  status,
  evaluatedByJobId = null,
  evalDeltaSummary = null,
  reason = null,
  statePath = DEFAULT_RESEARCH_STATE_PATH,
  curatedPaths = DEFAULT_CURATED_PATHS,
}) {
  if (status === "quarantined") {
    return quarantineBatch({
      batchId,
      reason: reason || evalDeltaSummary || "Quarantined by benchmark review",
      statePath,
      curatedPaths,
    });
  }
  const state = loadResearchState(statePath);
  const batch = state.batches.find((b) => b.batchId === batchId);
  if (!batch) {
    return { ok: false, error: `Unknown batchId: ${batchId}` };
  }
  batch.status = status;
  if (evaluatedByJobId) batch.evaluatedByJobId = evaluatedByJobId;
  if (evalDeltaSummary) batch.evalDeltaSummary = evalDeltaSummary;
  batch.reviewedAt = new Date().toISOString();
  saveResearchState(state, statePath);
  return { ok: true, batch };
}

export function setProjectWeakSpots({
  projectId,
  weakSpots,
  lastReviewedJobId = null,
  statePath = DEFAULT_RESEARCH_STATE_PATH,
}) {
  const state = loadResearchState(statePath);
  if (!state.projects[projectId]) {
    return { ok: false, error: `Unknown projectId: ${projectId}` };
  }
  const nowIso = new Date().toISOString();
  state.projects[projectId].weakSpots = (Array.isArray(weakSpots) ? weakSpots : []).map((w) =>
    typeof w === "string"
      ? { tag: w, description: w, updatedAt: nowIso }
      : { tag: w.tag || "general", description: w.description || w.tag || "", updatedAt: nowIso }
  );
  if (lastReviewedJobId) {
    state.projects[projectId].lastReviewedJobId = lastReviewedJobId;
  }
  saveResearchState(state, statePath);
  return { ok: true, project: state.projects[projectId] };
}

export function getResearchSummary({
  statePath = DEFAULT_RESEARCH_STATE_PATH,
  curatedPaths = DEFAULT_CURATED_PATHS,
} = {}) {
  const state = loadResearchState(statePath);
  const byProject = {};

  for (const projectId of Object.keys(RESEARCH_STRATEGIES)) {
    const paths = curatedPaths[projectId] || {};
    const projBatches = state.batches.filter((b) => b.projectId === projectId);
    const nextPlan = selectNextStrategy(state, projectId);
    const projState = state.projects[projectId] || {};
    byProject[projectId] = {
      projectId,
      activeCuratedSft: countJsonlLines(paths.sft),
      activeCuratedDpo: countJsonlLines(paths.dpo),
      totalBatches: projBatches.length,
      activeBatches: projBatches.filter((b) => b.status === "active").length,
      verifiedBatches: projBatches.filter((b) => b.status === "verified_helpful").length,
      quarantinedBatches: projBatches.filter((b) => b.status === "quarantined").length,
      lastBatchAt: projBatches[0]?.createdAt || null,
      lastStrategyUsed: projBatches[0]?.strategyName || null,
      nextStrategy: nextPlan?.selected
        ? {
            id: nextPlan.selected.id,
            name: nextPlan.selected.name,
            outputFocus: nextPlan.selected.outputFocus,
          }
        : null,
      weakSpots: projState.weakSpots || [],
      lastReviewedJobId: projState.lastReviewedJobId || null,
    };
  }

  const evidenceCandidates = parseEvidenceCandidates(
    Object.values(curatedPaths).find((c) => c?.evidenceCandidates)?.evidenceCandidates
  );

  return {
    updatedAt: state.updatedAt,
    projects: byProject,
    recentBatches: state.batches.slice(0, 40),
    recentRuns: state.runs.slice(0, 20),
    evidenceCandidates,
    pendingEvidenceCount: evidenceCandidates.filter((e) => e.status === "pending_review").length,
  };
}
