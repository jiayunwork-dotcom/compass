#!/usr/bin/env node
// fake-gcloud.mjs
//
// PATH shim named `gcloud` used by run-sourcemap-regression.sh. It implements
// only the gcloud surface that iac/scripts/common.sh uses while
// build-and-upload-fe.sh runs:
//
//   gcloud auth list --filter=status:ACTIVE --format=value(account)
//   gcloud artifacts files list ... --version=<v> --filter=name:<file>
//   gcloud artifacts files delete artifacts:<v>:<file> ... --quiet
//   gcloud artifacts generic upload ... --source=<tarball> --version=<v>
//
// Calls are translated to mock-archive-receiver.mjs over HTTP
// ($MOCK_ARCHIVE_URL). The publish run label is taken from $REG_BUILD_RUN so
// the receiver can enforce the explicit rejection scenario.

import fs from "node:fs";

const BASE_URL = process.env.MOCK_ARCHIVE_URL || "http://127.0.0.1:18100";
const LOG_FILE = process.env.MOCK_GCLOUD_LOG || "";

function log(line) {
  if (LOG_FILE) {
    try {
      fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} gcloud ${line}\n`);
    } catch {}
  }
}

function parseFlags(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[token.slice(2)] = next;
          i += 1;
        } else {
          flags[token.slice(2)] = true;
        }
      }
    } else if (token.startsWith("-") && token.length > 1) {
      // Short flags such as -q are not used by the script except --quiet.
      positionals.push(token);
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

async function main() {
  const argv = process.argv.slice(2);
  log(argv.join(" "));
  const { positionals, flags } = parseFlags(argv);

  // gcloud auth list --filter=status:ACTIVE --format=value(account)
  if (positionals[0] === "auth" && positionals[1] === "list") {
    process.stdout.write("mock-gcloud-account@example.invalid\n");
    return;
  }

  if (positionals[0] === "artifacts") {
    // gcloud artifacts files list ...
    if (positionals[1] === "files" && positionals[2] === "list") {
      const version = flags.version || "";
      let name = "frontend-build.tar.gz";
      if (flags.filter && flags.filter.startsWith("name:")) {
        name = flags.filter.slice("name:".length);
      }
      const response = await fetch(
        `${BASE_URL}/files?version=${encodeURIComponent(version)}&name=${encodeURIComponent(name)}`
      );
      const data = await response.json();
      if (data.files && data.files.length > 0) {
        // The calling script only checks whether stdout is empty.
        process.stdout.write(`${name}\n`);
      }
      return;
    }

    // gcloud artifacts files delete artifacts:<version>:<file> ...
    if (positionals[1] === "files" && positionals[2] === "delete") {
      const resource = positionals.find((p) => p.startsWith("artifacts:")) || "";
      const parts = resource.split(":");
      const version = parts[1] || flags.version || "";
      const name = parts[2] || flags.name || "frontend-build.tar.gz";
      const response = await fetch(
        `${BASE_URL}/files?version=${encodeURIComponent(version)}&name=${encodeURIComponent(name)}`,
        { method: "DELETE" }
      );
      if (!response.ok) {
        process.stderr.write(`fake-gcloud: delete failed ${response.status}\n`);
        process.exitCode = 1;
      }
      return;
    }

    // gcloud artifacts generic upload ... --source=<path> --version=<v>
    if (positionals[1] === "generic" && positionals[2] === "upload") {
      const source = flags.source;
      const version = flags.version || "";
      const name = "frontend-build.tar.gz";
      if (!source || !fs.existsSync(source)) {
        process.stderr.write(`fake-gcloud: --source file not found: ${source}\n`);
        process.exit(1);
      }
      const body = fs.readFileSync(source);
      const response = await fetch(`${BASE_URL}/upload`, {
        method: "POST",
        headers: {
          "content-type": "application/gzip",
          "x-artifact-version": version,
          "x-file-name": name,
          "x-build-run": process.env.REG_BUILD_RUN || "unknown",
        },
        body,
      });
      const text = await response.text();
      if (!response.ok) {
        process.stderr.write(`fake-gcloud: archive receiver rejected upload (HTTP ${response.status}): ${text}\n`);
        process.exit(1);
      }
      process.stdout.write(`fake-gcloud: uploaded ${name} (${body.length} bytes) to mock archive receiver\n`);
      return;
    }
  }

  // Unknown gcloud invocation: emulate success with no output.
  process.stdout.write("");
}

main().catch((error) => {
  process.stderr.write(`fake-gcloud error: ${error.stack || error}\n`);
  process.exit(1);
});
