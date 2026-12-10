#!/usr/bin/env node
// mock-archive-receiver.mjs
//
// Local stand-in for the Google Cloud Artifact Registry generic-upload endpoint
// fronted by the `gcloud artifacts ...` calls in
// iac/scripts/build-and-upload-fe.sh (the regression puts a `gcloud` shim on
// PATH that translates those calls into the HTTP API below).
//
// It models immutable accepted artifacts keyed by build run while keeping a
// mutable registry pointer per (artifact version, file name) so the script's
// list/delete-then-upload sequence behaves like gcloud. A run id added to the
// reject list makes POST /upload fail explicitly with HTTP 409; the previously
// accepted archive of an earlier run is never modified.
//
// Control endpoints:
//   POST /control/reject   {"runs":["7102"]}   set the explicit reject list
//   GET  /control/hashes                       accepted run -> sha256
//   GET  /control/state
//   GET  /healthz

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

function parseArgs(argv) {
  const args = { port: 0, stateDir: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--port") args.port = Number(argv[++i]);
    else if (argv[i] === "--state-dir") args.stateDir = argv[++i];
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (!args.stateDir) {
  process.stderr.write("usage: mock-archive-receiver.mjs --state-dir <dir> [--port <n>]\n");
  process.exit(2);
}

const STATE_DIR = path.resolve(args.stateDir);
const ACCEPTED_DIR = path.join(STATE_DIR, "accepted");
const REGISTRY_DIR = path.join(STATE_DIR, "registry");
const CONTROL_FILE = path.join(STATE_DIR, "reject.json");
const LOG_FILE = path.join(STATE_DIR, "requests.log");
fs.mkdirSync(ACCEPTED_DIR, { recursive: true });
fs.mkdirSync(REGISTRY_DIR, { recursive: true });
if (!fs.existsSync(CONTROL_FILE)) fs.writeFileSync(CONTROL_FILE, JSON.stringify({ rejectRuns: [] }, null, 2));

function readRejectList() {
  try {
    return JSON.parse(fs.readFileSync(CONTROL_FILE, "utf8")).rejectRuns || [];
  } catch {
    return [];
  }
}

function appendLog(line) {
  fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`);
}

function sendJson(res, statusCode, obj) {
  res.writeHead(statusCode, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

function registryPath(version, name) {
  const safeVersion = version.replace(/[^a-z0-9._-]/gi, "_");
  const safeName = name.replace(/[^a-z0-9._-]/gi, "_");
  return path.join(REGISTRY_DIR, `${safeVersion}__${safeName}.json`);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
  const pathname = url.pathname;

  if (pathname === "/healthz") return sendJson(res, 200, { ok: true });

  if (req.method === "POST" && pathname === "/control/reject") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try {
        const parsed = JSON.parse(body || "{}");
        const rejectRuns = Array.isArray(parsed.runs) ? parsed.runs.map(String) : [];
        fs.writeFileSync(CONTROL_FILE, JSON.stringify({ rejectRuns }, null, 2));
        appendLog(`control reject list=${JSON.stringify(rejectRuns)}`);
        sendJson(res, 200, { ok: true, rejectRuns });
      } catch (error) {
        sendJson(res, 400, { error: String(error) });
      }
    });
    return;
  }

  if (req.method === "GET" && pathname === "/control/hashes") {
    const hashes = {};
    for (const run of fs.readdirSync(ACCEPTED_DIR)) {
      const hashFile = path.join(ACCEPTED_DIR, run, "frontend-build.tar.gz.sha256");
      if (fs.existsSync(hashFile)) {
        hashes[run] = fs.readFileSync(hashFile, "utf8").trim().split(" ")[0];
      }
    }
    return sendJson(res, 200, hashes);
  }

  if (req.method === "GET" && pathname === "/control/state") {
    return sendJson(res, 200, { rejectRuns: readRejectList(), acceptedRuns: fs.readdirSync(ACCEPTED_DIR) });
  }

  if (req.method === "GET" && pathname === "/files") {
    const version = url.searchParams.get("version") || "";
    const name = url.searchParams.get("name") || "";
    const pointerFile = registryPath(version, name);
    if (fs.existsSync(pointerFile)) {
      const pointer = JSON.parse(fs.readFileSync(pointerFile, "utf8"));
      return sendJson(res, 200, { files: [{ name, run: pointer.run }] });
    }
    return sendJson(res, 200, { files: [] });
  }

  if (req.method === "DELETE" && pathname === "/files") {
    const version = url.searchParams.get("version") || "";
    const name = url.searchParams.get("name") || "";
    const pointerFile = registryPath(version, name);
    if (fs.existsSync(pointerFile)) fs.rmSync(pointerFile, { force: true });
    appendLog(`delete registry pointer version=${version} name=${name}`);
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === "POST" && pathname === "/upload") {
    const version = req.headers["x-artifact-version"] || url.searchParams.get("version") || "";
    const name = req.headers["x-file-name"] || url.searchParams.get("name") || "frontend-build.tar.gz";
    const run = String(req.headers["x-build-run"] || url.searchParams.get("run") || "unknown");

    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const rejectRuns = readRejectList();
      appendLog(`upload run=${run} version=${version} name=${name} bytes=${body.length} reject=${rejectRuns.includes(run)}`);

      if (rejectRuns.includes(run)) {
        // Explicit receiver-side rejection: do not store anything and do not
        // touch previously accepted artifacts.
        res.writeHead(409, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: `archive receiver rejected build run ${run}`, run }));
      }

      const runDir = path.join(ACCEPTED_DIR, run);
      fs.mkdirSync(runDir, { recursive: true });
      const destination = path.join(runDir, path.basename(name));
      fs.writeFileSync(destination, body);
      const sha256 = crypto.createHash("sha256").update(body).digest("hex");
      fs.writeFileSync(path.join(runDir, `${path.basename(name)}.sha256`), `${sha256}  ${path.basename(name)}\n`);
      fs.writeFileSync(registryPath(version, name), JSON.stringify({ run, uploadedAt: new Date().toISOString(), sha256 }));
      return sendJson(res, 200, { ok: true, run, stored: destination, sha256 });
    });
    return;
  }

  sendJson(res, 404, { error: `unhandled ${req.method} ${pathname}` });
});

server.listen(args.port, "127.0.0.1", () => {
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : args.port;
  fs.writeFileSync(path.join(STATE_DIR, "server.port"), String(port));
  process.stdout.write(`mock-archive-receiver listening on http://127.0.0.1:${port} state=${STATE_DIR}\n`);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
