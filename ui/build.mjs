import esbuild from "esbuild";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(__dirname, "src");
const distDir = path.join(__dirname, "dist");
const outFile = path.join(distDir, "swarm-panel.html");

async function build() {
  await fs.mkdir(distDir, { recursive: true });

  const [templateHtml, jsBuild, cssBuild] = await Promise.all([
    fs.readFile(path.join(srcDir, "template.html"), "utf8"),
    esbuild.build({
      entryPoints: [path.join(srcDir, "app.js")],
      bundle: true,
      write: false,
      format: "iife",
      platform: "browser",
      target: ["es2022"],
      minify: true,
      legalComments: "none",
      charset: "utf8",
    }),
    esbuild.build({
      entryPoints: [path.join(srcDir, "styles.css")],
      bundle: true,
      write: false,
      minify: true,
      legalComments: "none",
      charset: "utf8",
    }),
  ]);

  const rawJs = jsBuild.outputFiles[0].text.trim();
  const rawCss = cssBuild.outputFiles[0].text.trim();

  // Prevent accidental closing of inline <script> or <style> tags inside string literals
  const safeJs = rawJs.replace(/<\/script/gi, "<\\/script");
  const safeCss = rawCss.replace(/<\/style/gi, "<\\/style");

  if (!templateHtml.includes("/*__INLINE_CSS__*/")) {
    throw new Error("template.html is missing /*__INLINE_CSS__*/ placeholder");
  }
  if (!templateHtml.includes("/*__INLINE_JS__*/")) {
    throw new Error("template.html is missing /*__INLINE_JS__*/ placeholder");
  }

  // Use function replacers so '$' sequences in minified JS/CSS are never interpreted
  const finalHtml = templateHtml
    .replace("/*__INLINE_CSS__*/", () => safeCss)
    .replace("/*__INLINE_JS__*/", () => safeJs);

  // Strict CSP & bundle sanity checks
  if (/<script[^>]+src=["']https?:/i.test(finalHtml)) {
    throw new Error("CSP violation: external <script src> detected in output");
  }
  if (/<link[^>]+href=["']https?:/i.test(finalHtml)) {
    throw new Error("CSP violation: external <link href> detected in output");
  }

  await fs.writeFile(outFile, finalHtml, "utf8");
  const sizeKb = (Buffer.byteLength(finalHtml, "utf8") / 1024).toFixed(1);
  console.log(`Built ${path.relative(__dirname, outFile)} (${sizeKb} KB)`);
}

build().catch((err) => {
  console.error("Build failed:", err);
  process.exit(1);
});
