# Local AI Dojo

A zero-dependency, self-hosted **local LLM training hub, fair-queue GPU scheduler, benchmark dashboard, and hardware monitor** built on Node.js 22+ (native `node:sqlite`) and vanilla web UI.

Train, evaluate, promote, and monitor multiple local fine-tuned models (QLoRA SFT, DPO, GRPO, GGUF/Ollama) on your own workstation without cloud lock-in.

## Interface & Live Training Arena

![Local AI Dojo — Live Training Arena & Animated Mascot](docs/screenshots/dojo-training-arena.png)

| AI Squad & Fair Queue | Weekly Calendar & Schedule |
|---|---|
| ![AI Squad & Queue](docs/screenshots/dojo-characters.png) | ![Calendar & Schedule](docs/screenshots/calendar.png) |

| Benchmark Trends & Evaluated Models |
|---|
| ![Scores & Benchmarks](docs/screenshots/scores.png) |

## Features

- **Fair-Queue GPU Scheduler** — Runs one training job at a time on your training GPU with automatic VRAM/RAM/disk preflight checks, configurable `maxRuntimeMinutes` timeouts, and dry-run readiness verification.
- **Live Hardware & Thermal Monitor** — Tracks GPU VRAM, utilization, temperature history (24h chart), power draw, RAM, disk space, and Ollama health. Includes [scripts/set-gpu-power-cap.ps1](scripts/set-gpu-power-cap.ps1) to cap NVIDIA GPU wattage and prevent thermal resets during long runs.
- **Benchmarks & Promotion Gates** — Tracks challenger vs. champion eval scores, latency, and automatic promotion history per project.
- **Research Rotation & Quarantine** — Supports automated dataset strategy rotation with cooldowns, novelty/leakage guards, and one-click batch quarantine.
- **Universal Project Adapter** — Bring any training script (`.ps1`, `.sh`, `.py`, `.mjs`, or WSL) via [config/projects.json](config/projects.json); print `[TC_RESULT] {...}` for structured metric capture.
- **CLI + Web Dashboard + Optional Slack Alerts** — Manage jobs from the browser (`http://127.0.0.1:4700`), CLI (`npm run cli -- status`), or Slack notifications.

## Quick Start

**Requirements:** Node.js `>= 22.0.0` (uses built-in `node:sqlite`, zero `npm install` needed).

```bash
git clone https://github.com/ai-dojo-labs/local-ai-dojo.git
cd local-ai-dojo
cp .env.example .env
npm start
```

Open **http://127.0.0.1:4700** in your browser.

### CLI Commands

```bash
npm run cli -- status
npm run cli -- queue
npm run cli -- enqueue chat-assistant --dry-run
npm run cli -- logs <jobId> --tail 100
npm run cli -- preflight
```

### Configuring Your Own Models

1. Edit [config/projects.json](config/projects.json) to point `paths.script`, `paths.outputsDir`, and `paths.historyFile` at your training scripts.
2. Optionally pin `TRAINING_GPU_UUID` and `INFERENCE_GPU_UUID` in `.env` (leave blank to auto-detect via `nvidia-smi`).
3. On Windows, cap your training GPU wattage (e.g. 120W on an RTX 3060) from an Administrator PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\set-gpu-power-cap.ps1 -Rtx3060Watts 120 -InstallStartupTask
```

## Running Tests

```bash
npm test
```

## License

MIT — see [LICENSE](LICENSE).
