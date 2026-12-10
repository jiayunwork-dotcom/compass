# Frontend source-map packaging regression

The production build (`yarn build` / react-scripts) emits browser source maps
(`static/js/*.js.map`, `static/css/*.css.map`) and appends
`//# sourceMappingURL=...` directives. Those maps exist only to help Sentry
symbolicate errors; they must **not** be shipped inside
`frontend-build.tar.gz`, which is the archive deployed to the static site.

`build-and-upload-fe.sh` now:

1. builds the frontend;
2. uploads source maps to Sentry when `SENTRY_AUTH_TOKEN` is set
   (`yarn sentry:sourcemaps`, which runs `sentry-cli inject` then `upload`);
3. writes `data/version.json` with the build number;
4. runs [`../frontend_archive.mjs`](../frontend_archive.mjs) `prepare`, which
   copies `build/` into a throwaway staging directory, deletes every `*.map`
   from the copy and strips source-map directive comments from JS/CSS/HTML
   (including inline `sourceMappingURL=data:` maps), and fails if any
   directive survives;
5. tars the sanitized staging tree into `frontend-build.tar.gz`;
6. uploads the archive through the existing `gcloud` flow;
7. only after the upload succeeds, runs `frontend_archive.mjs activate`, which
   points `frontend-new/.release-analysis/current.json` at that release.

The mapping materials of every attempt are snapshotted (post-inject scripts
plus the uploaded maps) under
`frontend-new/.release-analysis/releases/<release-id>/` (git-ignored). The
`yarn analyze` script (`frontend-new/scripts/analyze-sourcemaps.mjs`) analyzes
the **last activated (accepted) release** when a pointer exists, and otherwise
falls back to the original `build/static/js/*.js` glob. A rejected publish
exits before `activate`, so the pointer — and therefore the offline
`yarn analyze --json` report — stays on the previous accepted archive.

## Unit tests (fast, no build, no network)

```bash
node --test iac/scripts/tests/frontend_archive.test.mjs
```

Covers directive stripping (webpack JS tail, CSS block comment, legacy `//@`,
trailing/inline data maps, preservation of the Sentry `debugId` annotation and
of ordinary code mentioning `sourceMappingURL`), tree sanitization, the
prepare/activate pointer state machine, and the CLI round trip.

## End-to-end scenario (real builds + local receivers)

```bash
bash iac/scripts/tests/run-sourcemap-regression.sh
```

Requirements: Node with the frontend dependencies installed
(`cd frontend-new && yarn install`), `yarn`, `curl`, `unzip`, `sha256sum`.
The driver performs four real `yarn build` runs through the unmodified
`iac/scripts/build-and-upload-fe.sh` (only `gcloud` is shimmed on `PATH`):

| Phase | Build # | `PUBLIC_URL`       | Sentry token | Archive receiver | Expectation |
| ----- | ------- | ------------------ | ------------ | ---------------- | ----------- |
| 0     | 9000    | `/compass-no-sentry/` | unset     | accepts          | archive delivered; Sentry receiver gets **zero** upload requests |
| 1     | 7101    | `/compass-reg-one/`   | set       | accepts          | archive/map-free inventory OK; entry + lazy-chunk positions resolve to exact repo file/line/column via the receiver bundle; `yarn analyze --json` report A covers every archive script |
| 2     | 7102    | `/compass-reg-two/`   | set       | **explicit 409 rejection** | script exits non-zero; run-1 tar sha256 unchanged; pointer unchanged; offline `yarn analyze --json` report B is deep-equal to A |
| 3     | 7103    | `/compass-reg-three/` | set       | accepts          | new archive + mapping checks; `yarn analyze --json` report C covers run 3 and differs from A |

All servers, fake `gcloud`, extracted archives and reports live in a fresh
`mktemp -d` directory whose path is printed at the start and retained on
failure. The driver never modifies tracked source files; builds only rewrite
`frontend-new/build` and the git-ignored `.release-analysis` store.

### Fixtures

- `mock-sentry-receiver.mjs` — minimal implementation of the sentry-cli 2.39
  chunk-upload / `artifactbundle/assemble` protocol; reassembles the uploaded
  bundle zip per run under `<state>/receipts/<run>/`. Control endpoints:
  `POST /control/begin?run=<label>`, `GET /control/state`, `GET /healthz`.
- `mock-archive-receiver.mjs` — models the Artifact Registry generic upload
  with immutable per-run accepted artifacts and a configurable explicit
  rejection list (`POST /control/reject {"runs":["7102"]}`);
  `GET /control/hashes`.
- `fake-gcloud.mjs` — `gcloud` shim translating `auth list`,
  `artifacts files list/delete` and `artifacts generic upload` into the archive
  receiver HTTP API. The driver writes a `gcloud` wrapper for it into the
  temporary `PATH`.
- `regression-helpers.mjs` — offline assertions:
  `extract-report`, `assert-reports-equal`, `assert-reports-differ`,
  `assert-report-covers-archive`, `verify-archive`, `check-mappings` (uses the
  `source-map` package from `frontend-new/node_modules` to resolve picked
  generated positions against the receiver-stored maps and the real repo
  sources).
