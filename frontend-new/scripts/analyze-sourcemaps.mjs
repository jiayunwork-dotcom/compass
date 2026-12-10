#!/usr/bin/env node
// analyze-sourcemaps.mjs
//
// Backs the `yarn analyze` script (`source-map-explorer`).
//
// When the build-and-upload pipeline has delivered at least one archive, the
// offline analysis must attribute the browser scripts of the *last accepted
// archive* — not whatever `frontend-new/build` currently contains after a
// later failed publish attempt. The packaging script snapshots each accepted
// release's scripts and uploaded source maps under
// `frontend-new/.release-analysis/releases/<releaseId>/` and flips
// `.release-analysis/current.json` only after the archive receiver accepts the
// upload.
//
// With no accepted-release pointer (e.g. a plain local `yarn build`), this
// falls back to the original behavior: `build/static/js/*.js`.
//
// All arguments (for example `--json`) are forwarded to source-map-explorer.
// This wrapper only reads local files; it never builds or accesses the network.

import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { resolveAnalyzePattern } from "../../iac/scripts/frontend_archive.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(scriptDir, "..");
const analysisRoot = process.env.FRONTEND_ANALYSIS_STORE || path.join(frontendRoot, ".release-analysis");
const buildDir = path.join(frontendRoot, "build");

const { pattern, source } = resolveAnalyzePattern(analysisRoot, buildDir);
if (process.env.ANALYZE_DEBUG) {
  process.stderr.write(`[analyze] target=${source} pattern=${pattern}\n`);
}

const require = createRequire(import.meta.url);
const cliPath = require.resolve("source-map-explorer/bin/cli.js");

const result = spawnSync(process.execPath, [cliPath, pattern, ...process.argv.slice(2)], {
  cwd: frontendRoot,
  stdio: "inherit",
  env: process.env,
});

if (result.error) {
  process.stderr.write(`[analyze] failed to start source-map-explorer: ${result.error.message}\n`);
  process.exit(1);
}
process.exit(result.status ?? 0);
