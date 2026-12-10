#!/usr/bin/env node
// mock-sentry-receiver.mjs
//
// A tiny local stand-in for the Sentry ingestion API used by
// `sentry-cli sourcemaps inject|upload` (verified against @sentry/cli 2.39.1):
//
//   GET  /api/0/organizations/<org>/chunk-upload/
//        -> ChunkUploadOptions advertising artifact_bundles + release_files
//   POST /api/0/organizations/<org>/chunk-upload/
//        -> multipart chunk bytes, stored by sha1
//   POST /api/0/organizations/<org>/artifactbundle/assemble/
//        -> ChunkedArtifactRequest { checksum, chunks, projects, version }
//        -> chunks are reassembled into the artifact bundle zip under
//           <state-dir>/receipts/<run>/artifact-bundle.zip
//
// Test-only control endpoints:
//   POST /control/begin?run=<label>   tag subsequent uploads with a run label
//   GET  /control/state               counters + received run labels
//   GET  /healthz
//
// The receiver keeps the exact materials sent for each publish so the
// regression can resolve chosen archive positions back to repo file/line/col
// with the `source-map` library. It never contacts the network.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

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
  process.stderr.write("usage: mock-sentry-receiver.mjs --state-dir <dir> [--port <n>]\n");
  process.exit(2);
}

const STATE_DIR = path.resolve(args.stateDir);
const CHUNKS_DIR = path.join(STATE_DIR, "chunks");
const RECEIPTS_DIR = path.join(STATE_DIR, "receipts");
fs.mkdirSync(CHUNKS_DIR, { recursive: true });
fs.mkdirSync(RECEIPTS_DIR, { recursive: true });

const chunkStore = new Map(); // sha1 -> Buffer
const counters = { chunkUploadRequests: 0, assembleRequests: 0, totalRequests: 0 };
const runs = new Set();
let currentRun = "unlabeled";

function sendJson(res, statusCode, obj) {
  res.writeHead(statusCode, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

function splitMultipart(buffer, boundary) {
  const delimiter = Buffer.from(`--${boundary}`);
  const positions = [];
  let index = buffer.indexOf(delimiter, 0);
  while (index !== -1) {
    positions.push(index);
    index = buffer.indexOf(delimiter, index + delimiter.length);
  }

  const parts = [];
  for (let i = 0; i < positions.length - 1; i += 1) {
    const segmentStart = positions[i] + delimiter.length;
    const segmentEnd = positions[i + 1];
    let segment = buffer.subarray(segmentStart, segmentEnd);
    if (segment[0] === 0x0d && segment[1] === 0x0a) segment = segment.subarray(2);
    if (segment.length >= 2 && segment[segment.length - 2] === 0x0d && segment[segment.length - 1] === 0x0a) {
      segment = segment.subarray(0, segment.length - 2);
    }
    const headerEnd = segment.indexOf("\r\n\r\n");
    if (headerEnd === -1) continue;
    const header = segment.subarray(0, headerEnd).toString("utf8");
    const data = segment.subarray(headerEnd + 4);
    const nameMatch = header.match(/name="([^"]*)"/);
    const filenameMatch = header.match(/filename="([^"]*)"/);
    parts.push({
      name: nameMatch ? nameMatch[1] : null,
      filename: filenameMatch ? filenameMatch[1] : null,
      header,
      data,
    });
  }
  return parts;
}

const server = http.createServer((req, res) => {
  counters.totalRequests += 1;
  const url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
  const pathname = url.pathname;

  if (pathname === "/healthz") {
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === "/control/begin") {
    const run = url.searchParams.get("run") || "unlabeled";
    currentRun = run;
    runs.add(run);
    fs.mkdirSync(path.join(RECEIPTS_DIR, run), { recursive: true });
    return sendJson(res, 200, { ok: true, currentRun: run });
  }

  if (pathname === "/control/state") {
    return sendJson(res, 200, { ...counters, currentRun, runs: [...runs] });
  }

  const chunksMatch = pathname.match(/^\/api\/0\/organizations\/[^/]+\/chunk-upload\/?$/);
  const assembleMatch = pathname.match(/^\/api\/0\/organizations\/[^/]+\/artifactbundle\/assemble\/?$/);

  if (req.method === "GET" && chunksMatch) {
    return sendJson(res, 200, {
      url: `http://${req.headers.host}${pathname}`,
      chunkSize: 512 * 1024,
      chunksPerRequest: 1,
      maxFileSize: 100 * 1024 * 1024,
      maxRequestSize: 100 * 1024 * 1024,
      maxWait: 30,
      concurrency: 1,
      hashAlgorithm: "sha1",
      compression: ["none"],
      accept: ["debug_files", "release_files", "artifact_bundles"],
    });
  }

  const requestChunks = [];
  req.on("data", (chunk) => requestChunks.push(chunk));
  req.on("end", () => {
    const body = Buffer.concat(requestChunks);

    try {
      if (req.method === "POST" && chunksMatch) {
        counters.chunkUploadRequests += 1;
        const contentType = req.headers["content-type"] || "";
        const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/);
        if (boundaryMatch) {
          const boundary = boundaryMatch[1] || boundaryMatch[2].trim();
          for (const part of splitMultipart(body, boundary)) {
            if (part.filename || part.name === "file") {
              const sha = crypto.createHash("sha1").update(part.data).digest("hex");
              chunkStore.set(sha, part.data);
              fs.writeFileSync(path.join(CHUNKS_DIR, `${sha}.bin`), part.data);
            }
          }
        }
        return sendJson(res, 200, { state: "ok" });
      }

      if (req.method === "POST" && assembleMatch) {
        counters.assembleRequests += 1;
        const request = JSON.parse(body.toString("utf8") || "{}");
        const receiptDir = path.join(RECEIPTS_DIR, currentRun);
        fs.mkdirSync(receiptDir, { recursive: true });
        fs.writeFileSync(path.join(receiptDir, "assemble-request.json"), JSON.stringify(request, null, 2));

        const checksums = Array.isArray(request.chunks) ? request.chunks : [];
        const missing = checksums.filter((checksum) => !chunkStore.has(checksum));
        if (missing.length === 0 && checksums.length > 0) {
          const zip = Buffer.concat(checksums.map((checksum) => chunkStore.get(checksum)));
          const zipPath = path.join(receiptDir, "artifact-bundle.zip");
          fs.writeFileSync(zipPath, zip);
          const sha256 = crypto.createHash("sha256").update(zip).digest("hex");
          fs.writeFileSync(path.join(receiptDir, "artifact-bundle.sha256"), `${sha256}  artifact-bundle.zip\n`);
        }
        // State "ok" is terminal for sentry-cli's assemble poller.
        return sendJson(res, 200, { state: "ok", missingChunks: [], detail: null });
      }

      return sendJson(res, 404, { error: `unhandled ${req.method} ${pathname}` });
    } catch (error) {
      process.stderr.write(`mock-sentry handler error: ${error.stack || error}\n`);
      return sendJson(res, 500, { error: String(error) });
    }
  });
});

server.listen(args.port, "127.0.0.1", () => {
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : args.port;
  const readyFile = path.join(STATE_DIR, "server.port");
  fs.writeFileSync(readyFile, String(port));
  process.stdout.write(`mock-sentry-receiver listening on http://127.0.0.1:${port} state=${STATE_DIR}\n`);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

// Allow `node --check` style invocation safety; export nothing.
export { server };
