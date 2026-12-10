#!/usr/bin/env node
// frontend_archive.mjs
//
// Helper used by iac/scripts/build-and-upload-fe.sh to prepare the deployable
// frontend archive (frontend-build.tar.gz).
//
// The production build (react-scripts) emits browser source maps next to the
// minified bundles and adds `//# sourceMappingURL=...` references. Those maps
// must only leave the workspace through the Sentry upload
// (`yarn run sentry:sourcemaps`), never inside the site archive that is
// deployed to Cloud Storage / Artifact Registry.
//
// This module:
//   1. copies the built tree into a staging directory,
//   2. removes every *.map file from the staging tree,
//   3. strips source-map directive comments from JS/CSS/HTML assets
//      (including inline `sourceMappingURL=data:` maps),
//   4. verifies that no map file or map directive remains,
//   5. snapshots the *mapping materials* of the release (the post-inject
//      build JS together with the *.map files that were uploaded to Sentry)
//      into a local analysis store so `yarn analyze --json` can attribute the
//      bytes of the last successfully accepted archive offline,
//   6. flips the `current.json` pointer only after the archive receiver has
//      accepted the upload (see the `activate` command).
//
// It is dependency free and is also covered by
// iac/scripts/tests/frontend_archive.test.mjs (`node --test`).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TEXT_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".css", ".html", ".htm"]);

// A whole-line JavaScript/TypeScript source-map directive:
//   //# sourceMappingURL=main.abc.js.map
//   //@ sourceMappingURL=...
const STANDALONE_LINE_DIRECTIVE = /^[ \t]*\/\/[#@][ \t]*sourceMappingURL\b[^\r\n]*$/;

// A source-map directive trailing a line of code, e.g.
//   someCode(); //# sourceMappingURL=main.abc.js.map
const INLINE_LINE_DIRECTIVE = /[ \t]*\/\/[#@][ \t]*sourceMappingURL\b[^\r\n]*/g;

// A CSS/HTML block-comment directive:
//   /*# sourceMappingURL=main.abc.css.map */
const BLOCK_DIRECTIVE = /\/\*[#@]?[ \t]*sourceMappingURL\b[\s\S]*?\*\//g;

// Any remaining inline data-map payload marker.
const INLINE_DATA_MAP = /sourceMappingURL\s*=\s*data:(?:application\/json|text\/json)?[^"' )\r\n]*/g;

// Detects any still-present map pointer after stripping. Used by verification.
const LEFTOVER_DIRECTIVE = /(?:\/\/|\/\*)[#@]?[ \t]*sourceMappingURL\b|sourceMappingURL\s*=\s*data:/;

/**
 * Remove every source-map directive comment from the content of a text asset.
 * Only comments that explicitly point at (or embed) a source map are removed;
 * ordinary code or string literals mentioning the phrase are untouched.
 *
 * @param {string} content
 * @returns {string}
 */
export function stripSourceMappingReferences(content) {
  if (typeof content !== "string" || !content.includes("sourceMappingURL")) {
    return content;
  }

  let result = content;

  // CSS/HTML block comments first (the CSS build tail is `/*# ... */`).
  result = result.replace(BLOCK_DIRECTIVE, "");

  // Standalone `//# ...` lines (the webpack/CRA bundle tail). Splitting on the
  // line ending keeps the removal independent of LF/CRLF.
  result = result
    .split(/\r\n|\r|\n/)
    .filter((line) => !STANDALONE_LINE_DIRECTIVE.test(line))
    .join("\n");

  // Directives trailing code on the same line (and any leftover form).
  result = result.replace(INLINE_LINE_DIRECTIVE, "");

  // Defense in depth for inline data maps whose surrounding comment was kept.
  result = result.replace(INLINE_DATA_MAP, "");

  return result;
}

/**
 * Recursively list every file under `rootDir` as an absolute path, sorted.
 *
 * @param {string} rootDir
 * @returns {string[]}
 */
export function walkFiles(rootDir) {
  const output = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(absolute);
      } else if (entry.isFile()) {
        output.push(absolute);
      }
    }
  };
  walk(rootDir);
  return output.sort();
}

/**
 * Scan a tree for source-map directives that survived sanitization.
 *
 * @param {string} rootDir
 * @returns {Array<{ file: string, match: string }>}
 */
export function findRemainingDirectives(rootDir) {
  const problems = [];
  for (const file of walkFiles(rootDir)) {
    const ext = path.extname(file).toLowerCase();
    if (!TEXT_EXTENSIONS.has(ext) && !file.endsWith(".map")) {
      continue;
    }
    const content = fs.readFileSync(file, "utf8");
    const lines = content.split(/\r\n|\r|\n/);
    lines.forEach((line, index) => {
      if (LEFTOVER_DIRECTIVE.test(line)) {
        problems.push({ file: path.relative(rootDir, file), line: index + 1, snippet: line.trim().slice(0, 200) });
      }
    });
  }
  return problems;
}

/**
 * Remove all *.map files and strip map directives from text assets in `rootDir`.
 * The directory is modified in place (typically a throwaway staging copy).
 *
 * @param {string} rootDir
 * @returns {{ removedMaps: string[], strippedReferences: string[], remainingDirectives: Array }}
 */
export function sanitizeArchiveTree(rootDir) {
  const removedMaps = [];
  const strippedReferences = [];

  for (const file of walkFiles(rootDir)) {
    const relative = path.relative(rootDir, file);

    if (file.endsWith(".map")) {
      fs.rmSync(file, { force: true });
      removedMaps.push(relative);
      continue;
    }

    const ext = path.extname(file).toLowerCase();
    if (!TEXT_EXTENSIONS.has(ext)) {
      continue;
    }

    const original = fs.readFileSync(file, "utf8");
    const cleaned = stripSourceMappingReferences(original);
    if (cleaned !== original) {
      fs.writeFileSync(file, cleaned);
      strippedReferences.push(relative);
    }
  }

  const remainingDirectives = findRemainingDirectives(rootDir);
  if (remainingDirectives.length > 0) {
    const details = remainingDirectives
      .map((p) => `  - ${p.file}:${p.line} ${p.snippet}`)
      .join("\n");
    throw new Error(`Source map references remain in the packaged tree:\n${details}`);
  }

  return { removedMaps, strippedReferences, remainingDirectives };
}

/**
 * Copy the flat JavaScript + source-map files of a build's static/js directory
 * into `destinationJsDir` (created if needed).
 *
 * @param {string} sourceJsDir
 * @param {string} destinationJsDir
 * @returns {string[]} copied file names
 */
export function copyJavaScriptMaterials(sourceJsDir, destinationJsDir) {
  fs.mkdirSync(destinationJsDir, { recursive: true });
  const copied = [];
  if (fs.existsSync(sourceJsDir)) {
    for (const entry of fs.readdirSync(sourceJsDir, { withFileTypes: true })) {
      if (!entry.isFile()) {
        continue;
      }
      if (entry.name.endsWith(".js") || entry.name.endsWith(".map")) {
        fs.copyFileSync(path.join(sourceJsDir, entry.name), path.join(destinationJsDir, entry.name));
        copied.push(entry.name);
      }
    }
  }
  return copied.sort();
}

/**
 * Copy the mapping materials of a build into a per-release analysis directory.
 *
 * The snapshot keeps the build JavaScript (with its `sourceMappingURL`
 * comment) next to the *.map files so that `source-map-explorer` (via
 * `yarn analyze --json`) works fully offline.
 *
 * @param {string} buildDir
 * @param {string} releaseDir
 * @returns {string[]} copied file names (flat list from static/js)
 */
export function snapshotAnalysisMaterials(buildDir, releaseDir) {
  const copied = copyJavaScriptMaterials(path.join(buildDir, "static", "js"), path.join(releaseDir, "js"));

  const versionJson = path.join(buildDir, "data", "version.json");
  if (fs.existsSync(versionJson)) {
    fs.copyFileSync(versionJson, path.join(releaseDir, "version.json"));
  }

  return copied;
}

/**
 * List the browser scripts (relative to the archive root) that a release ships.
 *
 * @param {string} archiveDir
 * @returns {string[]}
 */
export function listArchiveJavaScript(archiveDir) {
  return walkFiles(archiveDir)
    .filter((file) => file.endsWith(".js"))
    .map((file) => path.relative(archiveDir, file).split(path.sep).join("/"))
    .sort();
}

/**
 * Prepare a release: stage + sanitize the archive tree and snapshot the
 * analysis materials. Does NOT flip the `current.json` pointer.
 *
 * @param {object} options
 * @param {string} options.buildDir   the react-scripts build directory
 * @param {string} options.stageDir   empty/non-existing staging directory for the archive
 * @param {string} options.analysisRoot root of the local analysis store
 * @param {string} options.releaseId  unique id for this publish attempt
 * @param {string} [options.materialsDir] directory holding the pristine
 *   `static/js` materials (JS + maps) captured before Sentry inject rewrote
 *   them; defaults to `buildDir/static/js`
 * @param {string} [options.buildNumber]
 * @param {string} [options.publicUrl]
 * @param {string} [options.artifactVersion]
 * @returns {object} summary written to stdout as JSON
 */
export function prepareRelease(options) {
  const { buildDir, stageDir, analysisRoot, releaseId } = options;

  if (!buildDir || !fs.existsSync(path.join(buildDir, "index.html"))) {
    throw new Error(`build directory does not contain index.html: ${buildDir}`);
  }
  if (!releaseId) {
    throw new Error("releaseId is required");
  }

  // Fresh staging tree for every attempt so a rejected run cannot leave files
  // behind in the archive that is produced.
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(stageDir), { recursive: true });
  fs.cpSync(buildDir, stageDir, { recursive: true });

  const sanitized = sanitizeArchiveTree(stageDir);
  const archiveScripts = listArchiveJavaScript(stageDir);

  const releaseDir = path.join(analysisRoot, "releases", releaseId);
  fs.rmSync(releaseDir, { recursive: true, force: true });
  fs.mkdirSync(releaseDir, { recursive: true });

  // Prefer the pristine pre-inject materials for offline analysis: the Sentry
  // inject step prepends a debug snippet and shifts mapping lines, which makes
  // source-map-explorer's border checks reject some chunks. File names and
  // module contents are unchanged by inject, so these are the scripts shipped
  // in the archive.
  let analysisFiles;
  if (options.materialsDir) {
    analysisFiles = copyJavaScriptMaterials(options.materialsDir, path.join(releaseDir, "js"));
  } else {
    analysisFiles = snapshotAnalysisMaterials(buildDir, releaseDir);
  }

  const versionJson = path.join(buildDir, "data", "version.json");
  if (fs.existsSync(versionJson)) {
    fs.copyFileSync(versionJson, path.join(releaseDir, "version.json"));
  }

  const metadata = {
    releaseId,
    buildNumber: options.buildNumber ?? null,
    publicUrl: options.publicUrl ?? null,
    artifactVersion: options.artifactVersion ?? null,
    preparedAt: new Date().toISOString(),
    archiveScripts,
    removedMaps: sanitized.removedMaps,
    strippedReferences: sanitized.strippedReferences,
    analysisFiles,
  };
  fs.writeFileSync(path.join(releaseDir, "release.json"), JSON.stringify(metadata, null, 2) + "\n");

  return metadata;
}

/**
 * Point the offline analysis at a release whose archive was accepted by the
 * archive receiver. Called only after the upload succeeds.
 *
 * @param {object} options
 * @param {string} options.analysisRoot
 * @param {string} options.releaseId
 */
export function activateRelease({ analysisRoot, releaseId }) {
  const releaseDir = path.join(analysisRoot, "releases", releaseId);
  if (!fs.existsSync(path.join(releaseDir, "release.json"))) {
    throw new Error(`cannot activate unknown release ${releaseId} (${releaseDir})`);
  }
  fs.mkdirSync(analysisRoot, { recursive: true });
  const pointer = { releaseId, activatedAt: new Date().toISOString() };
  const temporary = path.join(analysisRoot, ".current.json.tmp");
  fs.writeFileSync(temporary, JSON.stringify(pointer, null, 2) + "\n");
  fs.renameSync(temporary, path.join(analysisRoot, "current.json"));
  return pointer;
}

/**
 * Resolve the directory that `yarn analyze` should inspect: the JS snapshot of
 * the last activated (accepted) release when available, otherwise the local
 * build output (classic source-map-explorer behavior).
 *
 * @param {string} analysisRoot
 * @param {string} buildDir
 * @returns {{ pattern: string, source: string, releaseId: string|null }}
 */
export function resolveAnalyzePattern(analysisRoot, buildDir) {
  const pointerPath = path.join(analysisRoot, "current.json");
  if (fs.existsSync(pointerPath)) {
    try {
      const pointer = JSON.parse(fs.readFileSync(pointerPath, "utf8"));
      const jsDir = path.join(analysisRoot, "releases", pointer.releaseId, "js");
      if (
        pointer.releaseId &&
        fs.existsSync(jsDir) &&
        fs.readdirSync(jsDir).some((name) => name.endsWith(".js"))
      ) {
        return { pattern: path.join(jsDir, "*.js"), source: `accepted-release:${pointer.releaseId}`, releaseId: pointer.releaseId };
      }
    } catch {
      // fall through to the local build
    }
  }
  return { pattern: path.join(buildDir, "static", "js", "*.js"), source: "local-build", releaseId: null };
}

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

function main() {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseCliArgs(rest);

  if (command === "snapshot-js") {
    const copied = copyJavaScriptMaterials(path.join(args["build-dir"], "static", "js"), args.destination);
    process.stdout.write(`${JSON.stringify({ ok: true, command, destination: args.destination, files: copied })}\n`);
    return;
  }

  if (command === "prepare") {
    const summary = prepareRelease({
      buildDir: args["build-dir"],
      stageDir: args["stage-dir"],
      analysisRoot: args["analysis-root"],
      releaseId: args["release-id"],
      materialsDir: args["materials-dir"] || undefined,
      buildNumber: args["build-number"],
      publicUrl: args["public-url"],
      artifactVersion: args["artifact-version"],
    });
    process.stdout.write(`${JSON.stringify({ ok: true, command, ...summary })}\n`);
    return;
  }

  if (command === "activate") {
    const pointer = activateRelease({ analysisRoot: args["analysis-root"], releaseId: args["release-id"] });
    process.stdout.write(`${JSON.stringify({ ok: true, command, ...pointer })}\n`);
    return;
  }

  if (command === "resolve-pattern") {
    const resolved = resolveAnalyzePattern(args["analysis-root"], args["build-dir"]);
    process.stdout.write(`${JSON.stringify(resolved)}\n`);
    return;
  }

  process.stderr.write(
    [
      "Usage: frontend_archive.mjs <command> [options]",
      "",
      "Commands:",
      "  snapshot-js      Copy pristine static/js JS+maps before Sentry inject",
      "  prepare          Stage+sanitize the archive and snapshot analysis materials",
      "  activate         Mark a release as the last accepted one for `yarn analyze`",
      "  resolve-pattern  Print the glob used by the analyze wrapper",
      "",
      "Run `node --test iac/scripts/tests/frontend_archive.test.mjs` for unit tests.",
    ].join("\n") + "\n"
  );
  process.exitCode = 2;
}

// Run the CLI only when executed directly (not when imported by the unit tests).
const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath && invokedPath === fileURLToPath(import.meta.url)) {
  main();
}
