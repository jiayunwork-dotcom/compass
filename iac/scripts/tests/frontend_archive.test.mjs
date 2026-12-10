// Local regression tests for iac/scripts/frontend_archive.mjs.
//
// Run with:
//   node --test iac/scripts/tests/frontend_archive.test.mjs
//
// These tests cover the source-map leak fix itself (map removal, directive
// stripping for JS/CSS/HTML, inline maps) and the accepted-release pointer
// state machine that keeps `yarn analyze --json` pinned to the last archive the
// receiver accepted. The full two-publish / rejection scenario is covered by
// run-sourcemap-regression.sh.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  stripSourceMappingReferences,
  sanitizeArchiveTree,
  findRemainingDirectives,
  prepareRelease,
  activateRelease,
  resolveAnalyzePattern,
} from "../frontend_archive.mjs";

const helperPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "frontend_archive.mjs");

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("stripSourceMappingReferences removes the webpack JS tail directive", () => {
  const input = [
    "var code = 1;",
    "function elsewhere() { return 2; }",
    "//# sourceMappingURL=main.997e0b30.js.map",
    "",
  ].join("\n");
  const out = stripSourceMappingReferences(input);
  assert.ok(!out.includes("sourceMappingURL"));
  assert.ok(out.includes("var code = 1;"));
  assert.ok(out.includes("function elsewhere()"));
});

test("stripSourceMappingReferences keeps the Sentry debugId annotation", () => {
  // The debug id is not a map link and is what debug-id based symbolication
  // correlates against the uploaded map.
  const input = "console.log(1);\n//# sourceMappingURL=main.abc.js.map\n//# debugId=2bd7da97-25ef-5e28-8525-fcddeea08230\n";
  const out = stripSourceMappingReferences(input);
  assert.ok(!out.includes("sourceMappingURL"));
  assert.ok(out.includes("//# debugId=2bd7da97-25ef-5e28-8525-fcddeea08230"));
  assert.ok(out.includes("console.log(1);"));
});

test("stripSourceMappingReferences removes the CSS block directive", () => {
  const input = "body{color:red}\n/*# sourceMappingURL=main.383ef7ac.css.map */\n";
  const out = stripSourceMappingReferences(input);
  assert.ok(!out.includes("sourceMappingURL"));
  assert.ok(out.includes("body{color:red}"));
});

test("stripSourceMappingReferences removes legacy //@ and trailing inline directives", () => {
  const legacy = "var x=1;\n//@ sourceMappingURL=old.js.map\n";
  assert.ok(!stripSourceMappingReferences(legacy).includes("sourceMappingURL"));

  const trailing = "var y=2; //# sourceMappingURL=inline-tail.js.map\n";
  const out = stripSourceMappingReferences(trailing);
  assert.equal(out.trim(), "var y=2;");
});

test("stripSourceMappingReferences removes inline data maps", () => {
  const input = "var z=3; //# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozfQ==";
  const out = stripSourceMappingReferences(input);
  assert.ok(!out.includes("sourceMappingURL"));
  assert.ok(!out.includes("eyJ2ZXJzaW9uIjozfQ=="));
  assert.ok(out.includes("var z=3;"));
});

test("stripSourceMappingReferences leaves ordinary code mentioning the phrase alone", () => {
  // A source-map library may contain the string as a regex/string literal;
  // only directive comments must be rewritten.
  const input = "const re = /sourceMappingURL=(.*)/;\nmodule.exports = re;\n";
  const out = stripSourceMappingReferences(input);
  assert.equal(out, input);
});

test("sanitizeArchiveTree deletes maps and cleans every asset type", () => {
  const root = tempDir("fa-sanitize-");
  fs.mkdirSync(path.join(root, "static", "js"), { recursive: true });
  fs.mkdirSync(path.join(root, "static", "css"), { recursive: true });

  fs.writeFileSync(
    path.join(root, "index.html"),
    "<script src=\"./static/js/main.abc.js\"></script>\n"
  );
  fs.writeFileSync(
    path.join(root, "static", "js", "main.abc.js"),
    "console.log('x');\n//# sourceMappingURL=main.abc.js.map\n"
  );
  fs.writeFileSync(
    path.join(root, "static", "js", "main.abc.js.map"),
    JSON.stringify({ version: 3, sources: ["a.ts"], mappings: "" })
  );
  fs.writeFileSync(
    path.join(root, "static", "css", "main.css"),
    ".a{}\n/*# sourceMappingURL=main.css.map */"
  );
  fs.writeFileSync(path.join(root, "static", "css", "main.css.map"), "{}");
  fs.writeFileSync(path.join(root, "logo.svg"), "<svg></svg>");

  const result = sanitizeArchiveTree(root);

  assert.equal(result.removedMaps.length, 2);
  assert.ok(result.removedMaps.some((f) => f.endsWith("main.abc.js.map")));
  assert.ok(result.removedMaps.some((f) => f.endsWith("main.css.map")));
  assert.ok(!fs.existsSync(path.join(root, "static", "js", "main.abc.js.map")));
  assert.ok(!fs.existsSync(path.join(root, "static", "css", "main.css.map")));

  const js = fs.readFileSync(path.join(root, "static", "js", "main.abc.js"), "utf8");
  assert.ok(!js.includes("sourceMappingURL"));
  assert.ok(js.includes("console.log('x');"));
  const css = fs.readFileSync(path.join(root, "static", "css", "main.css"), "utf8");
  assert.ok(!css.includes("sourceMappingURL"));
  // Non-text assets are untouched.
  assert.ok(fs.existsSync(path.join(root, "logo.svg")));
});

test("findRemainingDirectives detects map pointers that survived stripping", () => {
  const root = tempDir("fa-verify-");
  fs.writeFileSync(path.join(root, "a.js"), "code();\n//# sourceMappingURL=a.js.map\n");
  const found = findRemainingDirectives(root);
  assert.equal(found.length, 1);
  assert.equal(found[0].file, "a.js");
  assert.equal(found[0].line, 2);

  // After sanitization the same tree is reported clean.
  sanitizeArchiveTree(root);
  assert.deepEqual(findRemainingDirectives(root), []);
});

test("prepareRelease snapshots mapping materials and activate flips the pointer", () => {
  const workspace = tempDir("fa-release-");
  const buildDir = path.join(workspace, "build");
  const stageDir = path.join(workspace, "stage");
  const analysisRoot = path.join(workspace, "analysis");
  fs.mkdirSync(path.join(buildDir, "static", "js"), { recursive: true });
  fs.mkdirSync(path.join(buildDir, "data"), { recursive: true });

  fs.writeFileSync(path.join(buildDir, "index.html"), "<script src=\"./static/js/main.1.js\"></script>");
  fs.writeFileSync(
    path.join(buildDir, "static", "js", "main.1.js"),
    "code();\n//# sourceMappingURL=main.1.js.map\n//# debugId=deadbeef\n"
  );
  fs.writeFileSync(path.join(buildDir, "static", "js", "main.1.js.map"), JSON.stringify({ version: 3, debug_id: "deadbeef" }));
  fs.writeFileSync(path.join(buildDir, "data", "version.json"), JSON.stringify({ buildNumber: "42" }));

  const metadata = prepareRelease({
    buildDir,
    stageDir,
    analysisRoot,
    releaseId: "build-42-run",
    buildNumber: "42",
    publicUrl: "/v2/",
    artifactVersion: "head.abc.hash",
  });

  // Staged archive is clean and complete.
  assert.ok(fs.existsSync(path.join(stageDir, "index.html")));
  assert.ok(!fs.existsSync(path.join(stageDir, "static", "js", "main.1.js.map")));
  const stagedJs = fs.readFileSync(path.join(stageDir, "static", "js", "main.1.js"), "utf8");
  assert.ok(!stagedJs.includes("sourceMappingURL"));
  assert.ok(stagedJs.includes("debugId=deadbeef"));
  assert.deepEqual(metadata.archiveScripts, ["static/js/main.1.js"]);

  // Analysis snapshot keeps the linked JS + map for offline exploration.
  const snapshotJs = fs.readFileSync(path.join(analysisRoot, "releases", "build-42-run", "js", "main.1.js"), "utf8");
  assert.ok(snapshotJs.includes("sourceMappingURL=main.1.js.map"));
  assert.ok(fs.existsSync(path.join(analysisRoot, "releases", "build-42-run", "js", "main.1.js.map")));
  assert.ok(fs.existsSync(path.join(analysisRoot, "releases", "build-42-run", "version.json")));

  // Before activation the wrapper falls back to the local build.
  let pattern = resolveAnalyzePattern(analysisRoot, buildDir);
  assert.equal(pattern.source, "local-build");

  activateRelease({ analysisRoot, releaseId: "build-42-run" });
  pattern = resolveAnalyzePattern(analysisRoot, buildDir);
  assert.equal(pattern.source, "accepted-release:build-42-run");
  assert.ok(pattern.pattern.includes(path.join("releases", "build-42-run", "js")));
  const pointer = JSON.parse(fs.readFileSync(path.join(analysisRoot, "current.json"), "utf8"));
  assert.equal(pointer.releaseId, "build-42-run");
});

test("a rejected later attempt does not move the current pointer", () => {
  const workspace = tempDir("fa-reject-");
  const buildDir = path.join(workspace, "build");
  const analysisRoot = path.join(workspace, "analysis");
  fs.mkdirSync(path.join(buildDir, "static", "js"), { recursive: true });
  fs.writeFileSync(path.join(buildDir, "index.html"), "x");
  fs.writeFileSync(path.join(buildDir, "static", "js", "a.js"), "a");
  fs.writeFileSync(path.join(buildDir, "static", "js", "a.js.map"), "{}");

  prepareRelease({ buildDir, stageDir: path.join(workspace, "stage1"), analysisRoot, releaseId: "ok-1", buildNumber: "1" });
  activateRelease({ analysisRoot, releaseId: "ok-1" });
  const before = JSON.parse(fs.readFileSync(path.join(analysisRoot, "current.json"), "utf8"));

  // Second attempt is prepared (its own release dir) but never activated
  // because the archive receiver rejects the upload.
  prepareRelease({ buildDir, stageDir: path.join(workspace, "stage2"), analysisRoot, releaseId: "bad-2", buildNumber: "2" });
  const after = JSON.parse(fs.readFileSync(path.join(analysisRoot, "current.json"), "utf8"));
  assert.deepEqual(after, before);
  const pattern = resolveAnalyzePattern(analysisRoot, buildDir);
  assert.equal(pattern.releaseId, "ok-1");
});

test("prepareRelease uses the supplied pristine materials for analysis", () => {
  const workspace = tempDir("fa-materials-");
  const buildDir = path.join(workspace, "build");
  const stageDir = path.join(workspace, "stage");
  const analysisRoot = path.join(workspace, "analysis");
  const pristineDir = path.join(workspace, "pristine-js");
  fs.mkdirSync(path.join(buildDir, "static", "js"), { recursive: true });
  fs.mkdirSync(pristineDir, { recursive: true });

  // The built tree is post-inject (different JS/maps than the pristine shot).
  fs.writeFileSync(path.join(buildDir, "index.html"), "x");
  fs.writeFileSync(path.join(buildDir, "static", "js", "main.1.js"), "injected();\n//# debugId=x\n");
  fs.writeFileSync(path.join(buildDir, "static", "js", "main.1.js.map"), JSON.stringify({ debug_id: "x" }));
  // Pristine pre-inject materials captured right after the build.
  fs.writeFileSync(path.join(pristineDir, "main.1.js"), "code();\n//# sourceMappingURL=main.1.js.map\n");
  fs.writeFileSync(path.join(pristineDir, "main.1.js.map"), JSON.stringify({ version: 3, sources: ["a.ts"], mappings: "" }));

  prepareRelease({ buildDir, stageDir, analysisRoot, releaseId: "pristine-1", materialsDir: pristineDir });

  const snapshotJs = fs.readFileSync(
    path.join(analysisRoot, "releases", "pristine-1", "js", "main.1.js"),
    "utf8"
  );
  assert.ok(snapshotJs.includes("sourceMappingURL=main.1.js.map"));
  assert.ok(snapshotJs.includes("code();"));
  assert.ok(!snapshotJs.includes("injected();"));
  assert.ok(fs.existsSync(path.join(analysisRoot, "releases", "pristine-1", "js", "main.1.js.map")));
});

test("CLI prepare/activate/resolve-pattern round trip", () => {
  const workspace = tempDir("fa-cli-");
  const buildDir = path.join(workspace, "build");
  fs.mkdirSync(path.join(buildDir, "static", "js"), { recursive: true });
  fs.writeFileSync(path.join(buildDir, "index.html"), "x");
  fs.writeFileSync(path.join(buildDir, "static", "js", "a.js"), "code\n//# sourceMappingURL=a.js.map\n");
  fs.writeFileSync(path.join(buildDir, "static", "js", "a.js.map"), "{}");

  const run = (args) => execFileSync(process.execPath, [helperPath, ...args], { encoding: "utf8" });
  const prepared = JSON.parse(run([
    "prepare",
    "--build-dir", buildDir,
    "--stage-dir", path.join(workspace, "stage"),
    "--analysis-root", path.join(workspace, "analysis"),
    "--release-id", "cli-1",
  ]));
  assert.equal(prepared.ok, true);
  assert.equal(prepared.removedMaps.length, 1);

  const activated = JSON.parse(run([
    "activate",
    "--analysis-root", path.join(workspace, "analysis"),
    "--release-id", "cli-1",
  ]));
  assert.equal(activated.releaseId, "cli-1");

  const resolved = JSON.parse(run([
    "resolve-pattern",
    "--analysis-root", path.join(workspace, "analysis"),
    "--build-dir", buildDir,
  ]));
  assert.equal(resolved.releaseId, "cli-1");
});
