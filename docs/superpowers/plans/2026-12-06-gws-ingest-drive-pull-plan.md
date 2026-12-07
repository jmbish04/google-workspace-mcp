# `gws-ingest` Drive Folder & Document Pull API Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Expand `services/gws-ingest` (LXC 156 FastAPI at `192.168.1.234:8765`) with multi-account Google Drive folder-listing, zero-side-effect file/Doc export, Google Docs tabbed AST retrieval, and Drive rule polling.

**Architecture:** `gws-ingest` keeps all Google OAuth grants inside the `google-workspace-mcp` Worker by calling `drive_folder_tree`, `get_file_metadata`, `drive_download_base64`, and `docs_get_json` over `/mcp` `code_mode_run`, iterating configured `GWS_ACCOUNTS` (`jmbish04@gmail.com`, `justin@126colby.com`) on empty/404 responses so personal and Workspace Drive folders resolve transparently without redeploying the Worker. Migration `0003_gws_ingest_drive_jobs.sql` adds `drive_file_id` and Maestro provenance columns to `gws.ingest_jobs`.

**Tech Stack:** Python 3.11+ (`uv`), FastAPI, Pydantic v2, `httpx`, `psycopg` v3, Drizzle ORM (`drizzle-postgres`), PostgreSQL 17 (`gws` schema on LXC 109), `pytest`.

**Spec:** `docs/superpowers/specs/2026-12-06-gws-ingest-drive-pull-design.md` · **Colby Maestro Plan:** [`a1a7c3dcbc8f`](https://maestro.hacolby.app/projects/google-workspace-mcp/plans/a1a7c3dcbc8f) (partner plan on `core-resumes`: [`8e1c6c858fd4`](https://maestro.hacolby.app/projects/core-resumes/plans/8e1c6c858fd4)).

## Global Constraints

- Host & service: LXC 156 (`192.168.1.234:8765`), `/opt/gws-ingest`, systemd unit `gws-ingest.service`.
- Auth: `Authorization: Bearer <WORKER_API_KEY>` verified with `hmac.compare_digest`; never print `WORKER_API_KEY` in HTTP error bodies (`401 {"detail": "unauthorized"}`).
- Zero temporary Drive clutter: always export Google Docs via `drive_download_base64` (`exportMimeType`), never `docs_export`.
- Multi-tab Docs AST: always call `docs_get_json` (`includeTabsContent=true`), never `docs_get`.
- Embeddings: all embeddings inside `index_drive_file` route through Core Guardian (`gws_ingest/guardian.py`, `@cf/baai/bge-m3`, `1,024` dims).
- Migration numbering: `drizzle-postgres/0003_gws_ingest_drive_jobs.sql` (`0002` already exists).

## Review Focus

- Personal-account Drive folder (`1kmH1i7Pg22CbbLlhhPv8fpLf9C65l-e1` owned by `jmbish04@gmail.com`) queried without `account`: Worker default `justin@126colby.com` returns `entries: []` or `404`; `WorkerClient` must try `GWS_ACCOUNTS` and return the `jmbish04@gmail.com` files with `resolved_account="jmbish04@gmail.com"`.
- Full Google Drive / Docs URLs (`https://drive.google.com/drive/u/0/folders/1kmH1i7Pg22CbbLlhhPv8fpLf9C65l-e1`, `https://docs.google.com/document/d/1KdmCBK.../edit?tab=t.0`) passed in `folder_refs` or `file_ref`: `extract_drive_id` must normalize them to bare IDs and reject garbage strings (`"not a url!"`) with HTTP `422`.
- Native Google Doc pulled with `export_mime_type="text/markdown"`: `drive_download_base64` mutates `mimeType` to `text/markdown`; `pull_file` must preserve `source_mime_type="application/vnd.google-apps.document"` and original `name` via `get_file_metadata`.
- Oversized binary (`> 15 MB`) rejected by `drive_download_base64`: `POST /drive/files/pull` must return HTTP `413` instead of an unhandled `500`.
- Unauthenticated or wrong-token request to `/drive/folders/list`, `/drive/files/pull`, or `/drive/docs/{id}/ast`: must return HTTP `401 {"detail": "unauthorized"}` with no secret name leaked.

---

### Task 1: Schema & Migration `0003_gws_ingest_drive_jobs.sql`

**Files:**
- Modify: `src/backend/db/schemas/gws/ingest.ts`
- Create: `drizzle-postgres/0003_gws_ingest_drive_jobs.sql`
- Modify: `services/gws-ingest/gws_ingest/store.py`
- Test: `services/gws-ingest/tests/test_pg.py`

**Interfaces:**
- Produces: `store.upsert_drive_file(conn, account_email: str, meta: dict[str, Any], content_sha256: str | None = None, extracted_text: str | None = None, extraction_method: str = "plain") -> int`
- Produces: `store.enqueue_drive_file(conn, drive_file_pk: int, maestro_project_key: str = "google-workspace-mcp", maestro_issue_id: int | None = None) -> bool`
- Produces: `store.purge_completed_jobs(conn, older_than_days: int = 30) -> int`

- [ ] **Step 1: Write the failing Postgres store tests in `services/gws-ingest/tests/test_pg.py`**
  Assert `upsert_drive_file` creates/updates `gws.accounts`, `gws.file_contents` (deduped by `sha256`), and `gws.drive_files`, `enqueue_drive_file` deduplicates open `index_drive_file` jobs on `drive_file_id`, and `purge_completed_jobs` deletes only `status='done'` rows older than 30 days.
- [ ] **Step 2: Run `pytest` to verify the new tests fail**
  Run: `cd services/gws-ingest && uv run --with pytest pytest tests/test_pg.py -v`
- [ ] **Step 3: Add `driveFileId`, `maestroProjectKey`, and `maestroIssueId` to `src/backend/db/schemas/gws/ingest.ts`, write `drizzle-postgres/0003_gws_ingest_drive_jobs.sql`, and implement the store helpers in `services/gws-ingest/gws_ingest/store.py`**
- [ ] **Step 4: Run `pytest` and TypeScript typecheck to verify pass**
  Run: `cd services/gws-ingest && uv run --with pytest pytest -v`
- [ ] **Step 5: Commit**
  `git add src/backend/db/schemas/gws/ingest.ts drizzle-postgres/0003_gws_ingest_drive_jobs.sql services/gws-ingest/gws_ingest/store.py services/gws-ingest/tests/test_pg.py`

---

### Task 2: Drive ID Normalizer & Multi-Account `WorkerClient` Drive Methods

**Files:**
- Create: `services/gws-ingest/gws_ingest/drive.py`
- Modify: `services/gws-ingest/gws_ingest/worker_client.py`
- Test: `services/gws-ingest/tests/test_pure.py`

**Interfaces:**
- Produces: `extract_drive_id(ref: str) -> str` (raises `ValueError` on invalid input)
- Produces: `WorkerClient.list_folder_files(folder_ref: str, *, account: str | None = None, max_nodes: int = 200, include_folders: bool = False, mime_types: list[str] | None = None) -> list[dict[str, Any]]`
- Produces: `WorkerClient.pull_file(file_ref: str, *, export_mime_type: str = "text/markdown", include_doc_ast: bool = False, account: str | None = None) -> dict[str, Any]`
- Produces: `WorkerClient.get_doc_ast(doc_ref: str, *, account: str | None = None) -> tuple[str, dict[str, Any]]`

- [ ] **Step 1: Write failing unit tests in `services/gws-ingest/tests/test_pure.py`**
  Test `extract_drive_id` across `/drive/u/0/folders/<id>`, `/document/d/<id>/edit`, `?id=<id>`, bare IDs, and invalid strings; test multi-account fallback when the first account returns `entries: []` or `404` and `jmbish04@gmail.com` succeeds; test `source_mime_type` preservation via `get_file_metadata` + `drive_download_base64` + `docs_get_json`; test `15 MB` error mapping to ` PayloadTooLargeError`.
- [ ] **Step 2: Run `pytest` to confirm failure**
  Run: `cd services/gws-ingest && uv run --with pytest pytest tests/test_pure.py -v`
- [ ] **Step 3: Implement `drive.py` and `WorkerClient` methods**
- [ ] **Step 4: Run `pytest` and plant a deliberate account-fallback break to prove the test fails when broken, then restore**
  Run: `cd services/gws-ingest && uv run --with pytest pytest tests/test_pure.py -v`
- [ ] **Step 5: Commit**
  `git add services/gws-ingest/gws_ingest/drive.py services/gws-ingest/gws_ingest/worker_client.py services/gws-ingest/tests/test_pure.py`

---

### Task 3: FastAPI `/drive/*` Routes, Drive Poller/Job Execution & `/health` Check

**Files:**
- Modify: `services/gws-ingest/gws_ingest/api.py`
- Modify: `services/gws-ingest/gws_ingest/poller.py`
- Modify: `services/gws-ingest/gws_ingest/jobs.py`
- Modify: `services/gws-ingest/README.md`
- Test: `services/gws-ingest/tests/test_api.py`

**Interfaces:**
- Consumes: `WorkerClient.list_folder_files`, `WorkerClient.pull_file`, `WorkerClient.get_doc_ast`, `store.upsert_drive_file`
- Produces HTTP endpoints:
  - `POST /drive/folders/list` & `GET /drive/folders/{folder_id}/files`
  - `POST /drive/files/pull` & `GET /drive/files/{file_id}/content`
  - `GET /drive/docs/{doc_id}/ast`
  - Canonical JSON `GET /api/health` (`postgres` including `drive_files` / `file_contents` / `ingest_jobs` counts, `guardian_embeddings`, `worker`, and `drive_gateway`) + content-negotiated `GET /health` (JSON for `Accept: application/json`, dark HTML status dashboard for browser `Accept: text/html`)

- [ ] **Step 1: Write failing FastAPI TestClient suite in `services/gws-ingest/tests/test_api.py`**
  Cover `401` auth enforcement (no secret name in body), `422` invalid Drive ref, `413` oversized file, `200` folder list across multiple folders, `200` Doc pull with `text/markdown` + `include_doc_ast=true` + `record_in_db=true`, `503` `GET /api/health` when `drive_gateway` fails, and `200` `text/html` on `GET /health` when requested with `Accept: text/html`.
- [ ] **Step 2: Run `pytest` to confirm failure**
  Run: `cd services/gws-ingest && uv run --with pytest pytest tests/test_api.py -v`
- [ ] **Step 3: Implement `/drive/*`, `GET /api/health`, and content-negotiated `GET /health` in `api.py`, `target='drive'` polling in `poller.py`/`jobs.py`, and update `README.md`**
- [ ] **Step 4: Run full test suite**
  Run: `cd services/gws-ingest && uv run --with pytest pytest -v`
- [ ] **Step 5: Commit**
  `git add services/gws-ingest/gws_ingest/api.py services/gws-ingest/gws_ingest/poller.py services/gws-ingest/gws_ingest/jobs.py services/gws-ingest/tests/test_api.py services/gws-ingest/README.md`

---

### Task 4: Apply Migration, Deploy `gws-ingest` to LXC 156 & Verify Live Drive Folder Pull

**Files:**
- Deploy target: Proxmox LXC 156 (`192.168.1.234:8765`, `/opt/gws-ingest`) and Cloudflare Worker `google-workspace-mcp` (`pnpm run deploy`)

- [ ] **Step 1: Back up `gws` tables off-repo with `colby-data` and apply `0003_gws_ingest_drive_jobs.sql`**
- [ ] **Step 2: Push updated `services/gws-ingest` to LXC 156, run `uv sync`, restart `gws-ingest.service`, and deploy the `google-workspace-mcp` Worker (`pnpm run deploy`)**
- [ ] **Step 3: Probe live `http://192.168.1.234:8765/api/health`, hosted `https://google-workspace-mcp.hacolby.workers.dev/api/gsuite-health` + `https://google-workspace-mcp.hacolby.workers.dev/health`, and `POST /drive/folders/list` on `1kmH1i7Pg22CbbLlhhPv8fpLf9C65l-e1` (`Wonsulting Templates`) + `1sXG1MGkEhvURjek62gpWgNokI9yCcrRS` (`Fulltime`)**
  Expected: `200 OK` on both the LAN `/api/health` API and the hosted Worker `/health` ReUI frontend + `/api/gsuite-health` API (`postgres_hyperdrive` and `gws_ingest_daemon` both `ok`), and `7` Wonsulting Docs + `3` Fulltime Docs returned with `resolved_account: "jmbish04@gmail.com"`.
- [ ] **Step 4: Open PR on `jmbish04/google-workspace-mcp` via `scripts/gh.mjs` linked to its Colby Maestro issue**

---

### Task 5: Hosted ReUI `/health` Frontend Page & Worker VPC Health API (`GWS_INGEST` + `/api/gsuite-health`)

**Files:**
- Modify: `wrangler.jsonc` (add `GWS_INGEST` Cloudflare VPC Service binding to `http://192.168.1.234:8765` over the `proxmox` tunnel `74451ffa-0481-4f01-8fbc-9149214c714e`, then run `pnpm exec wrangler types`)
- Modify: `src/backend/api/routes/gsuite/gsuite-health.ts` (add isolated `postgres_hyperdrive` `gws.*` row/queue probe and `gws_ingest_daemon` VPC probe to `GET /api/health` on LXC 156)
- Modify: `src/backend/api/routes/health.ts` (add `gws_ingest_daemon` check alongside `postgres_hyperdrive`)
- Modify: `src/frontend/components/gsuite-agents/HealthPanel.tsx` & `src/frontend/pages/health.astro` (upgrade hosted `/health` page to ReUI dark `frame` KPI tiles + check module `DataGrid` with `Intl.NumberFormat` counts, zero raw digits, live re-run button, and updated `Copy for coding agent` diagnostics)
- Test: `src/backend/api/routes/gsuite/__tests__/gsuite-health.test.ts`

- [ ] **Step 1: Provision `GWS_INGEST` VPC service binding via `wrangler` / Cloudflare API on tunnel `74451ffa-0481-4f01-8fbc-9149214c714e`, bind in `wrangler.jsonc`, and regenerate `worker-configuration.d.ts` via `pnpm exec wrangler types`**
- [ ] **Step 2: Write failing Vitest checks in `src/backend/api/routes/gsuite/__tests__/gsuite-health.test.ts`**
  Assert `GET /api/gsuite-health` isolates `postgres_hyperdrive` (`gws.drive_files`, `gws.file_contents`, `gws.ingest_jobs` counts + `6,000 ms` deadline) and `gws_ingest_daemon` (`env.GWS_INGEST` fetch to `/api/health` with `3,500 ms` timeout, flipping overall status to `fail` when `drive_gateway` or LXC 156 is down).
- [ ] **Step 3: Implement the Worker health API probes in `src/backend/api/routes/gsuite/gsuite-health.ts` and `src/backend/api/routes/health.ts`, and upgrade `src/frontend/components/gsuite-agents/HealthPanel.tsx` (ReUI `frame` surface, `Intl.NumberFormat` counts, `375px` responsive layout)**
- [ ] **Step 4: Run Vitest, `pnpm run types`, and `pnpm run build` to verify clean SSR + client bundle**
- [ ] **Step 5: Commit**
  `git add wrangler.jsonc worker-configuration.d.ts src/backend/api/routes/gsuite/gsuite-health.ts src/backend/api/routes/health.ts src/frontend/components/gsuite-agents/HealthPanel.tsx src/frontend/pages/health.astro src/backend/api/routes/gsuite/__tests__/gsuite-health.test.ts`
