#!/usr/bin/env node
// regression-helpers.mjs
//
// Assertion utilities for run-sourcemap-regression.sh. All commands are
// offline and read-only with respect to the repository and the analyzed
// archives.
//
//   extract-report <yarn-stdout-file> <out-json>
//       Extract the source-map-explorer JSON object from `yarn analyze --json`
//       output (yarn prints a banner and a "Done in" line around it).
//   assert-reports-equal <a.json> <b.json>
//       Deep-compare two extracted reports.
//   assert-report-covers-archive <report.json> <archive-dir>
//       Every static/js/*.js script in the archive appears as a report bundle
//       with non-empty per-source byte attribution.
//   verify-archive --archive-dir <dir> --build-number <n> [--public-url <url>]
//       Assert the deployable inventory and the map-free guarantees.
//   check-mappings --archive-dir <dir> --bundle-dir <dir> --repo-root <root>
//       Pick one mapped location from the archive entry script and one from a
//       lazy chunk, resolve both with the materials the local Sentry receiver
//       stored, and assert exact in-repo file/line/column.

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);

function parseArgs(argv) {
  const args = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith("--")) {
      args[argv[i].slice(2)] = argv[i + 1];
      i += 1;
    } else {
      positional.push(argv[i]);
    }
  }
  return { args, positional };
}

function extractFirstJsonObject(text) {
  const start = text.indexOf("{");
  if (start === -1) throw new Error("no JSON object found in output");
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return JSON.parse(text.slice(start, i + 1));
      }
    }
  }
  throw new Error("unterminated JSON object in output");
}

function walkFiles(rootDir) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile()) out.push(absolute);
    }
  };
  if (fs.existsSync(rootDir)) walk(rootDir);
  return out.sort();
}

function relativePosix(root, file) {
  return path.relative(root, file).split(path.sep).join("/");
}

// The deployment pipeline generates data/env.js from secrets when the archive
// is prepared for a Pulumi stack; the build archive only ships env.example.js
// and version.json under data/. It is referenced by index.html but is not part
// of frontend-build.tar.gz, so missing it is expected.
const DEPLOY_TIME_ONLY_REFS = new Set(["data/env.js"]);

function htmlRefToArchiveRelative(ref, publicUrl) {
  let p = ref.split("?")[0].split("#")[0];
  if (p.startsWith("./")) p = p.slice(2);
  if (publicUrl && publicUrl !== "./" && publicUrl !== "/") {
    const prefix = publicUrl.replace(/\/+$/, ""); // e.g. /compass-reg-one
    if (p.startsWith(`${prefix}/`)) p = p.slice(prefix.length + 1);
    else if (p.startsWith(`${prefix}`) && p.startsWith("/")) p = p.slice(prefix.length);
  }
  if (p.startsWith("/")) p = p.slice(1);
  return p;
}

function extractBundledEntry(html) {
  const jsMatch = html.match(/src="[^"]*?\/?static\/js\/(main\.[^"]+\.js)"/);
  const cssMatch = html.match(/href="[^"]*?\/?static\/css\/(main\.[^"]+\.css)"/);
  return {
    entry: jsMatch ? `static/js/${jsMatch[1]}` : null,
    stylesheet: cssMatch ? `static/css/${cssMatch[1]}` : null,
  };
}

function commandExtractReport([rawFile, outJson]) {
  const raw = fs.readFileSync(rawFile, "utf8");
  const report = extractFirstJsonObject(raw);
  fs.writeFileSync(outJson, JSON.stringify(report, null, 2) + "\n");
  const bundles = report.results.map((r) => path.basename(r.bundleName));
  process.stdout.write(JSON.stringify({ ok: true, bundles }, null, 2) + "\n");
}

function commandAssertReportsEqual([aFile, bFile]) {
  const a = JSON.parse(fs.readFileSync(aFile, "utf8"));
  const b = JSON.parse(fs.readFileSync(bFile, "utf8"));
  assert.deepStrictEqual(b, a, "analyze reports differ after a rejected publish");
  process.stdout.write(`reports equal: ${a.results.length} bundles\n`);
}

function commandAssertReportsDiffer([aFile, bFile]) {
  const a = JSON.parse(fs.readFileSync(aFile, "utf8"));
  const b = JSON.parse(fs.readFileSync(bFile, "utf8"));
  assert.notDeepStrictEqual(b, a, "reports are identical after a new successful publish");
  const namesA = a.results.map((r) => path.basename(r.bundleName)).sort();
  const namesB = b.results.map((r) => path.basename(r.bundleName)).sort();
  process.stdout.write(`reports differ: ${namesA.join(", ")} -> ${namesB.join(", ")}\n`);
}

function commandAssertReportCoversArchive([reportFile, archiveDir]) {
  const report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
  const reportBundles = new Map(report.results.map((r) => [path.basename(r.bundleName), r]));
  const archiveJs = walkFiles(path.join(archiveDir, "static", "js"))
    .filter((f) => f.endsWith(".js"))
    .map((f) => path.basename(f));

  assert.ok(archiveJs.length > 0, "archive has no static/js scripts");
  for (const name of archiveJs) {
    const bundle = reportBundles.get(name);
    assert.ok(bundle, `report is missing bundle ${name} from the accepted archive`);
    assert.ok(bundle.files && Object.keys(bundle.files).length > 0, `${name} has no source byte attribution`);
    const attributed = Object.values(bundle.files).reduce((sum, entry) => sum + (entry.size || 0), 0);
    assert.ok(attributed > 0, `${name} has zero attributed bytes`);
  }
  const reportOnly = [...reportBundles.keys()].filter((name) => !archiveJs.includes(name));
  assert.deepEqual(reportOnly, [], `report lists scripts not in archive: ${reportOnly.join(", ")}`);
  process.stdout.write(`report covers all ${archiveJs.length} archive scripts with attribution\n`);
}

function commandVerifyArchive([, , ...rest]) {
  const { args } = parseArgs(rest);
  const archiveDir = args["archive-dir"];
  const buildNumber = args["build-number"];
  const publicUrl = args["public-url"] || "";
  assert.ok(archiveDir && fs.existsSync(archiveDir), `archive dir missing: ${archiveDir}`);

  const problems = [];
  const mustExist = [
    "index.html",
    "manifest.json",
    "robots.txt",
    "favicon.svg",
    "logo.svg",
    "compass.svg",
    "styles/sentry.css",
    "data/version.json",
  ];
  for (const rel of mustExist) {
    if (!fs.existsSync(path.join(archiveDir, rel))) problems.push(`missing required asset: ${rel}`);
  }
  const fontDir = path.join(archiveDir, "fonts");
  if (!fs.existsSync(fontDir) || walkFiles(fontDir).length === 0) problems.push("fonts/ is empty or missing");

  // version.json carries this run's build number (the script sed-fills the
  // public/data/version.json template).
  const versionJsonPath = path.join(archiveDir, "data", "version.json");
  let version = null;
  if (fs.existsSync(versionJsonPath)) {
    version = JSON.parse(fs.readFileSync(versionJsonPath, "utf8"));
    if (buildNumber && String(version.buildNumber) !== String(buildNumber)) {
      problems.push(`version.json buildNumber=${version.buildNumber} expected ${buildNumber}`);
    }
  }

  // index.html references local entry script + stylesheet that must exist.
  const html = fs.readFileSync(path.join(archiveDir, "index.html"), "utf8");
  const referenced = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
  for (const ref of referenced) {
    if (ref.startsWith("http") || ref.startsWith("//") || ref.startsWith("data:")) continue;
    const rel = htmlRefToArchiveRelative(ref, publicUrl);
    if (rel === "" || DEPLOY_TIME_ONLY_REFS.has(rel)) continue;
    if (!fs.existsSync(path.join(archiveDir, rel))) {
      problems.push(`index.html references missing local asset: ${ref} -> ${rel}`);
    }
  }
  const { entry: entryRel, stylesheet: cssRel } = extractBundledEntry(html);
  if (!entryRel) problems.push("index.html does not reference static/js/main.*.js");
  else if (!fs.existsSync(path.join(archiveDir, entryRel))) problems.push(`entry script missing: ${entryRel}`);
  if (!cssRel) problems.push("index.html does not reference static/css/main.*.css");
  else if (!fs.existsSync(path.join(archiveDir, cssRel))) problems.push(`entry stylesheet missing: ${cssRel}`);
  const entryMatch = entryRel ? [null, path.basename(entryRel)] : null;
  const cssMatch = cssRel ? [null, path.basename(cssRel)] : null;

  // A non-root PUBLIC_URL must be reflected in the built HTML asset prefix.
  if (publicUrl && publicUrl !== "./" && publicUrl !== "/") {
    const prefix = publicUrl.replace(/\/$/, "");
    if (!html.includes(`${prefix}/static/js/main.`)) {
      problems.push(`index.html does not use PUBLIC_URL prefix ${prefix}`);
    }
  }

  // Lazy-loaded chunks must be present (the app splits Chat/SensitiveData).
  const chunks = walkFiles(path.join(archiveDir, "static", "js"))
    .map((f) => path.basename(f))
    .filter((name) => /\.chunk\.js$/.test(name));
  if (chunks.length === 0) problems.push("no lazy *.chunk.js bundles in archive");

  // Map-free guarantees: no standalone maps and no map directives / inline
  // map data anywhere in HTML/JS/CSS.
  const mapFiles = walkFiles(archiveDir).filter((f) => f.endsWith(".map"));
  if (mapFiles.length > 0) problems.push(`archive contains ${mapFiles.length} .map files`);
  const directiveHits = [];
  for (const file of walkFiles(archiveDir)) {
    const ext = path.extname(file).toLowerCase();
    if (![".js", ".mjs", ".cjs", ".css", ".html", ".htm"].includes(ext)) continue;
    const content = fs.readFileSync(file, "utf8");
    if (/sourceMappingURL\s*=/.test(content) || /sourceMappingURL=data:/.test(content)) {
      directiveHits.push(relativePosix(archiveDir, file));
    }
  }
  if (directiveHits.length > 0) problems.push(`map references remain in: ${directiveHits.join(", ")}`);

  const inventory = {
    ok: problems.length === 0,
    archiveDir,
    buildNumber: version ? version.buildNumber : null,
    entry: entryMatch ? entryMatch[1] : null,
    stylesheet: cssMatch ? cssMatch[1] : null,
    scripts: walkFiles(path.join(archiveDir, "static", "js")).filter((f) => f.endsWith(".js")).map((f) => path.basename(f)).sort(),
    chunks,
    mapFileCount: mapFiles.length,
    problems,
  };
  process.stdout.write(JSON.stringify(inventory, null, 2) + "\n");
  if (problems.length > 0) process.exit(1);
}

function loadSourceMapConsumer(repoRoot) {
  const sourceMapPath = require.resolve("source-map", { paths: [path.join(repoRoot, "frontend-new", "node_modules")] });
  const { SourceMapConsumer } = require(sourceMapPath);
  return SourceMapConsumer;
}

function resolvePick({ archiveDir, bundleDir, jsRel, sourceExact, repoRoot, label }) {
  const archiveJsPath = path.join(archiveDir, jsRel);
  const receiverJsPath = path.join(bundleDir, jsRel);
  const receiverMapPath = `${receiverJsPath}.map`;
  for (const candidate of [receiverMapPath, path.join(bundleDir, path.basename(jsRel) + ".map")]) {
    if (fs.existsSync(candidate)) {
      var mapPath = candidate;
      break;
    }
  }
  assert.ok(mapPath, `receiver materials missing map for ${jsRel} (looked in ${bundleDir})`);
  assert.ok(fs.existsSync(archiveJsPath), `archive missing script ${jsRel}`);

  const map = JSON.parse(fs.readFileSync(mapPath, "utf8"));
  const SourceMapConsumer = loadSourceMapConsumer(repoRoot);
  const consumer = new SourceMapConsumer(map);

  let pick = null;
  consumer.eachMapping((mapping) => {
    if (!pick && mapping.source === sourceExact && mapping.originalLine > 0) {
      pick = mapping;
    }
  });
  assert.ok(pick, `no mapping to source ${sourceExact} in ${path.basename(mapPath)}`);

  const resolved = consumer.originalPositionFor({ line: pick.generatedLine, column: pick.generatedColumn });
  assert.equal(resolved.source, sourceExact);
  assert.equal(resolved.line, pick.originalLine);
  assert.equal(resolved.column, pick.originalColumn);

  // The picked generated coordinate must be a real position in the archive
  // script (stripping trailing map-comment lines cannot move code lines).
  const archiveLines = fs.readFileSync(archiveJsPath, "utf8").split("\n");
  assert.ok(pick.generatedLine >= 1 && pick.generatedLine <= archiveLines.length, "generated line out of archive range");
  const generatedLine = archiveLines[pick.generatedLine - 1] || "";
  assert.ok(pick.generatedColumn <= generatedLine.length, "generated column out of archive line range");

  // The resolved source must be an exact in-repo file with the same source
  // line as the materials the receiver holds.
  const repoSourcePath = path.join(repoRoot, "frontend-new", "src", resolved.source);
  assert.ok(fs.existsSync(repoSourcePath), `resolved repo file does not exist: ${repoSourcePath}`);
  const repoLines = fs.readFileSync(repoSourcePath, "utf8").split("\n");
  assert.ok(resolved.line >= 1 && resolved.line <= repoLines.length, `resolved line out of range in ${resolved.source}`);
  const repoLine = repoLines[resolved.line - 1];
  assert.ok(resolved.column >= 0 && resolved.column <= repoLine.length, `resolved column out of range in ${resolved.source}`);

  const sourceContent = consumer.sourceContentFor(resolved.source);
  let sourceLineMatchesRepo = null;
  if (typeof sourceContent === "string") {
    const mapSourceLine = sourceContent.split("\n")[resolved.line - 1];
    sourceLineMatchesRepo = mapSourceLine === repoLine;
    assert.ok(sourceLineMatchesRepo, `source line mismatch between receiver map and repo for ${resolved.source}:${resolved.line}`);
  }

  consumer.destroy?.();
  return {
    label,
    archiveScript: jsRel,
    receiverMap: path.relative(bundleDir, mapPath),
    pickedGenerated: { line: pick.generatedLine, column: pick.generatedColumn },
    resolved: { file: path.relative(repoRoot, repoSourcePath), line: resolved.line, column: resolved.column, name: resolved.name || null },
    sourceLineMatchesRepo,
  };
}

function commandCheckMappings([, , ...rest]) {
  const { args } = parseArgs(rest);
  const archiveDir = args["archive-dir"];
  const bundleDir = args["bundle-dir"];
  const repoRoot = args["repo-root"] || "/workspace";
  const entrySource = args["entry-source"] || "index.tsx";
  const chunkSource = args["chunk-source"] || "chat/Chat.tsx";

  const html = fs.readFileSync(path.join(archiveDir, "index.html"), "utf8");
  const { entry: entryRel } = extractBundledEntry(html);
  assert.ok(entryRel, "could not find main entry script in archive index.html");

  const entry = resolvePick({ archiveDir, bundleDir, jsRel: entryRel, sourceExact: entrySource, repoRoot, label: "homepage-entry" });

  // Pick the lazy chunk that carries the requested source (Chat in this app).
  const chunkNames = walkFiles(path.join(archiveDir, "static", "js"))
    .map((f) => path.basename(f))
    .filter((name) => /\.chunk\.js$/.test(name))
    .sort();
  let lazy = null;
  for (const name of chunkNames) {
    const mapCandidate = path.join(bundleDir, "static", "js", `${name}.map`);
    if (!fs.existsSync(mapCandidate)) continue;
    const map = JSON.parse(fs.readFileSync(mapCandidate, "utf8"));
    const SourceMapConsumer = loadSourceMapConsumer(repoRoot);
    const consumer = new SourceMapConsumer(map);
    let hasSource = false;
    consumer.eachMapping((m) => {
      if (m.source === chunkSource) hasSource = true;
    });
    consumer.destroy?.();
    if (hasSource) {
      lazy = resolvePick({ archiveDir, bundleDir, jsRel: `static/js/${name}`, sourceExact: chunkSource, repoRoot, label: "lazy-chunk" });
      break;
    }
  }
  assert.ok(lazy, `no lazy chunk maps to ${chunkSource}`);

  const result = { ok: true, entry, lazy };
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

const [command, ...rest] = process.argv.slice(2);
try {
  switch (command) {
    case "extract-report":
      commandExtractReport(rest);
      break;
    case "assert-reports-equal":
      commandAssertReportsEqual(rest);
      break;
    case "assert-reports-differ":
      commandAssertReportsDiffer(rest);
      break;
    case "assert-report-covers-archive":
      commandAssertReportCoversArchive(rest);
      break;
    case "verify-archive":
      commandVerifyArchive([null, null, ...rest]);
      break;
    case "check-mappings":
      commandCheckMappings([null, null, ...rest]);
      break;
    default:
      process.stderr.write(`unknown helper command: ${command}\n`);
      process.exit(2);
  }
} catch (error) {
  process.stderr.write(`regression-helpers: ${error.stack || error}\n`);
  process.exit(1);
}
