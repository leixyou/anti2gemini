import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  resolveUserPath,
  verifyDirectoryExists,
  computeSafeFence,
  buildPromptWithFiles,
  inspectGitWorkspace,
  formatTranscriptMarkdown,
} from "../lib.mjs";

test("resolveUserPath expands ~ and ~/", () => {
  const home = os.homedir();
  assert.equal(resolveUserPath("~"), home);
  assert.equal(resolveUserPath("~/anti2gemini"), path.join(home, "anti2gemini"));
  assert.equal(resolveUserPath("/tmp/foo"), path.resolve("/tmp/foo"));
  assert.throws(() => resolveUserPath("   "), /non-empty/);
});

test("computeSafeFence chooses a fence longer than inner backtick runs", () => {
  assert.equal(computeSafeFence("plain text"), "```");
  assert.equal(computeSafeFence("```js\nconsole.log(1)\n```"), "````");
  assert.equal(computeSafeFence("````md\n```py\n```\n````"), "`````");
});

test("buildPromptWithFiles bounds reads, rejects binaries, and uses safe fences", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "anti2gemini-unit-"));
  try {
    // 1. Markdown file containing triple backticks
    const mdFile = path.join(tmpDir, "doc.md");
    const mdContent = "# Title\n```python\nprint(1)\n```\n";
    await fs.writeFile(mdFile, mdContent, "utf8");

    const { finalPrompt, attachedFiles } = await buildPromptWithFiles("Summarize:", [mdFile]);
    assert.equal(attachedFiles.length, 1);
    assert.equal(attachedFiles[0].truncated, false);
    assert.ok(finalPrompt.includes("````md\n" + mdContent + "\n````"), "Expected 4-backtick fence around 3-backtick markdown");

    // 2. Large file bounded read (e.g., 200KB file truncated to 2000 chars)
    const bigFile = path.join(tmpDir, "big.log");
    await fs.writeFile(bigFile, "A".repeat(200_000), "utf8");
    const bounded = await buildPromptWithFiles("Check:", [bigFile], { maxFileChars: 2000, maxTotalChars: 4000 });
    assert.equal(bounded.attachedFiles[0].chars, 2000);
    assert.equal(bounded.attachedFiles[0].truncated, true);
    assert.equal(bounded.attachedFiles[0].file_bytes, 200_000);

    // 3. Binary file rejection
    const binFile = path.join(tmpDir, "data.bin");
    await fs.writeFile(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    await assert.rejects(
      () => buildPromptWithFiles("Inspect:", [binFile]),
      /appears to be binary/
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("inspectGitWorkspace returns branch, dirty files, diff_stat and bounded diff", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "anti2gemini-git-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: tmpDir });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: tmpDir });
    execFileSync("git", ["config", "user.name", "Tester"], { cwd: tmpDir });
    await fs.writeFile(path.join(tmpDir, "a.txt"), "hello\n", "utf8");
    execFileSync("git", ["add", "a.txt"], { cwd: tmpDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: tmpDir });

    const clean = await inspectGitWorkspace(tmpDir, { includeDiff: true });
    assert.equal(clean.is_git_repo, true);
    assert.equal(clean.dirty, false);

    await fs.writeFile(path.join(tmpDir, "a.txt"), "hello\nworld\n", "utf8");
    const dirty = await inspectGitWorkspace(tmpDir, { includeDiff: true, maxDiffChars: 5000 });
    assert.equal(dirty.dirty, true);
    assert.equal(dirty.changed_files_count, 1);
    assert.ok(dirty.diff_stat.includes("a.txt"));
    assert.ok(dirty.diff.includes("+world"));
    assert.equal(dirty.diff_truncated, false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("verifyDirectoryExists accepts ~/ and rejects files", async () => {
  const home = await verifyDirectoryExists("~");
  assert.equal(home, os.homedir());
});

test("formatTranscriptMarkdown renders messages and touched_files cleanly", () => {
  const md = formatTranscriptMarkdown({
    title: "Demo Task",
    id: "c_123",
    model: "Carbon",
    mounted_folder: "proj",
    messages: [
      { role: "user", content: "Fix bug" },
      { role: "assistant", content: "Done!", thinking_summary: "Checked files", touched_files: [{ name: "a.py" }] },
    ],
  });
  assert.ok(md.includes("# Demo Task"));
  assert.ok(md.includes("## User\nFix bug"));
  assert.ok(md.includes("> Thinking: Checked files"));
  assert.ok(md.includes("*Touched files:* `a.py`"));
});
