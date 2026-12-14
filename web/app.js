const STAGE_ORDER = ["preflight", "export", "signal_gate", "train", "merge_quantize", "eval", "promote", "complete"];
const DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// Default character personas for sample projects (override or extend per project)
const CHARACTERS = {
  "chat-assistant": {
    name: "Atlas",
    role: "Tool-Calling Assistant",
    avatar: "/assets/dojo-mascot.jpg",
    theme: "theme-focus",
    burst: ["🧭", "⏳", "💚", "✨"],
    quips: [
      "Strict JSON tool-calling & long-term memory locked in! 🧭",
      "Ready for a fresh SFT + DPO training run! ✨",
      "Fast local inference — 100% private on your GPU! 💚",
    ],
    trainingQuip: "Sharpening tool-calling & memory precision on the training GPU! ⏳",
    queuedQuip: "Warming up in the queue — up next! 🧭",
  },
  "domain-writer": {
    name: "Quill",
    role: "Domain Specialist Writer",
    avatar: "/assets/dojo-mascot.jpg",
    theme: "theme-writer",
    burst: ["✨", "🖋️", "⚡", "★"],
    quips: [
      "High-signal drafts, zero AI slop! 🖋️",
      "Structured JSON output verified on every eval! ✨",
      "Ready to sharpen the next checkpoint! ⚡",
    ],
    trainingQuip: "Fine-tuning domain writing quality on the training GPU! ⚡",
    queuedQuip: "Sharpening the pen — next in line!",
  },
};

const VOLT_QUIPS = [
  "Welcome to Local AI Dojo! Ready to train & evaluate local LLMs ⚡",
  "Fair-queued GPU training + live Ollama serving — teamwork! ✨",
  "Tap any fighter card to inspect runs or launch a dry run! ★",
  "Check System Health for live GPU thermals & cleanup tools 💫",
];

const state = {
  status: null,
  jobs: [],
  benchmarksData: null,
  research: null,
  notifications: [],
  storage: null,
  liveLogs: [],
  activeLogJobId: null,
  openMoreCards: new Set(),
  customSpeech: {}, // temporary quips when tapped
  bmSeries: null,
  bmChartWidth: 0,
};

const $ = (sel) => document.querySelector(sel);

function charFor(projectId) {
  return (
    CHARACTERS[projectId] || {
      name: projectId,
      role: "AI Fighter",
      avatar: "/assets/dojo-mascot.jpg",
      theme: "theme-outreach",
      burst: ["✨", "★", "⚡"],
      quips: ["Ready to train! ✨"],
      trainingQuip: "Powering up! ⚡",
      queuedQuip: "Waiting in line! ★",
    }
  );
}

function esc(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtShortDate(iso) {
  if (!iso) return "—";
  try {
    const d = new Date(iso);
    return d.toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

function showToast(msg) {
  const el = $("#toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add("hidden"), 2600);
}

function spawnBurst(originEl, icons = ["✨", "★", "⚡", "💖"]) {
  if (!originEl || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const rect = originEl.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  for (let i = 0; i < 6; i += 1) {
    const span = document.createElement("span");
    span.className = "burst-particle";
    span.textContent = icons[i % icons.length];
    const angle = (Math.PI * 2 * i) / 6 + (Math.random() * 0.4 - 0.2);
    const dist = 42 + Math.random() * 34;
    span.style.left = `${cx}px`;
    span.style.top = `${cy}px`;
    span.style.setProperty("--dx", `${Math.round(Math.cos(angle) * dist)}px`);
    span.style.setProperty("--dy", `${Math.round(Math.sin(angle) * dist - 14)}px`);
    span.style.setProperty("--rot", `${Math.round(Math.random() * 60 - 30)}deg`);
    document.body.appendChild(span);
    setTimeout(() => span.remove(), 900);
  }
}

function labelTables(root) {
  if (!root) return;
  root.querySelectorAll("table").forEach((table) => {
    const heads = [...table.querySelectorAll("thead th")].map((th) => th.textContent.trim());
    if (heads.length === 0) return;
    table.classList.add("rt");
    table.querySelectorAll("tbody tr").forEach((tr) => {
      [...tr.children].forEach((td, i) => {
        td.setAttribute("data-label", heads[i] || "");
        if (td.textContent.trim() === "" && td.children.length === 0) td.classList.add("td-empty");
      });
    });
  });
}

function friendlyStatusBadge(status) {
  const map = {
    succeeded: ["badge-ok", "✓ Done"],
    verified_helpful: ["badge-ok", "★ Verified"],
    active: ["badge-info", "✨ Active"],
    running: ["badge-fire", "🔥 Training"],
    queued: ["badge-info", "⏳ Waiting"],
    pending_review: ["badge-warn", "👀 Review"],
    skipped: ["badge-warn", "⏭ Skipped"],
    failed: ["badge-err", "✕ Failed"],
    quarantined: ["badge-err", "🛡 Rolled Back"],
    cancelled: ["badge-warn", "■ Stopped"],
  };
  const [cls, label] = map[status] || ["badge-muted", status];
  return `<span class="badge ${cls}">${esc(label)}</span>`;
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: opts.body ? { "Content-Type": "application/json" } : undefined,
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// ------------------------------------------------------------------ //
// Hero Mascot & Slim Vitals Strip                                     //
// ------------------------------------------------------------------ //
function renderHeroAndVitals(s) {
  const hw = s.hardware || {};
  const g0 = hw.trainingGpu;
  const g1 = hw.inferenceGpu;
  const diskE = hw.disks?.e || {};
  const diskC = hw.disks?.c || {};

  const pill = $("#daemonPill");
  const mascotStage = $("#mascotStage");
  const speech = $("#mascotSpeech");

  mascotStage.classList.remove("mood-idle", "mood-training", "mood-paused");

  if (state.stale) {
    pill.textContent = "⚠ Desktop offline";
    pill.className = "pill pill-err";
    mascotStage.classList.add("mood-paused");
    speech.textContent = `Can't reach the desktop — showing what it looked like ${state.staleSince ? fmtAgo(new Date(state.staleSince).toISOString()) : "last time"}.`;
  } else if (s.paused) {
    pill.textContent = "Paused";
    pill.className = "pill pill-warn";
    $("#btnPauseResume").textContent = "▶ Resume";
    mascotStage.classList.add("mood-paused");
    if (!state.customSpeech._volt) {
      speech.textContent = "The training queue is taking a nap~ Tap Resume anytime!";
    }
  } else if (s.activeJob) {
    const ch = charFor(s.activeJob.projectId);
    pill.textContent = `🔥 Training ${ch.name}`;
    pill.className = "pill pill-ok";
    $("#btnPauseResume").textContent = "⏸ Pause";
    mascotStage.classList.add("mood-training");
    if (!state.customSpeech._volt) {
      speech.textContent = `Powering up ${ch.name} on the RTX 3060 right now! ⚡`;
    }
  } else if (s.gpu3060External) {
    // A run started outside the queue (e.g. a long training) owns the 3060.
    const ext = s.gpu3060External;
    pill.textContent = "🔥 Busy";
    pill.className = "pill pill-warn";
    $("#btnPauseResume").textContent = "⏸ Pause";
    mascotStage.classList.add("mood-training");
    if (!state.customSpeech._volt) {
      speech.textContent = `${ext.title} is running on the RTX 3060${ext.progress?.percent != null ? ` (${Math.round(ext.progress.percent)}%)` : ""}. Queued runs wait their turn ⚡`;
    }
  } else {
    pill.textContent = "✨ Ready";
    pill.className = "pill pill-ok";
    $("#btnPauseResume").textContent = "⏸ Pause";
    mascotStage.classList.add("mood-idle");
    if (!state.customSpeech._volt) {
      const readyCount = Object.values(s.readiness || {}).filter((r) => r.state === "ready").length;
      const total = (s.projects || []).length;
      speech.textContent =
        readyCount === total && total > 0
          ? `Dojo is peaceful — all ${total} fighters are ready! Tap a character or start a run ✨`
          : `Dojo online! ${readyCount}/${total} fighters ready to train.`;
    }
  }

  // Vital 1: RTX 3060
  if (s.activeJob) {
    $("#gpu0Val").textContent = `${g0?.utilizationPct ?? 0}% busy`;
    $("#dotGpu0").className = "vital-dot dot-busy";
  } else if (s.gpu3060External) {
    $("#gpu0Val").textContent = `${g0?.utilizationPct ?? 0}% · ${s.gpu3060External.projectId}`;
    $("#dotGpu0").className = "vital-dot dot-busy";
  } else if (g0) {
    $("#gpu0Val").textContent = `Free · ${g0.temperatureC ?? "?"}°C`;
    $("#dotGpu0").className = "vital-dot dot-ok";
  }

  // Vital 2: Ollama 2080
  if (hw.ollama?.ok) {
    $("#gpu1Val").textContent = `Online`;
    $("#dotGpu1").className = "vital-dot dot-ok";
  } else {
    $("#gpu1Val").textContent = `Offline`;
    $("#dotGpu1").className = "vital-dot dot-err";
  }

  // Vital 3: Disk
  const eFree = diskE.freeGb != null ? Math.round(diskE.freeGb) : null;
  const cFree = diskC.freeGb != null ? Math.round(diskC.freeGb) : null;
  $("#diskVal").textContent = eFree != null ? `${eFree} GB free` : "—";
  $("#dotDisk").className =
    (cFree != null && cFree < 15) || (eFree != null && eFree < 40)
      ? "vital-dot dot-warn"
      : "vital-dot dot-cyan";

  // Vital 4: Slack
  const slack = s.slack || {};
  $("#slackVal").textContent = `#${slack.channelName || "ai-training"}`;
  $("#dotSlack").className = slack.configured ? "vital-dot dot-ok" : "vital-dot dot-warn";
  const sb = $("#slackBadge");
  if (sb) {
    sb.textContent = slack.configured ? "CONNECTED" : "SETUP";
    sb.className = `badge ${slack.configured ? "badge-ok" : "badge-warn"}`;
  }

  // Hardware details tile in Settings tab
  const hwBox = $("#hardwareDetailsBox");
  if (hwBox) {
    const tiles = [
      {
        title: "RTX 3060 (Training)",
        val: g0 ? `${g0.memoryUsedMb} / ${g0.memoryTotalMb} MiB` : "—",
        sub: g0 ? `${g0.utilizationPct ?? 0}% util • ${g0.temperatureC ?? "?"}°C` : "—",
      },
      {
        title: "RTX 2080 (Ollama)",
        val: g1 ? `${g1.memoryUsedMb} / ${g1.memoryTotalMb} MiB` : "—",
        sub: hw.ollama?.ok ? `Ollama v${hw.ollama.version || "?"} (${hw.ollama.modelsCount || 0} models)` : "Offline",
      },
      {
        title: "System RAM",
        val: hw.ram ? `${hw.ram.usedGb} / ${hw.ram.totalGb} GB` : "—",
        sub: hw.ram ? `${hw.ram.freeGb} GB free` : "—",
      },
      {
        title: "Disk Space",
        val: eFree != null ? `E: ${diskE.freeGb} GB` : "—",
        sub: cFree != null ? `C: ${diskC.freeGb} GB free` : "—",
      },
    ];
    hwBox.innerHTML = tiles
      .map(
        (t) => `<div class="storage-tile"><div class="muted">${esc(t.title)}</div><strong>${esc(t.val)}</strong><div class="hint">${esc(t.sub)}</div></div>`
      )
      .join("");
  }
}

// ------------------------------------------------------------------ //
// Active Training Arena + Progress Bar                                //
// ------------------------------------------------------------------ //
const STAGE_PROGRESS_BANDS = {
  preflight: [2, 8],
  export: [8, 16],
  signal_gate: [16, 20],
  running: [20, 75],
  train: [20, 75],
  merge_quantize: [75, 86],
  eval: [86, 95],
  promote: [95, 99],
  complete: [100, 100],
};

function computeJobProgress(job, logs = []) {
  const stage = job?.stage || "preflight";
  const [lo, hi] = STAGE_PROGRESS_BANDS[stage] || [15, 75];
  let pct = lo;
  let subLabel = `Stage: ${stage}`;

  if (stage === "train" || stage === "running" || stage === "eval") {
    for (let i = logs.length - 1; i >= Math.max(0, logs.length - 40); i -= 1) {
      const line = String(logs[i] || "");
      const stepMatch =
        line.match(/\b(?:step|steps?)\s*[:=]?\s*(\d+)\s*\/\s*(\d+)/i) ||
        line.match(/\|\s*(\d+)\s*\/\s*(\d+)\s*\[/);
      if (stepMatch) {
        const cur = Number(stepMatch[1]);
        const tot = Number(stepMatch[2]);
        if (tot > 0 && cur <= tot) {
          const frac = cur / tot;
          pct = Math.round(lo + frac * (hi - lo));
          subLabel = `Training · step ${cur}/${tot} (${Math.round(frac * 100)}%)`;
          break;
        }
      }
      const pctMatch = line.match(/\b(\d{1,3})%\|/);
      if (pctMatch) {
        const p = Math.min(100, Math.max(0, Number(pctMatch[1])));
        pct = Math.round(lo + (p / 100) * (hi - lo));
        subLabel = `Training · ${p}%`;
        break;
      }
    }
  } else if (stage === "complete") {
    pct = 100;
    subLabel = "Complete!";
  }
  return { pct: Math.min(100, Math.max(0, pct)), label: subLabel };
}

function updateActiveJobProgress(job) {
  if (!job) return;
  const { pct, label } = computeJobProgress(job, state.liveLogs);
  const lblEl = $("#activeJobProgressLabel");
  const pctEl = $("#activeJobProgressPct");
  const barEl = $("#activeJobProgressBar");
  if (lblEl) lblEl.textContent = label;
  if (pctEl) pctEl.textContent = `${pct}%`;
  if (barEl) barEl.style.width = `${pct}%`;
}

function renderActiveJob(job) {
  const sec = $("#activeJobSection");
  if (!job) {
    sec.classList.add("hidden");
    state.activeLogJobId = null;
    return;
  }
  const ch = charFor(job.projectId);
  sec.classList.remove("hidden");
  $("#activeFighterImg").src = ch.avatar;
  $("#activeJobTitle").textContent = `${ch.name} (${ch.role})${job.dryRun ? " — Dry-Run" : ""}`;
  $("#activeJobMeta").textContent = `Started ${fmtShortDate(job.startedAt)} • ${job.mode === "eval_only" ? "Evaluation" : "Training"}`;

  const curStage = job.stage || "running";
  const curIdx = STAGE_ORDER.indexOf(curStage);
  $("#stageStepper").innerHTML = STAGE_ORDER.map((st, idx) => {
    const cls = idx < curIdx ? "done" : idx === curIdx ? "active" : "";
    return `<span class="step-chip ${cls}">${esc(st.replace("_", " "))}</span>`;
  }).join("");

  if (state.activeLogJobId !== job.id) {
    state.activeLogJobId = job.id;
    api(`/api/jobs/${encodeURIComponent(job.id)}/logs?tail=150`)
      .then((res) => {
        state.liveLogs = res.lines || [];
        renderLiveLogBox();
        updateActiveJobProgress(job);
      })
      .catch(() => {});
  } else {
    renderLiveLogBox();
    updateActiveJobProgress(job);
  }
}

function renderLiveLogBox() {
  const box = $("#liveLogBox");
  if (!box) return;
  box.textContent = state.liveLogs.slice(-200).join("\n");
  box.scrollTop = box.scrollHeight;
}

// ------------------------------------------------------------------ //
// Notices & Background Progress Bars                                  //
// ------------------------------------------------------------------ //
// Running notices live in the pinned "Running now" bar; everything else (finished/stopped runs, setup
// notes) folds into a collapsed "Recent updates" list so it doesn't push the page down.
const isRunningNotice = (n) => n.running || /— running on /.test(n.title || "");

function renderNotices(notices) {
  const el = $("#noticesStrip");
  if (!el) return;
  const list = (Array.isArray(notices) ? notices : []).filter((n) => !isRunningNotice(n));
  if (!list.length) {
    el.innerHTML = "";
    return;
  }
  const warnings = list.filter((n) => n.level === "warn" || n.level === "error").length;
  const wasOpen = el.querySelector("details")?.open || false;
  el.innerHTML = `<details class="notices-recent"${wasOpen ? " open" : ""}>
    <summary>Recent updates (${list.length})${warnings ? ` · <span class="notices-warn">${warnings} stopped or need attention</span>` : ""}</summary>
    <div class="notices-body">${noticeCardsHtml(list)}</div>
  </details>`;
}

function noticeCardsHtml(list) {
  return list
    .map((n) => {
      const prog = n.progress && typeof n.progress.percent === "number" ? n.progress : null;
      const pct = prog ? Math.min(100, Math.max(0, Math.round(prog.percent))) : 0;
      const fillCls = n.level === "ok" ? "bar-green" : n.level === "warn" ? "bar-amber" : "bar-cyan";
      const progHtml = prog
        ? `<div class="notice-progress">
            <div class="bar bar-anime"><div class="bar-fill ${fillCls}" style="width:${pct}%"></div></div>
            <span class="notice-pct">${esc(prog.label || `${pct}%`)}</span>
          </div>`
        : "";
      return `<div class="notice notice-${esc(n.level || "info")}">
        <div class="notice-head">
          <strong>${esc(n.title)}</strong>
          ${n.detail ? `<span class="muted">${esc(n.detail)}</span>` : ""}
        </div>
        ${progHtml}
      </div>`;
    })
    .join("");
}

// ------------------------------------------------------------------ //
// Animated Anime Character Squad Cards                                //
// ------------------------------------------------------------------ //
function renderSquad(projects, readiness = {}, activeJob = null, orderedQueue = []) {
  const el = $("#projectsGrid");
  const researchMap = state.research?.projects || {};
  const queuedSet = new Set(orderedQueue.map((j) => j.projectId));

  el.innerHTML = projects
    .map((p) => {
      const ch = charFor(p.id);
      const r = readiness[p.id];
      // Training through the queue, or a registered external run that owns the 3060.
      const isTraining = activeJob?.projectId === p.id || state.status?.gpu3060External?.projectId === p.id;
      const isQueued = !isTraining && queuedSet.has(p.id);
      const isNotReady = r?.state === "not_ready";

      const moodCls = isTraining
        ? "mood-training"
        : isQueued
        ? "mood-queued"
        : isNotReady
        ? "mood-not-ready"
        : "mood-ready";

      const statusHtml = isTraining
        ? `<span class="badge badge-fire">🔥 Training!</span>`
        : isQueued
        ? `<span class="badge badge-info">⏳ Waiting</span>`
        : isNotReady
        ? `<span class="badge badge-err">🔧 Setup</span>`
        : `<span class="badge badge-ok">✨ Ready</span>`;

      const sched = p.schedule || { mode: "manual" };
      const schedShort =
        sched.mode === "weekly"
          ? `Every ${DAY_SHORT[sched.dayOfWeek ?? 0]} · ${String(sched.hour ?? 3).padStart(2, "0")}:00`
          : sched.mode === "daily"
          ? `Daily · ${String(sched.hour ?? 3).padStart(2, "0")}:00`
          : "Manual";

      const rp = researchMap[p.id];
      const brainCount = rp ? `+${rp.activeCuratedSft} SFT · +${rp.activeCuratedDpo} DPO` : "Daily brain active";

      const defaultSpeech = isTraining
        ? ch.trainingQuip
        : isQueued
        ? ch.queuedQuip
        : isNotReady
        ? "Needs a quick setup check before training!"
        : ch.quips[0];
      const speechText = state.customSpeech[p.id] || defaultSpeech;

      const moreOpen = state.openMoreCards.has(p.id);

      return `
      <article class="char-card ${ch.theme} ${moodCls}" data-card="${esc(p.id)}">
        <div class="char-top-bar">
          <span class="char-role-tag">${esc(ch.role)}</span>
          ${statusHtml}
        </div>

        <div class="char-stage-wrap">
          <button type="button" class="char-stage" data-poke-char="${esc(p.id)}" title="Tap ${esc(ch.name)}!">
            <span class="char-aura"></span>
            ${p.championModel ? `<span class="char-crown" title="Champion: ${esc(p.championModel)}">👑</span>` : ""}
            ${isNotReady ? `<span class="char-sweat">💧</span>` : ""}
            <span class="char-sparkle s1">✦</span>
            <span class="char-sparkle s2">★</span>
            <img src="${esc(ch.avatar)}" alt="${esc(ch.name)}" class="char-portrait" />
          </button>
          <div class="char-name">${esc(ch.name)}</div>
          <div class="char-speech" data-speech="${esc(p.id)}">${esc(speechText)}</div>
        </div>

        ${
          isNotReady
            ? `<div class="notice notice-error" style="margin:0;padding:8px 11px;"><strong>Needs Setup:</strong> <span class="muted">${esc(r.reason)}</span></div>`
            : ""
        }

        <div class="char-chips">
          <span class="mini-chip" title="Current champion model">👑 ${esc(p.championModel || "No champ yet")}</span>
          <span class="mini-chip" title="Automatic schedule">📅 ${esc(schedShort)}</span>
          <span class="mini-chip" title="Validated daily research waiting for next training">🧠 ${esc(brainCount)}</span>
        </div>

        <div class="char-actions">
          <button class="btn btn-train-main" data-enqueue="${esc(p.id)}" data-mode="train">⚡ Train ${esc(ch.name)}</button>
          <button class="btn btn-soft" data-toggle-more="${esc(p.id)}" aria-expanded="${moreOpen}">•••</button>
        </div>

        <div class="char-more-drawer ${moreOpen ? "" : "hidden"}" data-more-drawer="${esc(p.id)}">
          <button class="btn btn-soft btn-sm" data-enqueue="${esc(p.id)}" data-mode="train" data-dry="1">Dry-Run</button>
          <button class="btn btn-soft btn-sm" data-enqueue="${esc(p.id)}" data-mode="eval_only">Quick Eval</button>
          <button class="btn btn-soft btn-sm" data-enqueue="${esc(p.id)}" data-mode="train" data-force="1">Force Train</button>
          <button class="btn btn-soft btn-sm" data-edit-proj="${esc(p.id)}">Schedule</button>
        </div>
      </article>
    `;
    })
    .join("");
}

// ------------------------------------------------------------------ //
// Waiting Line (Queue)                                                //
// ------------------------------------------------------------------ //
// Waiting Line: per GPU, what's on it now, then queued jobs (with controls) and planned steps, in the
// order they will run. Built from the scheduler queue + the calendar (external runs, planned steps).
function renderQueue(orderedQueue = state.status?.orderedQueue || []) {
  const el = $("#queueList");
  const evs = state.calendar?.events || [];
  const now = Date.now();
  const byStart = (a, b) => Date.parse(a.start) - Date.parse(b.start);
  const queuedEta = new Map(evs.filter((e) => e.status === "queued").map((e) => [e.id, e]));
  const lanes = [
    { gpu: "3060", name: "RTX 3060", role: "training GPU" },
    { gpu: "2080", name: "RTX 2080", role: "evaluation & Ollama" },
  ].map((l) => ({
    ...l,
    running: evs.filter((e) => e.status === "running" && e.gpu === l.gpu),
    planned: evs.filter((e) => e.status === "planned" && e.gpu === l.gpu && Date.parse(e.end) > now).sort(byStart),
    queued: l.gpu === "3060" ? orderedQueue : [],
  }));
  const waitingCount = lanes.reduce((n, l) => n + l.queued.length + l.planned.length, 0);
  const runningCount = lanes.reduce((n, l) => n + l.running.length, 0);
  $("#queueCount").textContent = String(waitingCount);
  $("#queueCount").title = `${waitingCount} waiting · ${runningCount} running`;

  if (!state.calendar && orderedQueue.length === 0) {
    el.innerHTML = `<p class="muted">Loading…</p>`;
    return;
  }
  if (waitingCount === 0 && runningCount === 0) {
    el.innerHTML = `<p class="muted">Nothing running or waiting — everyone's resting in the dojo ✨</p>` + nextSlotHtml(evs, now);
    return;
  }

  const when = (ms, prefix) => `${prefix} ~${fmtHm(ms)}${fmtDayLabel(ms) === "Today" ? "" : ` ${fmtDayLabel(ms)}`}`;
  const row = ({ cls, lead, title, meta, right, extra = "" }) => `
    <div class="wl-row ${cls}">
      <span class="wl-lead">${lead}</span>
      <div class="wl-body"><div class="wl-title">${title}</div><div class="wl-meta">${meta}</div>${extra}</div>
      <div class="wl-right">${right}</div>
    </div>`;

  el.innerHTML =
    lanes
      .filter((l) => l.running.length || l.queued.length || l.planned.length)
      .map((l) => {
        let pos = 0;
        const runningRows = l.running
          .map((e) =>
            row({
              cls: `${catClass(e)} st-running`,
              lead: `<span class="badge badge-fire">▶ Now</span>`,
              title: esc(e.title),
              meta: esc([e.projectName, e.detail].filter(Boolean).join(" · ")),
              right: `<strong>${when(Date.parse(e.end), "ends")}</strong>${
                e.id.startsWith("ext-")
                  ? `<div class="wl-ctrl"><button class="btn btn-soft btn-sm" data-log="${esc(e.id.slice(4))}" data-title="${esc(e.title)}">📜 Log</button><button class="btn btn-danger btn-sm" data-stop="${esc(e.id.slice(4))}" data-title="${esc(e.title)}">⏹ Stop</button></div>`
                  : ""
              }`,
              extra: e.percent != null ? `<div class="mini-progress"><span style="width:${Math.min(100, Math.max(0, e.percent))}%"></span></div>` : "",
            })
          )
          .join("");
        const queuedRows = l.queued
          .map((j) => {
            const ch = charFor(j.projectId);
            const tag = j.dryRun ? "Dry-Run" : j.forceTrain ? "Force Train" : j.mode === "eval_only" ? "Eval" : "Train";
            const eta = queuedEta.get(`job-${j.id}`);
            return row({
              cls: `cat-${j.mode === "eval_only" ? "evaluation" : "training"} st-queued`,
              lead: `<strong>#${++pos}</strong>`,
              title: `<span class="run-char-cell"><img src="${esc(ch.avatar)}" class="mini-avatar" alt="" /> ${esc(ch.name)}</span> <span class="badge badge-info">${esc(tag)}</span>`,
              meta: `Queued ${esc(fmtShortDate(j.createdAt))}`,
              right: `${eta ? `<strong>${when(Date.parse(eta.start), "starts")}</strong>` : ""}<div class="wl-ctrl"><button class="btn btn-soft btn-sm" data-bump="${esc(j.id)}" data-prio="${j.priority + 20}">▲ Up</button><button class="btn btn-danger btn-sm" data-cancel="${esc(j.id)}">Cancel</button></div>`,
            });
          })
          .join("");
        const plannedRows = l.planned
          .map((e) =>
            row({
              cls: `${catClass(e)} st-planned`,
              lead: `<strong>#${++pos}</strong>`,
              title: `${esc(e.title)} <span class="badge badge-muted">Planned</span>`,
              meta: esc([e.projectName, `~${fmtMinutes((Date.parse(e.end) - Date.parse(e.start)) / 60_000)}`, e.detail].filter(Boolean).join(" · ")),
              right: `<strong>${when(Date.parse(e.start), "starts")}</strong><div class="wl-sub">${fmtIn(Date.parse(e.start))}</div>`,
            })
          )
          .join("");
        const nothingNext = l.queued.length + l.planned.length === 0 ? `<p class="muted wl-none">Nothing else waiting for this GPU.</p>` : "";
        return `<div class="wl-lane">
          <div class="wl-lane-head"><strong>${esc(l.name)}</strong> <span class="muted">· ${esc(l.role)}</span></div>
          ${runningRows}${queuedRows}${plannedRows}${nothingNext}
        </div>`;
      })
      .join("") + nextSlotHtml(evs, now);
}

function nextSlotHtml(evs, now) {
  const slot = evs.filter((e) => e.status === "scheduled" && Date.parse(e.start) > now).sort((a, b) => Date.parse(a.start) - Date.parse(b.start))[0];
  if (!slot) return "";
  const t = Date.parse(slot.start);
  return `<p class="muted wl-foot">Next weekly slot: ${esc(slot.projectName || slot.projectId)} · ${esc(fmtDayLabel(t))} ${fmtHm(t)} <span class="wl-sub">(trains only if there's new data)</span></p>`;
}

// ------------------------------------------------------------------ //
// Scores & Runs Tab                                                   //
// ------------------------------------------------------------------ //
function renderRunsTable(jobs) {
  const projFilter = $("#runFilterProject").value;
  const statusFilter = $("#runFilterStatus").value;
  const filtered = jobs.filter(
    (j) => (!projFilter || j.projectId === projFilter) && (!statusFilter || j.status === statusFilter)
  );
  const el = $("#runsTableWrap");
  if (filtered.length === 0) {
    el.innerHTML = `<p class="muted">No matching runs yet.</p>`;
    return;
  }
  el.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Fighter</th>
          <th>Result</th>
          <th>Model</th>
          <th>Time</th>
          <th>When</th>
          <th>Details</th>
        </tr>
      </thead>
      <tbody>
        ${filtered
          .slice(0, 40)
          .map((j) => {
            const ch = charFor(j.projectId);
            const dur = j.summary?.durationMin !== undefined ? `${j.summary.durationMin}m` : "—";
            const model = j.summary?.model || j.summary?.modelName || (j.dryRun ? "dry-run" : "—");
            const promo = j.summary?.promoted ? ` <span class="badge badge-ok">👑 New Champ</span>` : "";
            return `
            <tr>
              <td><span class="run-char-cell"><img src="${esc(ch.avatar)}" class="mini-avatar" alt="" /> ${esc(ch.name)}</span></td>
              <td>${friendlyStatusBadge(j.status)}${promo}</td>
              <td><code>${esc(model)}</code></td>
              <td>${esc(dur)}</td>
              <td class="muted">${esc(fmtShortDate(j.createdAt))}</td>
              <td><button class="btn btn-soft btn-sm" data-inspect-job="${esc(j.id)}">Inspect</button></td>
            </tr>
          `;
          })
          .join("")}
      </tbody>
    </table>
  `;
  labelTables(el);
}

function renderBenchmarkChart(series) {
  const box = $("#bmChart");
  if (!series || series.length === 0) {
    box.innerHTML = `<p class="muted">No scores yet — run Quick Eval or complete a training run.</p>`;
    return;
  }
  const w = Math.max(260, Math.round(box.clientWidth) || 520);
  state.bmChartWidth = w;
  const h = 205;
  const pad = 28;
  const scores = series.map((s) => Number(s.primaryScore || 0));
  const minS = Math.max(0, Math.floor(Math.min(...scores) - 8));
  const maxS = Math.min(100, Math.ceil(Math.max(...scores) + 8));
  const span = Math.max(10, maxS - minS);

  const pts = series.map((s, idx) => {
    const x = series.length === 1 ? w / 2 : pad + (idx / (series.length - 1)) * (w - pad * 2);
    const y = h - pad - ((Number(s.primaryScore || 0) - minS) / span) * (h - pad * 2);
    return { x, y, s };
  });

  const polyline = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const dots = pts
    .map((p) => {
      const fill = p.s.promoted ? "#34d399" : p.s.passed ? "#38bdf8" : "#fb7185";
      return `<g>
        <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="6" fill="${fill}" stroke="#101227" stroke-width="2">
          <title>${esc(p.s.modelName)}: ${p.s.primaryScore}</title>
        </circle>
        <text x="${p.x.toFixed(1)}" y="${(p.y - 10).toFixed(1)}" fill="#e0e7ff" font-size="11" font-weight="700" text-anchor="middle">${p.s.primaryScore}</text>
      </g>`;
    })
    .join("");

  box.innerHTML = `
    <svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid meet">
      <line x1="${pad}" y1="${pad}" x2="${w - pad}" y2="${pad}" stroke="rgba(165,180,252,0.14)" />
      <line x1="${pad}" y1="${h - pad}" x2="${w - pad}" y2="${h - pad}" stroke="rgba(165,180,252,0.22)" />
      <polyline fill="none" stroke="#a78bfa" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" points="${polyline}" />
      ${dots}
    </svg>
  `;
}

function renderBenchmarks() {
  const bm = state.benchmarksData;
  const projectId = $("#bmProjectSelect").value || state.status?.projects?.[0]?.id || "chat-assistant";
  if (!bm) return;
  const series = bm.seriesByProject?.[projectId] || [];
  const board = bm.leaderboardByProject?.[projectId] || [];
  state.bmSeries = series;
  renderBenchmarkChart(series);

  const el = $("#bmLeaderboard");
  if (board.length === 0) {
    el.innerHTML = `<p class="muted">No evaluated models yet for this character.</p>`;
    return;
  }
  el.innerHTML = `
    <table>
      <thead>
        <tr><th>Model</th><th>Score</th><th>Status</th></tr>
      </thead>
      <tbody>
        ${board
          .map(
            (r) => `
          <tr>
            <td><code>${esc(r.modelName)}</code> ${r.isChampion ? '<span class="badge badge-ok">👑 Champ</span>' : ""}</td>
            <td><strong>${r.latestScore}</strong></td>
            <td>${r.passed ? '<span class="badge badge-ok">PASS</span>' : '<span class="badge badge-err">FAIL</span>'}</td>
          </tr>
        `
          )
          .join("")}
      </tbody>
    </table>
  `;
  labelTables(el);
}

function fmtSpeed(ms) {
  if (!ms || !Number.isFinite(Number(ms))) return "—";
  const sec = Number(ms) / 1000;
  return sec < 10 ? `${sec.toFixed(1)}s` : `${Math.round(sec)}s`;
}

// ------------------------------------------------------------------ //
// Daily Research Tab                                                  //
// ------------------------------------------------------------------ //
function renderResearch() {
  const r = state.research;
  const grid = $("#researchProjectsGrid");
  const batchesWrap = $("#researchBatchesWrap");
  const evWrap = $("#evidenceCandidatesWrap");
  if (!grid || !batchesWrap || !evWrap) return;

  if (!r || !r.projects) {
    grid.innerHTML = `<p class="muted">Research state not loaded yet.</p>`;
    return;
  }

  grid.innerHTML = Object.values(r.projects)
    .map((p) => {
      const ch = charFor(p.projectId);
      const spots = (p.weakSpots || []).map((w) => w.tag || w.description).filter(Boolean);
      return `
      <div class="char-card ${ch.theme}" style="gap:10px;">
        <div class="char-top-bar">
          <span class="run-char-cell"><img src="${esc(ch.avatar)}" class="mini-avatar" alt="" /> <strong>${esc(ch.name)}</strong></span>
          <span class="badge badge-info">+${p.activeCuratedSft} SFT · +${p.activeCuratedDpo} DPO</span>
        </div>
        <div class="kv-grid">
          <div class="kv-item"><span>Next Mission</span><strong>${esc(p.nextStrategy?.name || "—")}</strong></div>
          <div class="kv-item"><span>Last Used</span><strong>${esc(p.lastStrategyUsed || "none yet")}</strong></div>
          <div class="kv-item"><span>Batches</span><strong>${p.activeBatches} active · ${p.verifiedBatches} verified</strong></div>
          <div class="kv-item"><span>Focus Areas</span><strong>${spots.length ? esc(spots.join(", ")) : "All clear"}</strong></div>
        </div>
      </div>
    `;
    })
    .join("");

  const batches = r.recentBatches || [];
  if (batches.length === 0) {
    batchesWrap.innerHTML = `<p class="muted">No research batches yet — research runs when started by hand (it isn't on a daily schedule).</p>`;
  } else {
    batchesWrap.innerHTML = `
      <table>
        <thead>
          <tr>
            <th>Date</th>
            <th>Fighter</th>
            <th>Method</th>
            <th>Added</th>
            <th>Status</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody>
          ${batches
            .map((b) => {
              const ch = charFor(b.projectId);
              return `
              <tr>
                <td><code>${esc(b.date)}</code></td>
                <td><span class="run-char-cell"><img src="${esc(ch.avatar)}" class="mini-avatar" alt="" /> ${esc(ch.name)}</span></td>
                <td>${esc(b.strategyName || b.strategyId)}</td>
                <td><strong>+${b.sftAdded}</strong> SFT / <strong>+${b.dpoAdded}</strong> DPO</td>
                <td>${friendlyStatusBadge(b.status)}</td>
                <td>${
                  b.status !== "quarantined"
                    ? `<button class="btn btn-danger btn-sm" data-quarantine-batch="${esc(b.batchId)}">Quarantine</button>`
                    : `<span class="muted">Rolled back</span>`
                }</td>
              </tr>
            `;
            })
            .join("")}
        </tbody>
      </table>
    `;
    labelTables(batchesWrap);
  }

  const evs = r.evidenceCandidates || [];
  if (evs.length === 0) {
    evWrap.innerHTML = `<p class="muted">No new studies pending review yet.</p>`;
  } else {
    evWrap.innerHTML = `
      <table>
        <thead>
          <tr><th>Date</th><th>Study</th><th>Link</th><th>Key Result</th><th>Status</th></tr>
        </thead>
        <tbody>
          ${evs
            .map((e) => {
              const linkMatch = String(e.doiOrPmid || "").match(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/);
              const idHtml = linkMatch
                ? `<a href="${esc(linkMatch[2])}" target="_blank" rel="noopener noreferrer">${esc(linkMatch[1])}</a>`
                : esc(e.doiOrPmid);
              return `
              <tr>
                <td><code>${esc(e.date)}</code></td>
                <td>${esc(e.source)}</td>
                <td>${idHtml}</td>
                <td>${esc(e.finding)}</td>
                <td>${friendlyStatusBadge(e.status)}</td>
              </tr>
            `;
            })
            .join("")}
        </tbody>
      </table>
    `;
    labelTables(evWrap);
  }
}

// ------------------------------------------------------------------ //
// Settings Tab (Slack & Storage)                                      //
// ------------------------------------------------------------------ //
function renderSettings() {
  const cfg = state.status?.config || {};
  $("#slackChannel").value = cfg.slackChannel || "ai-training";
  $("#slackNotifySkipped").checked = Boolean(cfg.slackNotifySkipped);
  $("#slackTokenHint").textContent = cfg.hasSlackBotToken
    ? `Saved token: ${cfg.slackBotTokenMasked}`
    : "No Slack bot token saved yet.";

  const nWrap = $("#notificationsTableWrap");
  if (state.notifications.length === 0) {
    nWrap.innerHTML = `<p class="muted">No Slack messages sent yet.</p>`;
  } else {
    nWrap.innerHTML = `
      <table>
        <thead><tr><th>When</th><th>Event</th><th>Status</th></tr></thead>
        <tbody>
          ${state.notifications
            .slice(0, 15)
            .map(
              (n) => `
            <tr>
              <td class="muted">${esc(fmtShortDate(n.createdAt))}</td>
              <td><code>${esc(n.eventType)}</code></td>
              <td>${friendlyStatusBadge(n.status === "sent" ? "succeeded" : n.status)}</td>
            </tr>
          `
            )
            .join("")}
        </tbody>
      </table>
    `;
    labelTables(nWrap);
  }

  const stBox = $("#storageSummaryBox");
  const st = state.storage;
  if (st) {
    const tiles = [
      { title: "HF Cache", val: `${st.caches?.hf?.gb ?? st.caches?.hf?.sizeGb ?? 0} GB`, sub: "Shared weights" },
      {
        title: "uv / pip / torch",
        val: `${((st.caches?.uv?.gb || 0) + (st.caches?.pip?.gb || 0) + (st.caches?.torch?.gb || 0)).toFixed(2)} GB`,
        sub: "Shared Python caches",
      },
      ...Object.entries(st.outputs || {}).map(([pid, info]) => ({
        title: `${charFor(pid).name} Outputs`,
        val: `${info?.gb ?? info?.sizeGb ?? 0} GB`,
        sub: pid,
      })),
    ];
    stBox.innerHTML = tiles
      .map((t) => `<div class="storage-tile"><div class="muted">${esc(t.title)}</div><strong>${esc(t.val)}</strong><div class="hint">${esc(t.sub)}</div></div>`)
      .join("");
  }
}

function populateSelects(projects) {
  const runSel = $("#runFilterProject");
  const curRun = runSel.value;
  runSel.innerHTML =
    `<option value="">All Fighters</option>` +
    projects.map((p) => `<option value="${esc(p.id)}">${esc(charFor(p.id).name)} (${esc(p.id)})</option>`).join("");
  runSel.value = curRun;

  const bmSel = $("#bmProjectSelect");
  const curBm = bmSel.value;
  bmSel.innerHTML = projects.map((p) => `<option value="${esc(p.id)}">${esc(charFor(p.id).name)} — ${esc(charFor(p.id).role)}</option>`).join("");
  if (curBm && projects.some((p) => p.id === curBm)) bmSel.value = curBm;
}

async function refreshStorage() {
  try {
    const storageRes = await api("/api/storage");
    state.storage = storageRes.storage;
    renderSettings();
  } catch {
    // non-fatal
  }
}

async function refreshAll() {
  const [status, researchRes] = await Promise.all([
    api("/api/status"),
    api("/api/research").catch(() => null),
  ]);
  state.status = status;
  state.research = researchRes;
  // A cached copy (service worker or the mini-PC gateway) means the desktop isn't answering.
  const capturedAt = Date.parse(status.hardware?.capturedAt || "");
  state.stale = Boolean(status.gatewayStale || (capturedAt && Date.now() - capturedAt > 3 * 60_000));
  state.staleSince = capturedAt || null;

  populateSelects(status.projects || []);
  renderHeroAndVitals(status);
  renderClusterAndNextVitals(status);
  renderNotices(status.notices);
  renderActiveJob(status.activeJob);
  renderSquad(status.projects || [], status.readiness || {}, status.activeJob, status.orderedQueue || []);
  renderQueue(status.orderedQueue || []);
  renderResearch();

  // Secondary tabs load without blocking the Dojo hero & character cards
  Promise.all([
    api("/api/jobs?limit=100").catch(() => ({ jobs: [] })),
    api("/api/benchmarks").catch(() => null),
    api("/api/notifications").catch(() => ({ notifications: [] })),
  ]).then(([jobsRes, bmRes, notifRes]) => {
    state.jobs = jobsRes.jobs || [];
    state.benchmarksData = bmRes;
    state.notifications = notifRes.notifications || [];
    renderRunsTable(state.jobs);
    renderBenchmarks();
    renderSettings();
  });

  // Calendar & cluster are cheap (server-side caches) and feed the Up next / Cluster views.
  refreshCalendar().catch(() => {});
  refreshCluster().catch(() => {});
  refreshScorecard().catch(() => {});
  refreshHealth().catch(() => {});

  if ($("#tab-settings")?.classList.contains("active")) {
    refreshStorage();
  }
}

// ------------------------------------------------------------------ //
// Modals                                                              //
// ------------------------------------------------------------------ //
function openProjectModal(projectId) {
  const p = (state.status?.projects || []).find((x) => x.id === projectId);
  if (!p) return;
  const ch = charFor(projectId);
  $("#modalProjTitle").textContent = `${ch.name} — Schedule & Limits`;
  $("#editProjId").value = p.id;
  $("#editProjEnabled").checked = Boolean(p.enabled);
  $("#editSchedMode").value = p.schedule?.mode || "manual";
  $("#editSchedDay").value = String(p.schedule?.dayOfWeek ?? 0);
  $("#editSchedHour").value = String(p.schedule?.hour ?? 3);
  $("#editMaxRuntime").value = String(p.budgets?.maxRuntimeMinutes ?? 240);
  $("#editMaxSft").value = String(p.budgets?.maxSftSamples ?? 0);
  $("#editMaxDpo").value = String(p.budgets?.maxDpoPairs ?? 0);
  $("#editMaxEpochs").value = String(p.budgets?.maxEpochs ?? 3);
  $("#editKeepVersions").value = String(p.budgets?.keepLastVersions ?? 2);
  $("#projectModal").classList.remove("hidden");
}

async function openRunInspector(jobId) {
  const [jobRes, logsRes] = await Promise.all([
    api(`/api/jobs/${encodeURIComponent(jobId)}`),
    api(`/api/jobs/${encodeURIComponent(jobId)}/logs?tail=250`).catch(() => ({ lines: [] })),
  ]);
  const j = jobRes.job;
  const ch = charFor(j.projectId);
  $("#runModalTitle").textContent = `${ch.name} — Run ${j.id}`;
  $("#runModalBody").innerHTML = `
    <div class="kv-grid" style="margin-bottom: 12px;">
      <div class="kv-item"><span>Status</span>${friendlyStatusBadge(j.status)}</div>
      <div class="kv-item"><span>Mode</span><strong>${esc(j.mode)}${j.dryRun ? " (dry-run)" : ""}</strong></div>
      <div class="kv-item"><span>Started</span><strong>${esc(fmtShortDate(j.startedAt))}</strong></div>
      <div class="kv-item"><span>Finished</span><strong>${esc(fmtShortDate(j.finishedAt))}</strong></div>
    </div>
    ${j.errorMessage ? `<div class="callout" style="border-color: rgba(244,63,94,0.5);"><strong>Error:</strong> ${esc(j.errorMessage)}</div>` : ""}
    ${j.summary ? `<h4>Summary</h4><pre class="log-box small">${esc(JSON.stringify(j.summary, null, 2))}</pre>` : ""}
    <h4 style="margin-top: 12px;">Log Tail</h4>
    <pre class="log-box">${esc((logsRes.lines || []).join("\n") || "(no log file for historical import)")}</pre>
  `;
  $("#runModal").classList.remove("hidden");
}

// ------------------------------------------------------------------ //
// Events & Interactive Character Fun                                  //
// ------------------------------------------------------------------ //
function setupEvents() {
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      $(`#tab-${btn.dataset.tab}`).classList.add("active");
      if (btn.dataset.tab === "progress" && state.bmSeries) renderBenchmarkChart(state.bmSeries);
      if (btn.dataset.tab === "settings") refreshStorage();
      if (location.hash !== `#${btn.dataset.tab}`) history.replaceState(null, "", `#${btn.dataset.tab}`);
      if (btn.dataset.tab === "calendar") refreshCalendar().catch(() => {});
      if (btn.dataset.tab === "cluster") refreshCluster().catch(() => {});
    });
  });

  document.querySelectorAll("[data-goto]").forEach((el) => {
    el.addEventListener("click", () => document.querySelector(`.tab[data-tab="${el.dataset.goto}"]`)?.click());
  });
  setupCalendarEvents();
  // Deep links: /#calendar, /#cluster, ...
  const initialTab = location.hash.slice(1);
  if (initialTab) document.querySelector(`.tab[data-tab="${CSS.escape(initialTab)}"]`)?.click();

  // Tap Volt-chan for jump + sparkles + quip!
  let voltIdx = 0;
  $("#mascotStage").addEventListener("click", (ev) => {
    const el = ev.currentTarget;
    el.classList.remove("pop-jump");
    void el.offsetWidth;
    el.classList.add("pop-jump");
    spawnBurst(el, ["⚡", "✨", "💙", "★"]);
    const quip = VOLT_QUIPS[voltIdx % VOLT_QUIPS.length];
    voltIdx += 1;
    state.customSpeech._volt = quip;
    $("#mascotSpeech").textContent = quip;
    clearTimeout(state._voltTimer);
    state._voltTimer = setTimeout(() => {
      delete state.customSpeech._volt;
      if (state.status) renderHeroAndVitals(state.status);
    }, 5500);
  });

  let resizeTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const box = $("#bmChart");
      if (state.bmSeries && box && box.clientWidth && box.clientWidth !== state.bmChartWidth) {
        renderBenchmarkChart(state.bmSeries);
      }
    }, 150);
  });

  $("#slackSummaryCard").addEventListener("click", () => {
    document.querySelector('.tab[data-tab="settings"]').click();
  });

  $("#btnRefresh").addEventListener("click", () => {
    refreshAll()
      .then(() => showToast("✨ Dojo refreshed!"))
      .catch((err) => showToast(`Error: ${err.message}`));
  });

  $("#btnPauseResume").addEventListener("click", async () => {
    const action = state.status?.paused ? "resume" : "pause";
    await api(`/api/queue/${action}`, { method: "POST", body: {} });
    showToast(action === "pause" ? "⏸ Queue paused" : "▶ Queue resumed!");
    await refreshAll();
  });

  $("#btnCancelActive").addEventListener("click", async () => {
    const active = state.status?.activeJob;
    if (!active) return;
    await api(`/api/jobs/${encodeURIComponent(active.id)}/cancel`, {
      method: "POST",
      body: { reason: "Stopped from dashboard" },
    });
    showToast("■ Stopped active run");
    await refreshAll();
  });

  $("#btnPreflight").addEventListener("click", async () => {
    const res = await api("/api/preflight", { method: "POST", body: {} });
    $("#preflightBody").innerHTML = `
      <p style="margin-bottom:10px;">Overall: ${res.ok ? '<span class="badge badge-ok">✨ ALL GOOD</span>' : '<span class="badge badge-err">✕ ISSUE FOUND</span>'}</p>
      <table>
        <thead><tr><th>Check</th><th>Status</th><th>Detail</th></tr></thead>
        <tbody>
          ${res.checks
            .map(
              (c) => `<tr><td><code>${esc(c.name)}</code></td><td>${friendlyStatusBadge(c.status === "pass" ? "succeeded" : c.status === "warn" ? "skipped" : "failed")}</td><td>${esc(c.detail)}</td></tr>`
            )
            .join("")}
        </tbody>
      </table>
    `;
    labelTables($("#preflightBody"));
    $("#preflightModal").classList.remove("hidden");
  });

  const quipCounters = {};
  document.body.addEventListener("click", async (ev) => {
    const target = ev.target instanceof HTMLElement ? ev.target.closest("button") : null;
    if (!target) return;

    if (target.dataset.pokeChar) {
      const pid = target.dataset.pokeChar;
      const ch = charFor(pid);
      target.classList.remove("pop-jump");
      void target.offsetWidth;
      target.classList.add("pop-jump");
      spawnBurst(target, ch.burst);
      const nextIdx = ((quipCounters[pid] || 0) + 1) % ch.quips.length;
      quipCounters[pid] = nextIdx;
      state.customSpeech[pid] = ch.quips[nextIdx];
      const sp = document.querySelector(`[data-speech="${CSS.escape(pid)}"]`);
      if (sp) sp.textContent = ch.quips[nextIdx];
      return;
    }

    if (target.dataset.toggleMore) {
      const pid = target.dataset.toggleMore;
      if (state.openMoreCards.has(pid)) state.openMoreCards.delete(pid);
      else state.openMoreCards.add(pid);
      const drawer = document.querySelector(`[data-more-drawer="${CSS.escape(pid)}"]`);
      if (drawer) drawer.classList.toggle("hidden", !state.openMoreCards.has(pid));
      return;
    }

    if (target.dataset.enqueue) {
      const pid = target.dataset.enqueue;
      const ch = charFor(pid);
      await api("/api/jobs", {
        method: "POST",
        body: {
          projectId: pid,
          mode: target.dataset.mode || "train",
          forceTrain: Boolean(target.dataset.force),
          dryRun: Boolean(target.dataset.dry),
          triggerSource: "dashboard",
        },
      });
      spawnBurst(target, ch.burst);
      const actionLabel = target.dataset.dry ? "Dry-run" : target.dataset.mode === "eval_only" ? "Quick eval" : "Training";
      showToast(`⚡ ${actionLabel} queued for ${ch.name}!`);
      await refreshAll();
    } else if (target.dataset.cancel) {
      await api(`/api/jobs/${encodeURIComponent(target.dataset.cancel)}/cancel`, {
        method: "POST",
        body: { reason: "Cancelled from dashboard" },
      });
      showToast("Cancelled queued job");
      await refreshAll();
    } else if (target.dataset.bump) {
      await api(`/api/jobs/${encodeURIComponent(target.dataset.bump)}/priority`, {
        method: "PATCH",
        body: { priority: Number(target.dataset.prio || 70) },
      });
      showToast("▲ Moved up in line!");
      await refreshAll();
    } else if (target.dataset.editProj) {
      openProjectModal(target.dataset.editProj);
    } else if (target.dataset.inspectJob) {
      await openRunInspector(target.dataset.inspectJob);
    } else if (target.dataset.quarantineBatch) {
      const bid = target.dataset.quarantineBatch;
      if (confirm(`Quarantine batch ${bid} and remove its rows from training?`)) {
        await api("/api/research/quarantine", {
          method: "POST",
          body: { batchId: bid, reason: "Manually quarantined from dashboard" },
        });
        showToast("🛡 Batch quarantined");
        await refreshAll();
      }
    }
  });

  $("#runFilterProject").addEventListener("change", () => renderRunsTable(state.jobs));
  $("#runFilterStatus").addEventListener("change", () => renderRunsTable(state.jobs));
  $("#bmProjectSelect").addEventListener("change", () => renderBenchmarks());

  $("#btnSyncHistory").addEventListener("click", async () => {
    await api("/api/sync-history", { method: "POST", body: {} });
    showToast("✨ History synced");
    await refreshAll();
  });

  $("#btnRunEvalNow").addEventListener("click", async () => {
    const projectId = $("#bmProjectSelect").value;
    if (!projectId) return;
    await api("/api/jobs", {
      method: "POST",
      body: { projectId, mode: "eval_only", triggerSource: "dashboard_benchmark" },
    });
    showToast(`⚡ Quick eval queued for ${charFor(projectId).name}!`);
    document.querySelector('.tab[data-tab="dojo"]').click();
    await refreshAll();
  });

  $("#projectForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const id = $("#editProjId").value;
    await api(`/api/projects/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: {
        enabled: $("#editProjEnabled").checked,
        schedule: {
          mode: $("#editSchedMode").value,
          dayOfWeek: Number($("#editSchedDay").value),
          hour: Number($("#editSchedHour").value),
          minute: 0,
        },
        budgets: {
          maxRuntimeMinutes: Number($("#editMaxRuntime").value),
          maxSftSamples: Number($("#editMaxSft").value),
          maxDpoPairs: Number($("#editMaxDpo").value),
          maxEpochs: Number($("#editMaxEpochs").value),
          keepLastVersions: Number($("#editKeepVersions").value),
        },
      },
    });
    $("#projectModal").classList.add("hidden");
    showToast(`✓ Saved ${charFor(id).name}'s schedule!`);
    await refreshAll();
  });

  $("#slackForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const box = $("#slackActionResult");
    try {
      const res = await api("/api/slack/config", {
        method: "POST",
        body: {
          slackBotToken: $("#slackBotToken").value,
          slackWebhookUrl: $("#slackWebhookUrl").value,
          slackChannel: $("#slackChannel").value,
          slackNotifySkipped: $("#slackNotifySkipped").checked,
        },
      });
      $("#slackBotToken").value = "";
      $("#slackWebhookUrl").value = "";
      box.textContent = `Saved Slack settings (#${res.channelName}).`;
      box.classList.remove("hidden");
      await refreshAll();
    } catch (err) {
      box.textContent = `Error: ${err.message}`;
      box.classList.remove("hidden");
    }
  });

  $("#btnSlackSetup").addEventListener("click", async () => {
    const box = $("#slackActionResult");
    try {
      const res = await api("/api/slack/setup", {
        method: "POST",
        body: {
          slackBotToken: $("#slackBotToken").value,
          slackChannel: $("#slackChannel").value,
          sendTest: true,
        },
      });
      $("#slackBotToken").value = "";
      box.textContent = `Verified #${res.channelName} (${res.channelId})!`;
      box.classList.remove("hidden");
      await refreshAll();
    } catch (err) {
      box.textContent = `Setup failed: ${err.message}`;
      box.classList.remove("hidden");
    }
  });

  $("#btnSlackTest").addEventListener("click", async () => {
    const box = $("#slackActionResult");
    try {
      await api("/api/slack/test", { method: "POST", body: {} });
      box.textContent = "Test card sent to Slack!";
      box.classList.remove("hidden");
      await refreshAll();
    } catch (err) {
      box.textContent = `Test failed: ${err.message}`;
      box.classList.remove("hidden");
    }
  });

  const handlePrune = async (dryRun) => {
    const out = $("#pruneOutput");
    const res = await api("/api/prune", { method: "POST", body: { dryRun } });
    out.textContent = JSON.stringify(res, null, 2);
    out.classList.remove("hidden");
    await refreshAll();
  };
  $("#btnPruneDry").addEventListener("click", () => handlePrune(true));
  $("#btnPruneExec").addEventListener("click", () => handlePrune(false));

  $("#closeProjectModal").addEventListener("click", () => $("#projectModal").classList.add("hidden"));
  $("#closeRunModal").addEventListener("click", () => $("#runModal").classList.add("hidden"));
  $("#closePreflightModal").addEventListener("click", () => $("#preflightModal").classList.add("hidden"));
}

function connectSse() {
  const es = new EventSource("/api/events");
  es.addEventListener("job_log", (ev) => {
    const payload = JSON.parse(ev.data);
    if (payload.data?.jobId && payload.data.jobId === state.activeLogJobId) {
      state.liveLogs.push(payload.data.line);
      if (state.liveLogs.length > 300) state.liveLogs = state.liveLogs.slice(-300);
      renderLiveLogBox();
      if (state.status?.activeJob) updateActiveJobProgress(state.status.activeJob);
    }
  });
  es.addEventListener("job_update", () => refreshAll().catch(() => {}));
  es.addEventListener("queue_update", () => refreshAll().catch(() => {}));
  es.addEventListener("telemetry", (ev) => {
    const payload = JSON.parse(ev.data);
    if (state.status && payload.data) {
      state.status.hardware = payload.data;
      renderHeroAndVitals(state.status);
    }
  });
}

setupEvents();
refreshAll().catch((err) => {
  console.error(err);
  $("#daemonPill").textContent = "Offline";
  $("#daemonPill").className = "pill pill-err";
});
connectSse();
setInterval(() => refreshAll().catch(() => {}), 15000);

// ------------------------------------------------------------------ //
// Calendar (past / running / queued / scheduled / planned activity)    //
// ------------------------------------------------------------------ //
const DAY_MS = 24 * 60 * 60 * 1000;
const CAL_PX_PER_HOUR = 44;
const CAT_LABEL = { training: "Training", evaluation: "Evaluation & J.U.R.Y.", research: "Research & other" };
const STATUS_LABEL = {
  running: "Running",
  queued: "Queued",
  planned: "Planned",
  scheduled: "Weekly slot",
  done: "Done",
  failed: "✕ Failed",
  cancelled: "■ Stopped",
};

function startOfDay(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
function startOfWeek(ms) {
  const d = new Date(startOfDay(ms));
  d.setDate(d.getDate() - d.getDay()); // weeks start on Sunday
  return d.getTime();
}
const fmtHm = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
function fmtDayLabel(ms) {
  const d0 = startOfDay(ms);
  const t0 = startOfDay(Date.now());
  if (d0 === t0) return "Today";
  if (d0 === t0 + DAY_MS) return "Tomorrow";
  if (d0 === t0 - DAY_MS) return "Yesterday";
  return new Date(ms).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
}
function fmtMinutes(min) {
  const m = Math.max(1, Math.round(min));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  return r ? `${h}h ${r}m` : `${h}h`;
}
function fmtIn(ms) {
  const diff = ms - Date.now();
  if (diff <= 60_000) return "now";
  return `in ${fmtMinutes(diff / 60_000)}`;
}
const catClass = (e) => `cat-${["training", "evaluation", "research"].includes(e.category) ? e.category : "research"}`;
const gpuLabel = (g) => (g ? `RTX ${g}` : "");
function shortTitle(e) {
  if (e.status === "scheduled") return `${(e.projectName || e.projectId || "").split(/[ (]/)[0]} weekly slot`;
  return String(e.title || "").split(/[:—]/)[0].trim();
}

async function refreshCalendar() {
  if (!state.calWeekStart) state.calWeekStart = startOfWeek(Date.now());
  if (!state.calSelected) state.calSelected = startOfDay(Date.now());
  const today0 = startOfDay(Date.now());
  const from = Math.min(state.calWeekStart, today0 - 7 * DAY_MS);
  const to = Math.max(state.calWeekStart + 7 * DAY_MS, today0 + 15 * DAY_MS);
  state.calendar = await api(`/api/calendar?from=${encodeURIComponent(new Date(from).toISOString())}&to=${encodeURIComponent(new Date(to).toISOString())}`);
  renderUpNext();
  renderCalendarView();
  renderQueue();
}

function renderUpNext() {
  const all = state.calendar?.upcoming || [];
  const targets = [
    [$("#upNextList"), all],
    // Running items are pinned in the "Running now" bar, so the Dojo list shows only what's next.
    [$("#dojoUpNextList"), all.filter((e) => e.status !== "running").slice(0, 3)],
  ];
  for (const [el, list] of targets) {
    if (!el) continue;
    el.innerHTML = list.length ? upNextHtml(list) : `<div class="cal-empty">Nothing running or planned right now.</div>`;
  }
}

function renderRunningNow(items, notices = []) {
  const sec = $("#runningNow");
  if (!sec) return;
  const runningNotices = (notices || []).filter(isRunningNotice);
  // Borrow the live step count / time left ("25/150 · 2:47:09 left") from the run's notice.
  const running = (items || [])
    .filter((e) => e.status === "running")
    .map((e) => {
      const n = runningNotices.find((x) => String(x.title || "").startsWith(e.title));
      return n?.progress?.label ? { ...e, progressLabel: n.progress.label } : e;
    });
  sec.classList.toggle("hidden", running.length === 0);
  $("#runningNowList").innerHTML = running.length ? upNextHtml(running) : "";
}

function upNextHtml(list) {
  return list
    .map((e) => {
      const s = Date.parse(e.start);
      const en = Date.parse(e.end);
      const meta = [e.projectName, STATUS_LABEL[e.status] || e.status, e.status === "running" ? null : `~${fmtMinutes((en - s) / 60_000)}`, gpuLabel(e.gpu)]
        .filter(Boolean)
        .join(" · ");
      const when =
        e.status === "running"
          ? `<strong>Ends ~${fmtHm(en)}</strong>${fmtDayLabel(en)}${e.progressLabel ? ` · ${esc(e.progressLabel.split(" · ")[0])}` : e.percent != null ? ` · ${Math.round(e.percent)}%` : ""}`
          : `<strong>${fmtDayLabel(s)} ${fmtHm(s)}</strong>${fmtIn(s)}`;
      const prog =
        e.status === "running" && e.percent != null
          ? `<div class="mini-progress"><span style="width:${Math.min(100, Math.max(0, e.percent))}%"></span></div>`
          : "";
      return `<div class="upnext-item ${catClass(e)} st-${esc(e.status)}" title="${esc(e.detail || "")}">
        <span class="upnext-bar" aria-hidden="true"></span>
        <div><div class="upnext-title">${esc(e.title)}</div><div class="upnext-meta">${esc(meta)}</div>${prog}</div>
        <div class="upnext-when">${when}</div>
      </div>`;
    })
    .join("");
}

function eventsForDay(day0) {
  const day1 = day0 + DAY_MS;
  return (state.calendar?.events || []).filter((e) => Date.parse(e.end) > day0 && Date.parse(e.start) < day1);
}

function renderCalendarView() {
  const ws = state.calWeekStart;
  const days = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(ws);
    d.setDate(d.getDate() + i); // DST-safe day stepping
    return d.getTime();
  });
  const first = new Date(days[0]);
  const last = new Date(days[6]);
  const month = (d) => d.toLocaleDateString([], { month: "long" });
  $("#calMonthLabel").textContent =
    first.getMonth() === last.getMonth()
      ? `${month(first)} ${first.getFullYear()}`
      : `${month(first)} – ${month(last)} ${last.getFullYear()}`;

  const today0 = startOfDay(Date.now());
  $("#calWeek").innerHTML = days
    .map((d0) => {
      const evs = eventsForDay(d0);
      const cats = ["training", "evaluation", "research"].filter((c) => evs.some((e) => catClass(e) === `cat-${c}`));
      const label = `${new Date(d0).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" })}: ${evs.length} activit${evs.length === 1 ? "y" : "ies"}`;
      return `<button type="button" class="cal-daybtn ${d0 === today0 ? "today" : ""} ${d0 === state.calSelected ? "selected" : ""}" data-day="${d0}" aria-label="${esc(label)}" aria-pressed="${d0 === state.calSelected}">
        <span class="dow">${new Date(d0).toLocaleDateString([], { weekday: "short" })}</span>
        <span class="dnum">${new Date(d0).getDate()}</span>
        <span class="cal-dots">${cats.map((c) => `<i class="cat-${c}"></i>`).join("")}</span>
      </button>`;
    })
    .join("");

  $("#calLegend").innerHTML =
    Object.entries(CAT_LABEL)
      .map(([k, v]) => `<span class="cat-${k}"><i class="sw"></i>${esc(v)}</span>`)
      .join("") +
    `<span><i class="sw sw-solid"></i>Done / running</span><span><i class="sw sw-dashed"></i>Queued / planned / weekly slot</span>`;

  renderCalendarDay(state.calSelected);
}

function renderCalendarDay(day0) {
  const box = $("#calDay");
  const evs = eventsForDay(day0).sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  const height = 24 * CAL_PX_PER_HOUR;
  const yOf = (ms) => ((Math.min(Math.max(ms, day0), day0 + DAY_MS) - day0) / 3_600_000) * CAL_PX_PER_HOUR;

  // Lane layout: overlapping events share the width side by side.
  const placed = [];
  let group = [];
  let groupEnd = -Infinity;
  const flush = () => {
    const lanes = [];
    for (const e of group) {
      let lane = lanes.findIndex((end) => end <= Date.parse(e.start));
      if (lane < 0) lane = lanes.length;
      lanes[lane] = Date.parse(e.end);
      placed.push({ e, lane });
    }
    for (const p of placed.slice(placed.length - group.length)) p.lanes = lanes.length;
    group = [];
    groupEnd = -Infinity;
  };
  for (const e of evs) {
    if (Date.parse(e.start) >= groupEnd && group.length) flush();
    group.push(e);
    groupEnd = Math.max(groupEnd, Date.parse(e.end));
  }
  if (group.length) flush();

  const hours = Array.from({ length: 24 }, (_, h) => `<div class="cal-hour" style="top:${h * CAL_PX_PER_HOUR}px"><span>${String(h).padStart(2, "0")}:00</span></div>`).join("");
  const isToday = day0 === startOfDay(Date.now());
  const nowLine = isToday ? `<div class="cal-now" style="top:${yOf(Date.now())}px" aria-label="Now"></div>` : "";
  const blocks = placed
    .map(({ e, lane, lanes }) => {
      const s = Date.parse(e.start);
      const en = Date.parse(e.end);
      const top = yOf(s);
      const h = Math.max(26, yOf(en) - top - 2);
      const w = `calc((100% - 6px) / ${lanes})`;
      const est = e.estimated && e.status !== "running" ? " · est." : "";
      const tip = [e.title, e.projectName, `${STATUS_LABEL[e.status] || e.status}${e.estimated ? " (estimated)" : ""}`, `${fmtDayLabel(s)} ${fmtHm(s)} – ${fmtDayLabel(en)} ${fmtHm(en)}`, gpuLabel(e.gpu), e.detail]
        .filter(Boolean)
        .join("\n");
      const cont = s < day0 ? "↑ " : ""; // started on an earlier day
      return `<div class="cal-ev ${catClass(e)} st-${esc(e.status)}" style="top:${top}px;height:${h}px;left:calc(${w} * ${lane});width:${w}" title="${esc(tip)}" tabindex="0" data-evid="${esc(e.id)}">
        <b>${esc(cont + e.title)}</b>
        <span class="t">${fmtHm(Math.max(s, day0))}–${en > day0 + DAY_MS ? "…" : fmtHm(en)}${est}</span>${e.projectName ? ` · ${esc(e.projectName)}` : ""}${e.status === "failed" ? " · ✕ Failed" : ""}
      </div>`;
    })
    .join("");

  box.innerHTML = evs.length
    ? `<div class="cal-grid" style="height:${height}px">${hours}${nowLine}${blocks}</div>`
    : `<div class="cal-empty">No activity on ${esc(fmtDayLabel(day0))}.</div>`;

  if (evs.length) {
    const firstY = isToday ? yOf(Date.now()) - CAL_PX_PER_HOUR : yOf(Date.parse(evs[0].start)) - CAL_PX_PER_HOUR / 2;
    box.scrollTop = Math.max(0, firstY);
  }

  $("#calDayTable").innerHTML = evs.length
    ? `<table><thead><tr><th>Time</th><th>Activity</th><th>Project</th><th>Status</th><th>Where</th></tr></thead><tbody>${evs
        .map((e) => {
          const s = Date.parse(e.start);
          const en = Date.parse(e.end);
          return `<tr><td>${fmtHm(s)}–${fmtHm(en)}${e.estimated ? " (est.)" : ""}</td><td>${esc(e.title)}<div class="muted">${esc(CAT_LABEL[e.category] || e.category)}</div></td><td>${esc(e.projectName || "—")}</td><td>${esc(STATUS_LABEL[e.status] || e.status)}</td><td>${esc(gpuLabel(e.gpu) || "—")}</td></tr>`;
        })
        .join("")}</tbody></table>`
    : `<p class="muted">No activity.</p>`;
}

function setupCalendarEvents() {
  $("#calWeek").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-day]");
    if (!btn) return;
    state.calSelected = Number(btn.dataset.day);
    renderCalendarView();
  });
  const shiftWeek = (n) => {
    const d = new Date(state.calWeekStart);
    d.setDate(d.getDate() + 7 * n);
    state.calWeekStart = d.getTime();
    const sel = new Date(state.calSelected);
    sel.setDate(sel.getDate() + 7 * n);
    state.calSelected = sel.getTime();
    refreshCalendar().catch(() => {});
  };
  $("#calPrev").addEventListener("click", () => shiftWeek(-1));
  $("#calNext").addEventListener("click", () => shiftWeek(1));
  $("#calToday").addEventListener("click", () => {
    state.calWeekStart = startOfWeek(Date.now());
    state.calSelected = startOfDay(Date.now());
    refreshCalendar().catch(() => {});
  });
}

// ------------------------------------------------------------------ //
// Cluster (tailnet machines + combined resources)                     //
// ------------------------------------------------------------------ //
function fmtGb(n) {
  if (n == null) return "—";
  if (n >= 1000) return `${(n / 1024).toFixed(1)} TB`;
  if (n >= 100) return `${Math.round(n)} GB`;
  return `${Number(n).toFixed(1).replace(/\.0$/, "")} GB`;
}
function fmtAgo(isoStr) {
  if (!isoStr) return "";
  const min = (Date.now() - Date.parse(isoStr)) / 60_000;
  if (min < 2) return "just now";
  if (min < 60) return `${Math.round(min)} min ago`;
  if (min < 48 * 60) return `${Math.round(min / 60)} h ago`;
  return `${Math.round(min / 1440)} days ago`;
}
function meterRow(name, used, total, { fmt = fmtGb, pct = null } = {}) {
  const p = pct ?? (total ? (100 * used) / total : 0);
  const sev = p >= 90 ? "critical" : p >= 75 ? "warning" : "";
  const flag = sev === "critical" ? `<span class="flag">⛔ Near full</span>` : sev === "warning" ? `<span class="flag">⚠ High</span>` : "";
  const fig = pct != null ? `${Math.round(p)}%` : `${fmt(used)} / ${fmt(total)} · ${Math.round(p)}%`;
  return `<div class="meter-row" title="${esc(`${name}: ${fig}`)}">
    <span class="name">${esc(name)}</span>
    <div class="meter ${sev ? `sev-${sev}` : ""}" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(p)}" aria-label="${esc(name)}"><span style="width:${Math.min(100, Math.max(0, p))}%"></span></div>
    <span class="fig">${fig}${flag}</span>
  </div>`;
}

async function refreshCluster() {
  state.cluster = await api("/api/cluster");
  renderCluster();
}

function renderCluster() {
  const c = state.cluster;
  if (!c) return;
  if (!c.ok || !c.totals) {
    $("#clusterHero").textContent = "—";
    $("#clusterHeroSub").textContent = c.error || "Cluster status unavailable";
    return;
  }
  const t = c.totals;
  const compute = c.nodes.filter((n) => n.kind === "compute");
  const offline = compute.filter((n) => !n.online).map((n) => n.label);
  $("#clusterUpdated").textContent = `Updated ${fmtHm(Date.parse(c.generatedAt))}`;
  $("#clusterHero").textContent = `${t.onlineCompute}/${t.totalCompute}`;
  $("#clusterHeroSub").textContent =
    `machines online` +
    (offline.length ? ` · offline: ${offline.join(", ")}` : "") +
    (t.unknownOnline.length ? ` · online but not reporting: ${t.unknownOnline.join(", ")}` : "");

  $("#clusterTotals").innerHTML = [
    ["CPU threads", String(t.cpuThreads), `across ${t.reporting} machine${t.reporting === 1 ? "" : "s"}`],
    ["Memory", fmtGb(t.ram.totalGb), `${fmtGb(t.ram.usedGb)} in use`],
    ["GPU memory", fmtGb(t.gpu.totalGb), `${t.gpu.count} GPU${t.gpu.count === 1 ? "" : "s"} · ${fmtGb(t.gpu.usedGb)} in use`],
    ["Storage free", fmtGb(t.storage.freeGb), `of ${fmtGb(t.storage.totalGb)}`],
  ]
    .map(([l, v, s]) => `<div class="stat-tile"><div class="lbl">${esc(l)}</div><div class="val">${esc(v)}</div><div class="sub">${esc(s)}</div></div>`)
    .join("");

  $("#clusterMeters").innerHTML = [
    meterRow("Memory in use", t.ram.usedGb, t.ram.totalGb),
    t.gpu.totalGb ? meterRow("GPU memory in use", t.gpu.usedGb, t.gpu.totalGb) : "",
    meterRow("Storage used", t.storage.totalGb - t.storage.freeGb, t.storage.totalGb),
  ].join("");

  $("#clusterNodes").innerHTML = compute
    .map((n) => {
      const r = n.resources;
      const badge = n.online
        ? `<span class="badge badge-ok">Online</span>`
        : `<span class="badge badge-muted">Offline${n.lastSeen ? ` · ${esc(fmtAgo(n.lastSeen))}` : ""}</span>`;
      const meta = [n.os, n.ip, r?.uptimeHours != null ? `up ${fmtMinutes(r.uptimeHours * 60)}` : null, r?.containers ? `${r.containers} containers` : null]
        .filter(Boolean)
        .join(" · ");
      let body = "";
      if (r) {
        body += r.cpu?.loadPct != null ? meterRow(`CPU · ${r.cpu.threads} threads`, 0, 0, { pct: r.cpu.loadPct }) : `<div class="meter-row"><span class="name">CPU</span><span></span><span class="fig">${r.cpu?.threads ?? "?"} threads</span></div>`;
        if (r.ram) body += meterRow("Memory", r.ram.usedGb, r.ram.totalGb);
        for (const g of r.gpus || []) {
          const nm = String(g.name || "GPU").replace(/^NVIDIA GeForce /, "");
          body += meterRow(`${nm}${g.utilizationPct != null ? ` · ${g.utilizationPct}% busy` : ""}${g.temperatureC != null ? ` · ${g.temperatureC}°C` : ""}`, g.usedGb, g.totalGb);
        }
        for (const s of r.storage || []) body += meterRow(`Disk ${s.name}`, s.totalGb - s.freeGb, s.totalGb);
        if (r.cpu?.model) body += `<div class="node-meta" style="margin:8px 0 0">${esc(r.cpu.model)}</div>`;
      } else if (n.online) {
        body = `<div class="node-note">${n.probeError ? `Couldn't read resources: ${esc(n.probeError)}` : "Online, but its resources can't be read yet (no remote access set up)."}</div>`;
      } else {
        body = `<div class="node-note">Not connected. It will count toward the totals when it comes back online.</div>`;
      }
      return `<div class="panel node-card ${n.online ? "" : "offline"}">
        <div class="node-top"><span class="vital-dot ${n.online ? "dot-ok" : "dot-err"}"></span><h3>${esc(n.label)}</h3>${badge}</div>
        <div class="node-role">${esc(n.role)}</div>
        <div class="node-meta">${esc(meta)}</div>
        <div class="meter-list">${body}</div>
      </div>`;
    })
    .join("");

  const clients = c.nodes.filter((n) => n.kind === "client");
  $("#clusterClients").innerHTML = clients.length
    ? clients
        .map((n) => `<span class="client-chip"><span class="vital-dot ${n.online ? "dot-ok" : "dot-err"}"></span>${esc(n.label)} · ${n.online ? "online" : `offline${n.lastSeen ? ` ${esc(fmtAgo(n.lastSeen))}` : ""}`}</span>`)
        .join("")
    : `<span class="muted">None</span>`;
}

function renderClusterAndNextVitals(s) {
  const c = s.cluster;
  if (c) {
    $("#clusterVal").textContent = `${c.onlineCompute}/${c.totalCompute} online`;
    $("#dotCluster").className = `vital-dot ${c.onlineCompute > 0 ? "dot-ok" : "dot-err"}`;
  }
  renderRunningNow(s.nextUp, s.notices);
  const next = (s.nextUp || []).find((e) => e.status !== "running") || (s.nextUp || [])[0];
  if (next) {
    const t = next.status === "running" ? Date.parse(next.end) : Date.parse(next.start);
    $("#nextVal").textContent = `${shortTitle(next)} · ${fmtDayLabel(t) === "Today" ? "" : `${fmtDayLabel(t)} `}${fmtHm(t)}`;
    $("#vitalNext").title = `${next.title}${next.projectName ? ` (${next.projectName})` : ""}`;
  } else {
    $("#nextVal").textContent = "Nothing planned";
  }
}

// ------------------------------------------------------------------ //
// Assistant scorecard, bot status, system health, cleanup, live logs //
// ------------------------------------------------------------------ //
function fmtMs(ms) {
  if (ms == null) return "—";
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} s`;
}
function fmtBytes(b) {
  if (b == null) return "—";
  const gb = b / 1024 ** 3;
  return gb >= 1 ? fmtGb(gb) : `${Math.round(b / 1024 ** 2)} MB`;
}
function fmtRate(bps) {
  if (bps == null) return "—";
  const mb = bps / 1024 ** 2;
  return mb >= 10 ? `${Math.round(mb)} MB/s` : `${mb.toFixed(1)} MB/s`;
}
function scoreBar(value, max = 100, sev = "") {
  const p = value == null ? 0 : Math.max(0, Math.min(100, (100 * value) / max));
  return `<div class="meter meter-thin ${sev}"><span style="width:${p}%"></span></div>`;
}

async function refreshScorecard() {
  state.scorecardData = await api("/api/scorecard");
  renderAssistantScorecard();
  renderBot();
}

function renderAssistantScorecard() {
  const k = state.scorecardData;
  const box = $("#scorecardTable");
  if (!k || !box) return;
  const sc = k.scorecard;
  const rows = sc.rows || [];
  if (!rows.length) {
    box.innerHTML = `<p class="muted">No assistant evaluations yet.</p>`;
    return;
  }
  const lead = sc.leaders || {};
  const star = (field, model) => (lead[field] === model ? ` <span class="lead-star" title="Best of all models">★ best</span>` : "");
  // Speed bar: faster = fuller (500 ms → full, 5 s → empty).
  const speedPct = (ms) => (ms == null ? null : Math.max(0, Math.min(100, 100 - ((ms - 500) / 4500) * 100)));
  box.innerHTML = `
    <table class="scorecard-table">
      <thead><tr><th>Model</th><th>🧠 Memory</th><th>✅ Correctness</th><th>⚡ Speed (typical reply)</th></tr></thead>
      <tbody>
        ${rows
          .map((r) => {
            const tags = [
              r.isChampion ? `<span class="badge badge-ok">Champion</span>` : "",
              r.isLive ? `<span class="badge badge-info">In the bot now</span>` : "",
              r.kind === "assistant" ? `<span class="badge badge-fire">Fine-tuned</span>` : "",
            ].join(" ");
            const mem = r.memory;
            const task = r.task;
            const sp = r.speed;
            const weak = mem?.byCategory
              ? Object.entries(mem.byCategory)
                  .filter(([, c]) => c.accuracy < 70)
                  .map(([name, c]) => `${name.replace(/^[A-Z]_/, "").replace(/2/, " → ")} ${c.accuracy}%`)
              : [];
            return `<tr class="${r.kind === "assistant" ? "row-assistant" : ""}">
              <td><strong>${esc(r.label)}</strong><div class="tag-row">${tags}</div></td>
              <td>${mem ? `<strong>${mem.accuracy}%</strong>${star("memory", r.model)}${scoreBar(mem.accuracy)}<div class="cell-sub">${mem.passed}/${mem.total} cases${weak.length ? ` · weak: ${esc(weak.join(", "))}` : ""}</div>` : `<span class="muted">not tested</span>`}</td>
              <td>${task ? `<strong>${task.score}</strong>${star("task", r.model)}${scoreBar(task.score)}<div class="cell-sub">${task.passed}/${task.total} tasks passed</div>` : `<span class="muted">not tested</span>`}</td>
              <td>${sp ? `<strong>${fmtMs(sp.p50LatencyMs)}</strong>${star("speed", r.model)}${scoreBar(speedPct(sp.p50LatencyMs))}<div class="cell-sub">slowest 5%: ${fmtMs(sp.p95LatencyMs)} · ${sp.avgTokensPerSec ?? "—"} tok/s</div>` : `<span class="muted">—</span>`}</td>
            </tr>`;
          })
          .join("")}
      </tbody>
    </table>`;
  labelTables(box);
  const latest = rows.map((r) => r.memory?.evaluatedAt || r.task?.evaluatedAt).filter(Boolean).sort().pop();
  $("#scorecardUpdated").textContent = latest ? `Last test ${fmtAgo(latest)}` : "";
  const live = rows.find((r) => r.isLive);
  const best = rows.find((r) => r.model === lead.memory);
  $("#scorecardFoot").textContent =
    live && best && live.model !== best.model
      ? `The bot currently answers with ${live.label} (memory ${live.memory?.accuracy ?? "?"}%). ${best.label} remembers better (${best.memory?.accuracy}%) but replies slower (${fmtMs(best.speed?.p50LatencyMs)}).`
      : "Memory = 36 remembering scenarios ×2. Correctness = 8 core task scenarios. Speed = median reply time on the test GPU.";
}

function renderBot() {
  const b = state.scorecardData?.bot;
  if (!b) return;
  const label = { online: "Online", degraded: "Model server down", down: "Bot not running" }[b.state] || b.state;
  $("#botVal").textContent = label;
  $("#dotBot").className = `vital-dot ${b.state === "online" ? "dot-ok" : b.state === "degraded" ? "dot-warn" : "dot-err"}`;
  const badge = $("#botBadge");
  if (!badge) return;
  badge.textContent = b.state === "online" ? "● Online" : b.state === "degraded" ? "⚠ Degraded" : "⛔ Down";
  badge.className = `badge ${b.state === "online" ? "badge-ok" : b.state === "degraded" ? "badge-warn" : "badge-err"}`;
  const liveRow = (state.scorecardData.scorecard?.rows || []).find((r) => r.isLive);
  $("#botTiles").innerHTML = [
    ["Model", b.model || "—", b.modelLoaded ? "loaded on GPU" : "loads on first message"],
    ["Last message", b.lastUserAt ? fmtAgo(b.lastUserAt) : "—", b.lastUserAt ? `${fmtShortDate(b.lastUserAt)}` : ""],
    ["Messages (24 h)", String(b.messages24h ?? "—"), `${b.openTasks ?? "—"} tasks · ${b.memories ?? "—"} memories saved`],
    ["Typical reply", liveRow?.speed ? fmtMs(liveRow.speed.p50LatencyMs) : "—", "from the benchmark"],
    ["Web search", b.searchOk == null ? "Off" : b.searchOk ? "Up" : "Down", b.searchOk === false ? "SearXNG on the mini PC isn't answering" : "SearXNG on the mini PC"],
  ]
    .map(([l, v, s]) => `<div class="stat-tile"><div class="lbl">${esc(l)}</div><div class="val">${esc(v)}</div><div class="sub">${esc(s)}</div></div>`)
    .join("");
  $("#botNote").textContent =
    b.state === "down"
      ? `The bot's log hasn't moved for ${Math.round((b.heartbeatAgeSec || 0) / 60)} min — the FocusAssistant task may have stopped.`
      : b.state === "degraded"
        ? `The bot is running but its model server (${b.ollamaUrl}) isn't answering.`
        : `Heartbeat ${b.heartbeatAgeSec}s ago · model server ${b.ollamaUrl}`;
}

// Small single-series line chart with an optional labelled threshold line.
function lineChart(box, points, { min = 0, max = 100, unit = "", threshold = null, thresholdLabel = "", color = "var(--cat-training)", fmtX = null } = {}) {
  if (!box) return;
  const pts = points.filter((p) => p.v != null);
  if (pts.length < 2) {
    box.innerHTML = `<p class="muted">Not enough data yet.</p>`;
    return;
  }
  const w = Math.max(260, Math.round(box.clientWidth) || 420);
  const h = 150;
  const padL = 34, padR = 10, padT = 12, padB = 22;
  const t0 = pts[0].t, t1 = pts[pts.length - 1].t;
  const x = (t) => padL + ((t - t0) / Math.max(1, t1 - t0)) * (w - padL - padR);
  const y = (v) => padT + (1 - (Math.min(max, Math.max(min, v)) - min) / (max - min)) * (h - padT - padB);
  const line = pts.map((p) => `${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ");
  const last = pts[pts.length - 1];
  const ticks = [min, (min + max) / 2, max];
  const thr = threshold != null
    ? `<line x1="${padL}" x2="${w - padR}" y1="${y(threshold)}" y2="${y(threshold)}" stroke="var(--st-warning)" stroke-dasharray="4 4" stroke-width="1" />
       <text x="${w - padR}" y="${y(threshold) - 4}" text-anchor="end" font-size="10" fill="var(--st-warning)">${esc(thresholdLabel)}</text>`
    : "";
  const fx = fmtX || ((t) => fmtHm(t));
  box.innerHTML = `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(`Latest ${last.v}${unit}`)}">
    ${ticks.map((v) => `<line x1="${padL}" x2="${w - padR}" y1="${y(v)}" y2="${y(v)}" stroke="rgba(165,180,252,0.10)" /><text x="${padL - 6}" y="${y(v) + 3}" text-anchor="end" font-size="10" fill="var(--muted)">${Math.round(v)}${unit}</text>`).join("")}
    ${thr}
    <polyline fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="${line}" />
    <circle cx="${x(last.t)}" cy="${y(last.v)}" r="3.5" fill="${color}" />
    <text x="${padL}" y="${h - 6}" font-size="10" fill="var(--muted)">${esc(fx(t0))}</text>
    <text x="${w - padR}" y="${h - 6}" font-size="10" fill="var(--muted)" text-anchor="end">${esc(fx(t1))} · now ${Math.round(last.v)}${unit}</text>
  </svg>`;
}

async function refreshHealth() {
  state.health = await api("/api/system-health");
  renderHealth();
}

function renderHealth() {
  const hl = state.health;
  if (!hl) return;
  const c = hl.crash || {};
  const weekAgo = Date.now() - 7 * DAY_MS;
  const crashes7 = (c.unexpectedShutdowns || []).filter((t) => Date.parse(t) >= weekAgo).length;
  const tdr7 = (c.gpuDriverResets || []).filter((t) => Date.parse(t) >= weekAgo).length;
  const disk = hl.disk?.latest;
  const cp = hl.checkpoint || {};
  const cpAgeMin = cp.newest ? (Date.now() - Date.parse(cp.newest.at)) / 60_000 : null;

  // Vital pill
  const bad = crashes7 > 0 || tdr7 > 2;
  $("#healthVal").textContent = crashes7 ? `${crashes7} crash${crashes7 > 1 ? "es" : ""} (7 d)` : tdr7 ? `${tdr7} GPU resets (7 d)` : "OK";
  $("#dotHealth").className = `vital-dot ${crashes7 ? "dot-err" : bad ? "dot-warn" : "dot-ok"}`;

  if (!$("#healthTiles")) return;
  $("#healthUpdated").textContent = c.lastBootAt ? `Up since ${fmtShortDate(c.lastBootAt)}` : "";
  $("#healthWarn").innerHTML =
    c.systemDiskBus === "USB"
      ? `<div class="callout callout-warn"><strong>⚠ The system disk is connected over USB.</strong> Heavy disk use has crashed Windows before (USB driver error 0x144). Moving it to a SATA port or an NVMe slot fixes this.</div>`
      : "";
  $("#healthTiles").innerHTML = [
    ["Crashes · 7 days", String(crashes7), crashes7 ? `last ${fmtAgo(c.unexpectedShutdowns[0])}` : "none", crashes7 ? "sev-critical" : ""],
    ["GPU driver resets · 7 days", String(tdr7), tdr7 ? `last ${fmtAgo(c.gpuDriverResets[0])}` : "none", tdr7 > 2 ? "sev-warning" : ""],
    ["System disk", disk ? `${Math.round(disk.busyPct ?? 0)}% busy` : "—", disk ? `read ${fmtRate(disk.readBps)} · write ${fmtRate(disk.writeBps)}` : "sampling…", disk && disk.busyPct >= 90 ? "sev-warning" : ""],
    [
      "Last checkpoint",
      cp.newest ? fmtAgo(cp.newest.at) : "—",
      cp.trainingActive ? (cpAgeMin != null && cpAgeMin > 90 ? "⚠ training is running — a crash now loses progress since then" : "training is running") : "no training running",
      cp.trainingActive && cpAgeMin > 90 ? "sev-warning" : "",
    ],
  ]
    .map(([l, v, s, sev]) => `<div class="stat-tile ${sev}"><div class="lbl">${esc(l)}</div><div class="val">${esc(v)}</div><div class="sub">${esc(s)}</div></div>`)
    .join("");

  lineChart($("#tempChart"), (hl.temps || []).map((p) => ({ t: Date.parse(p.at), v: p.t0 })), { min: 20, max: 100, unit: "°", threshold: 85, thresholdLabel: "alert at 85°" });
  lineChart($("#diskChart"), (hl.disk?.samples || []).map((p) => ({ t: Date.parse(p.at), v: p.busyPct })), { min: 0, max: 100, unit: "%", threshold: 90, thresholdLabel: "saturated", color: "var(--cat-evaluation)" });

  const items = [
    ...(c.unexpectedShutdowns || []).map((t) => ({ t, what: "💥 Crash / unexpected shutdown" })),
    ...(c.bugchecks || []).map((b) => ({ t: b.at, what: `Bugcheck ${b.code || ""}` })),
    ...(c.gpuDriverResets || []).map((t) => ({ t, what: "🖥️ GPU driver reset" })),
  ].sort((a, b) => Date.parse(b.t) - Date.parse(a.t));
  $("#crashList").innerHTML = items.length
    ? `<h3>Last 14 days</h3><ul class="event-list">${items.slice(0, 10).map((i) => `<li><span class="muted">${esc(fmtShortDate(i.t))}</span> ${esc(i.what)}</li>`).join("")}</ul>`
    : `<p class="muted">No crashes or driver resets in the last 14 days.</p>`;
}

async function refreshCleanup(scan = false) {
  const res = scan ? await api("/api/cleanup/scan", { method: "POST", body: { scan: true } }) : await api("/api/cleanup");
  state.cleanup = res;
  renderCleanup();
}

function renderCleanup() {
  const c = state.cleanup;
  if (!c) return;
  const b = c.backup || {};
  $("#backupStatus").innerHTML = b.lastOkAt
    ? `<span class="badge badge-ok">Backed up</span> Last backup to <strong>${esc(b.target || "mini PC")}</strong> ${esc(fmtAgo(b.lastOkAt))} · ${esc(fmtBytes(b.bytes))}${b.lastError ? ` · <span class="badge badge-warn">last try failed: ${esc(b.lastError)}</span>` : ""}`
    : `<span class="badge badge-warn">No backup yet</span> Models, datasets and scores aren't copied anywhere else yet.`;
  const scanRes = c.scan;
  const box = $("#cleanupList");
  if (!scanRes) return;
  if (!scanRes.items.length) {
    box.innerHTML = `<p class="muted">Nothing big to clean up (scanned ${esc(fmtAgo(scanRes.scannedAt))}).</p>`;
    return;
  }
  box.innerHTML = `
    <p class="muted">${scanRes.items.length} items · <strong>${esc(fmtBytes(scanRes.totalBytes))}</strong> can be freed · scanned ${esc(fmtAgo(scanRes.scannedAt))}</p>
    <table>
      <thead><tr><th>What</th><th>Size</th><th>Why it's safe</th><th></th></tr></thead>
      <tbody>${scanRes.items
        .map(
          (i) => `<tr>
            <td><code class="path">${esc(i.path.replace(/^E:\/AI\//, "").replace(/^E:\//, ""))}</code><div class="cell-sub">changed ${esc(fmtAgo(i.modifiedAt))}</div></td>
            <td><strong>${esc(fmtBytes(i.bytes))}</strong></td>
            <td class="muted">${esc(i.why)}</td>
            <td><button class="btn btn-danger btn-sm" data-clean-delete="${esc(i.id)}" data-clean-path="${esc(i.path)}" data-clean-size="${esc(fmtBytes(i.bytes))}">Delete</button></td>
          </tr>`
        )
        .join("")}</tbody>
    </table>`;
  labelTables(box);
}

// Live log modal for external runs
let logTimer = null;
async function loadRunLog(id) {
  try {
    const res = await api(`/api/external-runs/${encodeURIComponent(id)}/log?tail=300`);
    const pre = $("#logModalBody");
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30;
    pre.textContent = res.log || "(log is empty)";
    if (atBottom) pre.scrollTop = pre.scrollHeight;
    $("#logModalState").textContent = res.alive ? "● Running" : "Finished";
    $("#logModalState").className = `badge ${res.alive ? "badge-fire" : "badge-muted"}`;
    $("#logModalStop").classList.toggle("hidden", !res.alive);
    if (!res.alive) stopLogPolling();
  } catch (e) {
    $("#logModalBody").textContent = `Couldn't load the log: ${e.message}`;
  }
}
function stopLogPolling() {
  if (logTimer) clearInterval(logTimer);
  logTimer = null;
}
function openRunLog(id, title) {
  $("#logModal").dataset.runId = id;
  $("#logModalTitle").textContent = title || id;
  $("#logModalBody").textContent = "Loading…";
  $("#logModal").classList.remove("hidden");
  loadRunLog(id).then(() => {
    const pre = $("#logModalBody");
    pre.scrollTop = pre.scrollHeight;
  });
  stopLogPolling();
  logTimer = setInterval(() => loadRunLog(id), 5000);
}
async function stopRun(id, title) {
  if (!confirm(`Stop "${title || id}" now?\n\nIts progress since the last checkpoint is lost, and later steps that depend on it won't run.`)) return;
  try {
    await api(`/api/external-runs/${encodeURIComponent(id)}/stop`, { method: "POST", body: { confirm: true } });
    showToast("Stopped");
    refreshAll().catch(() => {});
    if (!$("#logModal").classList.contains("hidden")) loadRunLog(id);
  } catch (e) {
    showToast(`Couldn't stop it: ${e.message}`);
  }
}

function setupInsightEvents() {
  document.addEventListener("click", async (ev) => {
    const logBtn = ev.target.closest("[data-log]");
    if (logBtn) return openRunLog(logBtn.dataset.log, logBtn.dataset.title);
    const stopBtn = ev.target.closest("[data-stop]");
    if (stopBtn) return stopRun(stopBtn.dataset.stop, stopBtn.dataset.title);
    const del = ev.target.closest("[data-clean-delete]");
    if (del) {
      if (!confirm(`Delete this for good?\n\n${del.dataset.cleanPath}\n\nFrees ${del.dataset.cleanSize}. This can't be undone.`)) return;
      del.disabled = true;
      try {
        const r = await api("/api/cleanup/delete", { method: "POST", body: { id: del.dataset.cleanDelete, confirm: true } });
        showToast(`Freed ${fmtBytes(r.freedBytes)}`);
        await refreshCleanup(false);
      } catch (e) {
        del.disabled = false;
        showToast(`Couldn't delete: ${e.message}`);
      }
    }
  });
  $("#logModalStop")?.addEventListener("click", () => stopRun($("#logModal").dataset.runId, $("#logModalTitle").textContent));
  document.querySelectorAll("[data-close-log]").forEach((b) =>
    b.addEventListener("click", () => {
      $("#logModal").classList.add("hidden");
      stopLogPolling();
    })
  );
  $("#btnCleanupScan")?.addEventListener("click", async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    btn.textContent = "Scanning…";
    try {
      await refreshCleanup(true);
    } catch (e) {
      showToast(`Scan failed: ${e.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = "Scan again";
    }
  });
  document.querySelector('.tab[data-tab="health"]')?.addEventListener("click", () => {
    refreshHealth().catch(() => {});
    refreshCleanup(false).catch(() => {});
  });
  document.querySelector('.tab[data-tab="progress"]')?.addEventListener("click", () => refreshScorecard().catch(() => {}));
}
setupInsightEvents();
if (location.hash === "#health") {
  refreshHealth().catch(() => {});
  refreshCleanup(false).catch(() => {});
}

// Add to Home Screen: the service worker keeps the last screen available when the desktop is offline.
if ("serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}
