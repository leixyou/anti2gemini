/**
 * Strict HTML escaping for all dynamic strings before DOM insertion.
 */
export function escapeHtml(value) {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Format an ISO timestamp as a concise relative age ("just now", "12s ago", "4m ago", "2h ago").
 */
export function formatRelativeTime(iso, nowMs = Date.now()) {
  if (!iso) return "—";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "—";
  const diffSec = Math.max(0, Math.round((nowMs - ts) / 1000));
  if (diffSec < 3) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ${diffMin % 60}m ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

/**
 * Format elapsed duration between startedAt (or queuedAt) and endAt (or now).
 */
export function formatDuration(startIso, endIso, nowMs = Date.now()) {
  if (!startIso) return "—";
  const start = Date.parse(startIso);
  if (Number.isNaN(start)) return "—";
  const end = endIso ? Date.parse(endIso) : nowMs;
  if (Number.isNaN(end)) return "—";
  const sec = Math.max(0, Math.round((end - start) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return `${m}m ${s}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

/**
 * Extract basename from a POSIX path.
 */
export function pathBasename(p) {
  if (!p) return "—";
  const trimmed = String(p).replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  return idx >= 0 ? trimmed.slice(idx + 1) || "/" : trimmed;
}

/**
 * Resolve a relative or absolute file path against a worker workspace_dir or swarm repo_dir.
 */
export function resolveWorkspaceFilePath(fileRef, workerWorkspaceDir, swarmRepoDir) {
  const raw = typeof fileRef === "string" ? fileRef : fileRef?.path || fileRef?.name || "";
  const cleaned = String(raw).trim();
  if (!cleaned) return null;
  if (cleaned.startsWith("/")) {
    return normalizePosixPath(cleaned);
  }
  const base = (workerWorkspaceDir || swarmRepoDir || "").trim().replace(/\/+$/, "");
  if (!base) return null;
  return normalizePosixPath(`${base}/${cleaned.replace(/^\.\/+/, "")}`);
}

function normalizePosixPath(p) {
  const isAbs = p.startsWith("/");
  const parts = p.split("/");
  const out = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      out.pop();
    } else {
      out.push(part);
    }
  }
  return (isAbs ? "/" : "") + out.join("/");
}

/**
 * Safe, XSS-proof Markdown renderer supporting fenced code blocks, headings,
 * blockquotes, unordered/ordered lists, horizontal rules, inline code, bold, and italics.
 * Every text fragment is strictly passed through escapeHtml().
 */
export function renderSafeMarkdown(markdown) {
  if (!markdown || !String(markdown).trim()) {
    return `<div class="empty-inline">No output recorded yet.</div>`;
  }

  const normalized = String(markdown).replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const htmlParts = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // 1. Fenced code block ```lang
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})\s*([^\s`~]*)\s*$/);
    if (fenceMatch) {
      const fence = fenceMatch[1];
      const lang = fenceMatch[2] || "";
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // skip closing fence
      const escapedCode = escapeHtml(codeLines.join("\n"));
      const langBadge = lang ? `<span class="md-code-lang">${escapeHtml(lang)}</span>` : "";
      htmlParts.push(
        `<div class="md-code-wrap">${langBadge}<pre class="md-pre"><code>${escapedCode}</code></pre></div>`
      );
      continue;
    }

    // 2. Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 3. Heading # .. ####
    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = Math.min(4, headingMatch[1].length);
      htmlParts.push(`<h${level} class="md-h${level}">${renderInlineMarkdown(headingMatch[2].trim())}</h${level}>`);
      i += 1;
      continue;
    }

    // 4. Horizontal rule
    if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) {
      htmlParts.push(`<hr class="md-hr" />`);
      i += 1;
      continue;
    }

    // 5. Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      htmlParts.push(
        `<blockquote class="md-quote">${quoteLines.map((q) => renderInlineMarkdown(q)).join("<br />")}</blockquote>`
      );
      continue;
    }

    // 6. Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ""));
        i += 1;
      }
      htmlParts.push(
        `<ul class="md-ul">${items.map((item) => `<li>${renderInlineMarkdown(item)}</li>`).join("")}</ul>`
      );
      continue;
    }

    // 7. Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
        i += 1;
      }
      htmlParts.push(
        `<ol class="md-ol">${items.map((item) => `<li>${renderInlineMarkdown(item)}</li>`).join("")}</ol>`
      );
      continue;
    }

    // 8. Paragraph (collect consecutive plain lines)
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(`{3,}|~{3,})/.test(lines[i]) &&
      !/^(#{1,4})\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    htmlParts.push(`<p class="md-p">${paraLines.map((l) => renderInlineMarkdown(l)).join("<br />")}</p>`);
  }

  return `<div class="md-content">${htmlParts.join("")}</div>`;
}

/**
 * Safe inline Markdown formatter: extracts inline `code` spans into placeholders first,
 * escapes all text via escapeHtml(), then formats **bold**, *italic*, and restores code spans.
 */
function renderInlineMarkdown(rawLine) {
  const codeTokens = [];
  const tokenized = String(rawLine).replace(/`([^`]+)`/g, (_, code) => {
    const idx = codeTokens.length;
    codeTokens.push(`<code class="md-inline-code">${escapeHtml(code)}</code>`);
    return `\u0000CODE_${idx}\u0000`;
  });

  let safe = escapeHtml(tokenized);

  // Bold: **text** or __text__
  safe = safe.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  safe = safe.replace(/__([^_]+)__/g, "<strong>$1</strong>");

  // Italic: *text* (avoid matching inside words)
  safe = safe.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, "$1<em>$2</em>");

  // Restore escaped inline code tokens
  safe = safe.replace(/\u0000CODE_(\d+)\u0000/g, (_, idx) => codeTokens[Number(idx)] || "");
  return safe;
}

/**
 * Render a syntax-highlighted unified git diff with file headers, @@ hunk headers,
 * + additions, - deletions, and context lines. Strictly HTML-escaped.
 */
export function renderUnifiedDiff(diffText, { wrap = false } = {}) {
  if (!diffText || !String(diffText).trim()) {
    return `<div class="diff-empty">No unified diff changes to display.</div>`;
  }

  const lines = String(diffText).replace(/\r\n/g, "\n").split("\n");
  const rows = [];
  let oldLine = 0;
  let newLine = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (i === lines.length - 1 && line === "") continue;

    let cls = "diff-ctx";
    let gutterOld = "";
    let gutterNew = "";

    if (line.startsWith("diff --git ")) {
      cls = "diff-file-hdr";
      oldLine = 0;
      newLine = 0;
    } else if (
      line.startsWith("index ") ||
      line.startsWith("new file mode") ||
      line.startsWith("deleted file mode") ||
      line.startsWith("similarity index") ||
      line.startsWith("rename from") ||
      line.startsWith("rename to") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ")
    ) {
      cls = "diff-meta";
    } else if (line.startsWith("@@")) {
      cls = "diff-hunk";
      const m = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
      if (m) {
        oldLine = Number.parseInt(m[1], 10);
        newLine = Number.parseInt(m[2], 10);
      }
      gutterOld = "⋯";
      gutterNew = "⋯";
    } else if (line.startsWith("+")) {
      cls = "diff-add";
      gutterNew = newLine > 0 ? String(newLine++) : "+";
    } else if (line.startsWith("-")) {
      cls = "diff-del";
      gutterOld = oldLine > 0 ? String(oldLine++) : "-";
    } else if (line.startsWith("\\ No newline")) {
      cls = "diff-meta";
    } else {
      if (oldLine > 0) gutterOld = String(oldLine++);
      if (newLine > 0) gutterNew = String(newLine++);
    }

    rows.push(
      `<div class="diff-line ${cls}"><span class="diff-ln">${gutterOld}</span><span class="diff-ln">${gutterNew}</span><span class="diff-code">${escapeHtml(line) || " "}</span></div>`
    );
  }

  return `<div class="diff-table ${wrap ? "diff-wrap" : ""}">${rows.join("")}</div>`;
}

/**
 * Copy text to clipboard gracefully inside sandboxed iframes (with fallback).
 */
export async function tryCopyText(text) {
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "readonly");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return Boolean(ok);
  } catch {
    return false;
  }
}
