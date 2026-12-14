import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runPrune } from "../src/pruner.mjs";

function writeDummyFile(filePath, sizeBytes = 1024) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.alloc(sizeBytes, 65));
}

test("pruner protects champion & recent versions, removes intermediate & expired artifacts", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tc-prune-test-"));
  const outputsDir = path.join(root, "outputs");
  const tmpDir = path.join(root, "tmp");

  try {
    // v1 = active champion (older than keepLastVersions=2, MUST still be protected!)
    writeDummyFile(path.join(outputsDir, "domain-writer-v1", "model.gguf"), 2000);
    writeDummyFile(path.join(outputsDir, "domain-writer-v1", "merged", "weights.safetensors"), 4000);
    // v2 = expired non-champion version
    writeDummyFile(path.join(outputsDir, "domain-writer-v2", "model.gguf"), 3000);
    // v3 = older kept version (checkpoints + f16 should be removed, gguf kept)
    writeDummyFile(path.join(outputsDir, "domain-writer-v3", "model.gguf"), 2500);
    writeDummyFile(path.join(outputsDir, "domain-writer-v3", "checkpoints", "ckpt.bin"), 1500);
    writeDummyFile(path.join(outputsDir, "domain-writer-v3", "domain-writer-v3-f16.gguf"), 3500);
    // v4 = newest version (gguf & checkpoints kept; merged deleted)
    writeDummyFile(path.join(outputsDir, "domain-writer-v4", "model.gguf"), 2500);
    writeDummyFile(path.join(outputsDir, "domain-writer-v4", "checkpoints", "ckpt.bin"), 1500);

    // Expired temp file (> 24h)
    const oldTmp = path.join(tmpDir, "old.tmp");
    writeDummyFile(oldTmp, 500);
    const oldTime = new Date(Date.now() - 48 * 3600 * 1000);
    fs.utimesSync(oldTmp, oldTime, oldTime);

    const removedTags = [];
    const specs = [
      {
        projectId: "domain-writer",
        outputsDir,
        keepLastVersions: 2,
        championModel: "domain-writer-v1",
        ollamaTagForDir: (d) => d,
      },
    ];

    // 1. Dry-run must NOT delete anything
    const dryRes = await runPrune({
      dryRun: true,
      projectSpecs: specs,
      tempDirs: [tmpDir],
      ollamaRm: async (tag) => removedTags.push(tag),
    });
    assert.equal(dryRes.dryRun, true);
    assert.ok(dryRes.freedBytes > 0);
    assert.equal(removedTags.length, 0);
    assert.equal(fs.existsSync(path.join(outputsDir, "domain-writer-v2")), true);
    assert.equal(fs.existsSync(oldTmp), true);

    // 2. Real prune
    const realRes = await runPrune({
      dryRun: false,
      projectSpecs: specs,
      tempDirs: [tmpDir],
      ollamaRm: async (tag) => removedTags.push(tag),
    });
    assert.equal(realRes.dryRun, false);
    assert.deepEqual(removedTags, ["domain-writer-v2"]);
    // Protected: champion v1 gguf, kept v3 gguf, newest v4 gguf + checkpoints
    assert.equal(fs.existsSync(path.join(outputsDir, "domain-writer-v1", "model.gguf")), true);
    assert.equal(fs.existsSync(path.join(outputsDir, "domain-writer-v1", "merged")), false);
    assert.equal(fs.existsSync(path.join(outputsDir, "domain-writer-v2")), false);
    assert.equal(fs.existsSync(path.join(outputsDir, "domain-writer-v3", "model.gguf")), true);
    assert.equal(fs.existsSync(path.join(outputsDir, "domain-writer-v3", "checkpoints")), false);
    assert.equal(fs.existsSync(path.join(outputsDir, "domain-writer-v3", "domain-writer-v3-f16.gguf")), false);
    assert.equal(fs.existsSync(path.join(outputsDir, "domain-writer-v4", "checkpoints", "ckpt.bin")), true);
    assert.equal(fs.existsSync(oldTmp), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
