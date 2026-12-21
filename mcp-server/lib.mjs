import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const execFileAsync = promisify(execFile);

/**
 * Expand leading `~` or `~/` to the user's home directory before resolving.
 */
export function resolveUserPath(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new Error("Path must be a non-empty string.");
  }
  const trimmed = rawPath.trim();
  if (trimmed === "~") {
    return os.homedir();
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.resolve(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

/**
 * Verify a local directory exists and return its expanded absolute path.
 */
export async function verifyDirectoryExists(dirPath) {
  const resolved = resolveUserPath(dirPath);
  const st = await fs.stat(resolved);
  if (!st.isDirectory()) {
    throw new Error(`Path is not a directory: ${resolved}`);
  }
  return resolved;
}

/**
 * Compute a Markdown code fence strictly longer than any contiguous backtick run in `text`.
 */
export function computeSafeFence(text) {
  let maxRun = 2;
  const matches = text.match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxRun) maxRun = m.length;
    }
  }
  return "`".repeat(maxRun + 1);
}

/**
 * Read at most `maxChars` UTF-8 characters from a file without loading giant files completely into memory.
 */
async function readBoundedTextFile(resolvedPath, maxChars) {
  const stat = await fs.stat(resolvedPath);
  if (!stat.isFile()) {
    throw new Error(`Not a regular file: ${resolvedPath}`);
  }

  // Upper bound on UTF-8 bytes needed for `maxChars` characters (max 4 bytes/codepoint + small margin)
  const maxBytesToRead = Math.min(stat.size, Math.max(8192, maxChars * 4 + 64));
  const fh = await fs.open(resolvedPath, "r");
  let buf;
  try {
    buf = Buffer.allocUnsafe(maxBytesToRead);
    let offset = 0;
    while (offset < maxBytesToRead) {
      const { bytesRead } = await fh.read(buf, offset, maxBytesToRead - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    buf = buf.subarray(0, offset);
  } finally {
    await fh.close();
  }

  // Reject binary files (NUL byte in first 8KB)
  const probeLen = Math.min(buf.length, 8192);
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0) {
      throw new Error(
        `File appears to be binary and cannot be embedded as text: ${resolvedPath}. Convert it to text/markdown first.`
      );
    }
  }

  let text = buf.toString("utf8");
  const readLessThanFullFile = buf.length < stat.size;
  let truncated = readLessThanFullFile;
  if (text.length > maxChars) {
    text = text.slice(0, maxChars);
    truncated = true;
  }

  return {
    text,
    chars: text.length,
    fileBytes: stat.size,
    truncated,
  };
}

/**
 * Load local UTF-8 text files safely (bounded read + dynamic Markdown fences) and bundle them into the prompt.
 */
export async function buildPromptWithFiles(
  prompt,
  filePaths = [],
  { maxFileChars = 80_000, maxTotalChars = 160_000 } = {}
) {
  if (!filePaths || filePaths.length === 0) {
    return { finalPrompt: prompt, attachedFiles: [] };
  }

  const sections = [];
  const attachedFiles = [];
  let totalUsed = 0;

  for (const rawPath of filePaths) {
    const resolved = resolveUserPath(rawPath);
    const remainingBudget = Math.max(0, maxTotalChars - totalUsed);
    const allowed = Math.min(maxFileChars, remainingBudget);

    if (allowed <= 0) {
      throw new Error(`Total attached file character budget (${maxTotalChars}) exceeded before reading ${resolved}.`);
    }

    const { text, chars, fileBytes, truncated } = await readBoundedTextFile(resolved, allowed);
    totalUsed += chars;

    const ext = path.extname(resolved).replace(/^\./, "") || "text";
    const fileLabel = path.basename(resolved);
    const fence = computeSafeFence(text);
    const header = truncated
      ? `### File: ${fileLabel} (${resolved}) [truncated to ${chars} chars from ${fileBytes} bytes]`
      : `### File: ${fileLabel} (${resolved})`;
    sections.push(`${header}\n${fence}${ext}\n${text}\n${fence}`);
    attachedFiles.push({
      path: resolved,
      chars,
      file_bytes: fileBytes,
      truncated,
    });
  }

  const finalPrompt = `${prompt}\n\n---\nAttached local file(s) for context:\n\n${sections.join("\n\n")}`;
  return { finalPrompt, attachedFiles };
}

/**
 * Non-destructive read-only Git summary (plus optional bounded diff) for a workspace directory.
 */
export async function inspectGitWorkspace(dirPath, { includeDiff = false, maxDiffChars = 8000 } = {}) {
  try {
    const resolved = resolveUserPath(dirPath);
    const { stdout: branchOut } = await execFileAsync("git", ["-C", resolved, "rev-parse", "--abbrev-ref", "HEAD"], {
      timeout: 5000,
    });
    const { stdout: statusOut } = await execFileAsync("git", ["-C", resolved, "status", "--porcelain"], {
      timeout: 5000,
    });
    const changed = statusOut
      .split("\n")
      .map((l) => l.trimEnd())
      .filter(Boolean);

    const summary = {
      is_git_repo: true,
      branch: branchOut.trim(),
      dirty: changed.length > 0,
      changed_files_count: changed.length,
      changed_files: changed.slice(0, 50),
    };

    if (includeDiff && changed.length > 0) {
      try {
        const { stdout: statOut } = await execFileAsync("git", ["-C", resolved, "diff", "--stat"], {
          timeout: 5000,
        });
        const { stdout: diffOut } = await execFileAsync("git", ["-C", resolved, "diff"], {
          timeout: 5000,
          maxBuffer: 2 * 1024 * 1024,
        });
        if (statOut.trim()) {
          summary.diff_stat = statOut.trim();
        }
        if (diffOut.trim()) {
          if (diffOut.length > maxDiffChars) {
            summary.diff = diffOut.slice(0, maxDiffChars) + `\n... [truncated at ${maxDiffChars}/${diffOut.length} chars]`;
            summary.diff_truncated = true;
          } else {
            summary.diff = diffOut;
            summary.diff_truncated = false;
          }
        }
      } catch {
        // Non-fatal: still return branch & changed_files
      }
    }

    return summary;
  } catch {
    return { is_git_repo: false };
  }
}

/**
 * Format a conversation transcript JSON payload into readable Markdown for optional `output_file` saving.
 */
export function formatTranscriptMarkdown(data) {
  const title = data.title || data.conversation_title || "Gemini Conversation";
  const convId = data.id || data.conversation_id || "";
  const lines = [`# ${title}`];
  if (convId) lines.push(`- Conversation ID: \`${convId}\``);
  if (data.model) lines.push(`- Model: \`${data.model}\``);
  if (data.mounted_folder) lines.push(`- Mounted Folder: \`${data.mounted_folder}\``);
  lines.push("");

  for (const msg of data.messages || []) {
    const heading = msg.role === "user" ? "## User" : "## Gemini";
    lines.push(heading);
    if (msg.thinking_summary) {
      lines.push(`> Thinking: ${msg.thinking_summary}`);
      lines.push("");
    }
    lines.push(msg.content || "");
    if (Array.isArray(msg.touched_files) && msg.touched_files.length > 0) {
      lines.push("");
      lines.push(`*Touched files:* ${msg.touched_files.map((f) => `\`${f.name}\``).join(", ")}`);
    }
    lines.push("");
  }
  return lines.join("\n").trim() + "\n";
}
