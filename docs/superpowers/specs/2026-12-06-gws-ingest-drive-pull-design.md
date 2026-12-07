# Google Drive Folder & Document Pull API on `gws-ingest` — Design Specification

- **Project:** `google-workspace-mcp` (`services/gws-ingest` on Proxmox LXC 156, `192.168.1.234:8765`)
- **Colby Maestro Plan:** [`a1a7c3dcbc8f`](https://maestro.hacolby.app/projects/google-workspace-mcp/plans/a1a7c3dcbc8f)
- **Partner Colby Maestro Plan (`core-resumes`):** [`8e1c6c858fd4`](https://maestro.hacolby.app/projects/core-resumes/plans/8e1c6c858fd4)
- **Companion Repo Spec:** `docs/superpowers/specs/2026-12-06-gws-ingest-drive-pull-design.md`
- **Companion Repo Plan:** `docs/superpowers/plans/2026-12-06-gws-ingest-drive-pull-plan.md`
- **Cross-Functional Launch Partner:** `core-resumes` (`docs/superpowers/specs/2026-12-06-unstructured-data-pipeline-rag-design.md`)
- **Date:** `2026-12-06`
- **Status:** Ready for Operator Review

---

## 1. Intent & Why

Local and LAN data pipelines (starting with `core-resumes`'s Unstructured Data & Resume Template RAG pipeline) need a repeatable, authenticated LAN HTTP interface to enumerate Google Drive folders and pull Google Docs / binary files (Markdown, DOCX, PDF, plain text, and full Google Docs tabbed AST JSON) without duplicating Google OAuth credentials across machines or cluttering Google Drive with temporary exported copies.

`gws-ingest` already runs as a systemd FastAPI service on LXC 156 (`http://192.168.1.234:8765`), authenticates LAN callers with `Authorization: Bearer <WORKER_API_KEY>`, and talks to the `google-workspace-mcp` Cloudflare Worker via `/mcp` `code_mode_run` (which holds the canonical Google OAuth grants for both `jmbish04@gmail.com` and `justin@126colby.com`). Today `gws-ingest` only exposes `/health`, `/search`, and `/rules` (Gmail-only helpers in `worker_client.py`), even though its Postgres `gws` schema already defines `rule_target = 'drive'`, `job_kind = 'index_drive_file'`, `gws.drive_files`, and `gws.file_contents`.

Expanding `gws-ingest` in Python — paired with a hosted ReUI `/health` frontend page and `/api/gsuite-health` VPC probe on the `google-workspace-mcp` Worker while keeping MCP OAuth/tool semantics untouched — gives every LAN service one maintainable, multi-account LAN gateway for Google Drive retrieval with live hosted observability.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
1. Expose authenticated FastAPI endpoints on `gws-ingest` (`192.168.1.234:8765`) to:
   - Recursively list files inside one or more Google Drive folders (`POST /drive/folders/list`, `GET /drive/folders/{folder_ref}/files`), accepting either bare Drive IDs or full `drive.google.com` URLs.
   - Pull any Drive file or Google-native Doc/Sheet/Slide in-memory (`POST /drive/files/pull`, `GET /drive/files/{file_id}/content`) in caller-requested export formats (`text/markdown`, `application/pdf`, `application/vnd.openxmlformats-officedocument.wordprocessingml.document`, `text/plain`, `text/html`, or `raw`) via `get_file_metadata` + `drive_download_base64` — creating zero temporary files in Google Drive while preserving the true `source_mime_type` and original file `name`.
   - Fetch the lossless multi-tab Google Docs structural AST (`GET /drive/docs/{doc_id}/ast`) via `docs_get_json` (`includeTabsContent=true`) so downstream template analyzers inspect exact tabs, fonts, heading styles, margins, and bullet nesting.
   - Resolve multi-account ownership deterministically in Python (`worker_client.py`): when `account` is omitted, iterate configured `GWS_ACCOUNTS` (`jmbish04@gmail.com`, `justin@126colby.com`) on empty folder results or `404` file responses (since `Bearer <WORKER_API_KEY>` defaults to Workspace on `/mcp` and `drive_folder_tree` / `drive_download_base64` do not auto-fallback across accounts on 404). Record the winning `resolved_account` on every response and DB write.
   - Support `target = 'drive'` rules in `poller.py` / `jobs.py` (`index_drive_file`) so folders registered via `POST /rules` can also be indexed into `gws.drive_files` + `gws.file_contents` + `gws.content_chunks` (`@cf/baai/bge-m3`, `1,024` dims via Core Guardian).
2. **Hosted Health Frontend Page + Health API (Operator Review Comment `#9ea9fb83864c`):**
   - Enforce constant-time `WORKER_API_KEY` bearer authentication on every `/drive/*` route.
   - On LXC 156 `gws-ingest` (`192.168.1.234:8765`), expose canonical JSON `GET /api/health` (`200` / `503` checking `postgres`, `guardian_embeddings`, `worker`, and `drive_gateway`, plus formatted `gws.drive_files` / `gws.file_contents` / `gws.ingest_jobs` counts) alongside content-negotiated `GET /health` (returning JSON for `Accept: application/json` / curl probes and a dark-surface HTML status view for browser `Accept: text/html`).
   - On the hosted `google-workspace-mcp` Cloudflare Worker (`https://google-workspace-mcp.hacolby.workers.dev`), bind LXC 156 `:8765` via a Cloudflare VPC Service (`GWS_INGEST` over the existing healthy `proxmox` tunnel `74451ffa-0481-4f01-8fbc-9149214c714e`), expand `GET /api/gsuite-health` and `POST /api/health/run` with `postgres_hyperdrive` (`gws.*` row & queue counts) and `gws_ingest_daemon` (live VPC probe to LXC 156 `GET /api/health`), and upgrade the hosted ReUI dark `frame` `/health` frontend page (`src/frontend/pages/health.astro` + `src/frontend/components/gsuite-agents/HealthPanel.tsx`) with KPI `Frame` tiles, ReUI `DataGrid` check modules, `Intl.NumberFormat` counts, on-demand re-run, and updated `Copy for coding agent` diagnostics.

### Non-Goals
- Altering `/mcp` OAuth or MCP tool account-scoping semantics on the `google-workspace-mcp` Worker (all multi-account Drive fallback stays inside `services/gws-ingest`, while Worker changes are strictly scoped to the `GWS_INGEST` VPC binding, `/api/gsuite-health` + `/api/health`, and the hosted `/health` ReUI frontend).
- Mutating, creating, moving, or changing permissions on Google Drive files from `gws-ingest`.

### Anti-Goals
- Calling `docs_export` for routine pulls (which writes sidecar exported files next to templates inside the user's Google Drive folder). Always use `drive_download_base64` with `exportMimeType`.
- Calling `docs_get` instead of `docs_get_json` (which drops `tabs` because `includeTabsContent` is omitted).
- Storing raw Google OAuth tokens or service-account keys on LXC 156.

---

## 3. Constraints

- **Host & Runtime:** Proxmox LXC 156 (`192.168.1.234:8765`), Python 3.11+ managed by `uv` (`/opt/gws-ingest`), systemd service `gws-ingest.service`.
- **Auth:** `Authorization: Bearer <WORKER_API_KEY>` compared with `hmac.compare_digest`. Never expose the literal secret name `WORKER_API_KEY` in HTTP error messages (`401 {"detail": "unauthorized"}`).
- **AI & Embeddings:** Any chunk embedding inside `gws-ingest` (`index_drive_file`) routes exclusively through Core Guardian (`gws_ingest/guardian.py`, `@cf/baai/bge-m3`, `1,024` dims).
- **Size Ceiling:** `drive_download_base64` enforces a `15 MB` ceiling per file; `gws-ingest` surfaces HTTP `413` cleanly if exceeded.
- **Migration Numbering:** `drizzle-postgres/0002_organic_omega_flight.sql` already exists; the Postgres migration for `gws.ingest_jobs` is `drizzle-postgres/0003_gws_ingest_drive_jobs.sql`.

---

## 4. Approaches Considered

1. **(Chosen) Expand `services/gws-ingest` FastAPI + Multi-Account `WorkerClient` over `/mcp` `code_mode_run`:**
   - Adds `extract_drive_id`, multi-account fallback (`GWS_ACCOUNTS`), `list_folder_files` (`drive_folder_tree`), `pull_file` (`get_file_metadata` + `drive_download_base64`), and `get_doc_ast` (`docs_get_json`) to `gws_ingest/`, exposes typed FastAPI routes in `api.py`, and adds `drive_file_id` to `gws.ingest_jobs` (`0003_gws_ingest_drive_jobs.sql`).
   - *Pros:* Zero Worker redeploy risk, zero new daemons, zero duplicate Google credentials, handles personal Gmail (`jmbish04@gmail.com`) and Workspace (`justin@126colby.com`) folders transparently.
   - *Cons:* ~150–400 ms extra hop through the Worker `/mcp` per file, negligible for template/document pulls.
2. **Modify `google-workspace-mcp` Worker `runTool()` to Auto-Retry All Drive Reads Across Accounts:**
   - *Rejected:* Changes global MCP semantics for interactive Claude/agent callers where explicit account scoping matters, whereas handling account fallback in `gws-ingest` keeps Worker behavior unchanged.
3. **Direct Google Service Account Keys on LXC 156 / Client Machines:**
   - *Rejected:* Scatters credentials and loses OAuth grant parity with `google-workspace-mcp`.

### 4.1 Edge Worker vs Proxmox LXC Workload Split (Why Not Move the Entire App to an LXC Behind a Cloudflare Tunnel Like `maestro.hacolby.app`?)

`maestro.hacolby.app` runs cleanly on a local host behind a Cloudflare Tunnel (with the Worker as fallback) because `colby-maestro` is a stateless Hono + Astro + QuickJS-WASM app over Postgres (`HYPERDRIVE`) + `OAUTH_KV` that had zero Workflows, zero R2 buckets, zero inbound Email Routing, and was hitting the `128 MB` Worker isolate RAM ceiling on large `314`-route OpenAPI + rich-editor bundles.

By contrast, `google-workspace-mcp` and `core-resumes` rely on stateful Cloudflare Edge primitives that have no zero-ops drop-in on a bare LXC:
- **Stateful Durable Object Agents & Yjs Rooms (`12` DO classes in `google-workspace-mcp`, `14` DO classes in `core-resumes`):** `DocumentCollaborationRoom` (persisted Yjs CRDT SQLite rooms), `EmailDraftRoom`, `RoleChatAgent`, `GoogleDocsAgent`, `SyncBroadcastAgent`, and `CircuitBreaker` rely on Cloudflare-managed per-object SQLite durability, WebSocket hibernation, and alarms.
- **Cloudflare Workflows, Inbound Email Routing & Push Webhooks:** `core-resumes` runs `3` durable Cloudflare `Workflows` (`RoleAssetsWorkflow`, `RoleAnalysisWorkflow`, `FreelanceIntakeWorkflow`) plus direct edge MIME ingestion (`email()` for `job-pipeline@hacolby.app`), while `google-workspace-mcp` terminates Google Workspace Events CloudEvents and public MCP OAuth 2.1 callbacks (`claude.ai` / ChatGPT connectors) even if home fiber blips or a Proxmox node reboots.
- **What *Does* Belong on Proxmox LXC/VM (and Already Lives There):** Everything that exceeds a Worker's `128 MB` RAM or `30s` CPU/wall budget — **Postgres 17 + `pgvector` HNSW indexes** (LXC 104 / LXC 109), **heavy multi-account Google Drive/Gmail binary & AST sync** (`gws-ingest` Python FastAPI on LXC 156), **PyTorch/C++ Docling layout chunking** (`unstructured-ingest` Python), **self-hosted Firecrawl** (LXC 163), **BrowserOS Chromium** (VM 131), and **continuous ATS scraping** (`jobpipe` on VM 132) — runs natively on Proxmox at `< 1 ms` LAN latency to Postgres.

---

## 5. Data Schema, Relationships & Diagrams

### 5.1 Existing Tables Considered (`gws` schema on LXC 109 Postgres)
- `gws.accounts` — **Reused as-is.** Maps `resolved_account` email (`jmbish04@gmail.com` or `justin@126colby.com`) via `store.account_id(conn, email)` to satisfy `gws.drive_files.account_id NOT NULL`.
- `gws.drive_files` — **Reused as-is.** Tracks `(account_id, drive_file_id)` unique pairs, `name`, `mime_type`, `parent_drive_id`, `md5`, `modified_at`, `content_id`, and `indexed`.
- `gws.file_contents` — **Reused as-is.** Deduplicates extracted text by `sha256` with `extraction_method` (`'pdf_text' | 'ocr' | 'docling' | 'office_md' | 'plain'`).
- `gws.ingest_rules` & `gws.ingest_rule_hits` — **Reused as-is.** Already define `target = 'drive'`, `RuleConditions.driveFolderIds`, and `ingest_rule_hits.drive_file_id`.
- `gws.ingest_jobs` — **Extended in `0003_gws_ingest_drive_jobs.sql`.** Adds `drive_file_id` FK -> `gws.drive_files(id)` plus Colby Maestro provenance columns (`maestro_project_key`, `maestro_issue_id`).

### 5.2 Drizzle Schema Changes (`src/backend/db/schemas/gws/ingest.ts`)

```typescript
export const ingestJobs = gws.table(
  "ingest_jobs",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    kind: jobKind("kind").notNull(),
    messageId: integer("message_id").references(() => gmailMessages.id, { onDelete: "cascade" }),
    attachmentId: integer("attachment_id").references(() => gmailAttachments.id, { onDelete: "cascade" }),
    driveFileId: integer("drive_file_id").references(() => driveFiles.id, { onDelete: "cascade" }),
    status: jobStatus("status").notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    runAfter: timestamp("run_after", { withTimezone: true }).notNull().defaultNow(),
    lockedBy: text("locked_by"),
    lockedAt: timestamp("locked_at", { withTimezone: true }),
    error: text("error"),
    maestroProjectKey: text("maestro_project_key").notNull().default("google-workspace-mcp"),
    maestroIssueId: integer("maestro_issue_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("ingest_jobs_claim_idx").on(t.status, t.runAfter),
    index("ingest_jobs_drive_file_idx").on(t.driveFileId),
  ],
);
```

SQL migration (`drizzle-postgres/0003_gws_ingest_drive_jobs.sql`):
```sql
ALTER TABLE gws.ingest_jobs
  ADD COLUMN IF NOT EXISTS drive_file_id integer REFERENCES gws.drive_files(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS maestro_project_key text NOT NULL DEFAULT 'google-workspace-mcp',
  ADD COLUMN IF NOT EXISTS maestro_issue_id integer;

CREATE INDEX IF NOT EXISTS ingest_jobs_drive_file_idx ON gws.ingest_jobs (drive_file_id);

-- Retention policy executed on poller sweep:
-- DELETE FROM gws.ingest_jobs WHERE status = 'done' AND created_at < now() - interval '30 days';
```

### 5.3 FastAPI Pydantic Payloads (`services/gws-ingest/gws_ingest/api.py`)

```python
class DriveFolderListRequest(BaseModel):
    folder_refs: list[str] = Field(min_length=1, max_length=25, description="Drive folder IDs or full URLs")
    max_nodes: int = Field(default=200, ge=1, le=1000)
    include_folders: bool = False
    mime_types: list[str] | None = None
    account: str | None = None

class DriveFileNode(BaseModel):
    id: str
    name: str
    mime_type: str
    path: str
    parent_id: str | None = None
    root_folder_id: str
    resolved_account: str
    md5_checksum: str | None = None
    size_bytes: int | None = None
    modified_time: str | None = None
    web_view_link: str | None = None
    is_folder: bool = False

class DriveFilePullRequest(BaseModel):
    file_ref: str = Field(min_length=1, description="Drive file ID or URL")
    export_mime_type: str = Field(
        default="text/markdown",
        pattern=r"^(text/markdown|text/plain|text/html|application/pdf|application/vnd\.openxmlformats-officedocument\.wordprocessingml\.document|raw)$",
    )
    include_doc_ast: bool = False
    record_in_db: bool = False
    account: str | None = None
    maestro_project_key: str = "core-resumes"
    maestro_issue_id: int | None = None

class DriveFilePullResponse(BaseModel):
    id: str
    name: str
    resolved_account: str
    source_mime_type: str
    delivered_mime_type: str
    md5_checksum: str | None = None
    sha256: str
    size_bytes: int
    modified_time: str | None = None
    text: str | None = None
    content_base64: str
    doc_ast: dict[str, Any] | None = None
```

### 5.4 Every Relationship, Stated One by One

| Source Column | Target Table & Column | Cardinality | Enforcement | On Delete |
| --- | --- | --- | --- | --- |
| `gws.drive_files.account_id` | `gws.accounts.id` | M:1 | FK `drive_files_account_id_fkey` + unique `(account_id, drive_file_id)` | `RESTRICT` |
| `gws.drive_files.content_id` | `gws.file_contents.id` | M:1 (nullable) | FK `drive_files_content_id_fkey` | `SET NULL` |
| `gws.ingest_rule_hits.drive_file_id` | `gws.drive_files.id` | M:1 (nullable) | FK `ingest_rule_hits_drive_file_id_fkey` | `CASCADE` |
| `gws.ingest_jobs.drive_file_id` | `gws.drive_files.id` | M:1 (nullable) | FK `ingest_jobs_drive_file_id_fkey` | `CASCADE` |
| `gws.content_chunks.content_id` | `gws.file_contents.id` | M:1 (nullable) | FK `content_chunks_content_id_fkey` | `CASCADE` |
| `gws.ingest_jobs.maestro_project_key` | Colby Maestro `projects.key` | M:1 (logical) | `NOT NULL DEFAULT 'google-workspace-mcp'` | Retained |
| `gws.ingest_jobs.maestro_issue_id` | Colby Maestro `issues.issue_id` | M:1 (logical, nullable) | 9-digit integer Maestro issue ID | Retained |

### 5.5 Mermaid ER & Sequence Diagrams

```mermaid
erDiagram
    GWS_ACCOUNTS ||--o{ GWS_DRIVE_FILES : "owns (1:M, RESTRICT)"
    GWS_FILE_CONTENTS ||--o{ GWS_DRIVE_FILES : "dedupes bytes by sha256 (1:M, SET NULL)"
    GWS_FILE_CONTENTS ||--o{ GWS_CONTENT_CHUNKS : "splits into bge-m3 chunks (1:M, CASCADE)"
    GWS_DRIVE_FILES ||--o{ GWS_INGEST_JOBS : "queued via drive_file_id (1:M, CASCADE)"
    GWS_DRIVE_FILES ||--o{ GWS_INGEST_RULE_HITS : "matched by folder rule (1:M, CASCADE)"
    GWS_INGEST_RULES ||--o{ GWS_INGEST_RULE_HITS : "evaluates (1:M, CASCADE)"

    GWS_DRIVE_FILES {
        int id PK
        int account_id FK
        text drive_file_id
        text name
        text mime_type
        text parent_drive_id
        text md5
        timestamptz modified_at
        int content_id FK
        bool indexed
    }
    GWS_FILE_CONTENTS {
        int id PK
        text sha256 UK
        int size_bytes
        text mime_type
        text extracted_text
        extraction_method extraction_method
    }
    GWS_INGEST_JOBS {
        int id PK
        job_kind kind
        int message_id FK
        int attachment_id FK
        int drive_file_id FK
        job_status status
        text maestro_project_key
        int maestro_issue_id
    }
```

```mermaid
sequenceDiagram
    participant CR as "core-resumes Python Pipeline (LAN)"
    participant GWS as "LXC 156 gws-ingest FastAPI (:8765)"
    participant WKR as "google-workspace-mcp Worker (/mcp)"
    participant PG as "LXC 109 Postgres (gws.*)"

    CR->>GWS: POST /drive/folders/list (Bearer API token, folder_refs)
    GWS->>GWS: extract_drive_id(ref) + iterate GWS_ACCOUNTS if account omitted
    GWS->>WKR: code_mode_run -> tools.drive_folder_tree({folderId, as_user})
    WKR-->>GWS: Drive entries + resolved_account
    GWS-->>CR: { files: DriveFileNode[] }

    CR->>GWS: POST /drive/files/pull (file_ref, export_mime_type="text/markdown", include_doc_ast=true)
    GWS->>WKR: tools.get_file_metadata({fileId, as_user})
    GWS->>WKR: tools.drive_download_base64({fileId, exportMimeType, as_user})
    GWS->>WKR: tools.docs_get_json({documentId, as_user})
    WKR-->>GWS: True metadata + exported bytes + tabbed Docs AST
    opt record_in_db = true
        GWS->>PG: Upsert gws.accounts + gws.drive_files + gws.file_contents (sha256)
    end
    GWS-->>CR: DriveFilePullResponse (resolved_account, source_mime_type, sha256, text, doc_ast)
```

```mermaid
flowchart TB
    subgraph Edge["Cloudflare Edge (Thin Tunnel Front Door, OAuth Vault & AI Router)"]
        CFT["proxmox Cloudflare Tunnel (74451ffa…)<br/>• resumes.hacolby.app -> http://192.168.1.51:8787<br/>• maestro.hacolby.app -> http://192.168.1.61:8787<br/>• VPC Services: GWS_INGEST (:8765) & FIRECRAWL (:3002)"]
        GWSW["google-workspace-mcp Worker<br/>• Hosted ReUI /health UI + /api/gsuite-health<br/>• Google OAuth 2.1 Vault & Keepalive<br/>• 12 DO Agents & Yjs CRDT Rooms + /mcp"]
        EMW["Thin Inbound Email Shim (core-resumes Worker)<br/>• job-pipeline@hacolby.app -> POST /api/email/inbound<br/>• R2 Buckets & Cloudflare Images"]
        CG["core-guardian Worker<br/>• Central AI Router, Budget Ledger & Kill-Switch<br/>• @cf/baai/bge-m3 (1,024d) & Multimodal Vision OCR"]
    end

    subgraph LXC104["Proxmox LXC 104 • core-resumes Dedicated Server (192.168.1.51, vg_sda 5.5 TB Pool)"]
        NODE["core-resumes.service • @astrojs/node Standalone (:8787, 6 GiB Heap)<br/>• Consolidated ReUI Frame Frontend (Codex FE-01..FE-10 + Unstructured Dialog)<br/>• Native Node ws WebSockets & Long-Running Agent/Pipeline Runners (No DOs/Workflows)<br/>• scripts/start-node.mjs Secret Bootstrap via tokens-tunnel (:7700)"]
        PG104["PostgreSQL 17 + pgvector (127.0.0.1:5432, < 0.1 ms Loopback)<br/>• core_resumes: app.*, jobs.*, career.kb_* HNSW vector(1024)"]
    end

    subgraph Proxmox["Proxmox Sibling LXCs & VMs (192.168.1.0/24 Direct LAN)"]
        LXC156["LXC 156 • gws-ingest Python FastAPI (192.168.1.234:8765)<br/>• Heavy multi-account Drive folder tree & 15 MB binary/MD pulls<br/>• Tabbed Docs AST (docs_get_json), Gmail sync & sha256 dedup<br/>• GET /api/health (JSON) + GET /health (HTML/JSON) -> LXC 109 gws.* PG"]
        LXC163["LXC 163 • Self-Hosted Firecrawl (192.168.1.7:3002)<br/>• Startup website, description, logo & ATS board discovery"]
        VM131["VM 131 • BrowserOS Chromium (192.168.1.68:9200 via SSH :22)<br/>• Settled DOM rendering for Wonsulting & JS-heavy pages"]
        PYING["claude-farm-1 LXC / Mac • unstructured-ingest (uv Python + Docling)<br/>• PyTorch/C++ Docling HybridChunker + Substack Vol. 040 parser<br/>• ATS board verifier + Drive template AST profiler"]
        VM132["VM 132 • jobpipe Continuous ATS Daemon<br/>• Consumes LISTEN/NOTIFY jobpipe & stages discovered startup jobs"]
    end

    CFT ==>|"HTTP & WebSocket"| NODE
    EMW -->|"Bearer WORKER_API_KEY"| CFT
    GWSW -->|"env.GWS_INGEST VPC"| CFT --> LXC156
    NODE <==>|"< 0.1 ms Loopback SQL"| PG104
    GWSW & NODE & LXC156 & PYING -->|"All AI / Embeddings / OCR"| CG
    LXC156 -->|"/mcp code_mode_run"| GWSW
    NODE & PYING -->|"LAN HTTP :8765"| LXC156
    NODE & PYING -->|"LAN HTTP :3002"| LXC163
    PYING -->|"SSH :22 -> :9200"| VM131
    PYING -->|"LAN :5432 + NOTIFY jobpipe"| PG104 --> VM132
```

---

## 6. What Is Left to the Builder

- Exact factoring between `services/gws-ingest/gws_ingest/drive.py` and `worker_client.py`.
- `httpx` timeout and retry backoff jitter within a `60s` per-call ceiling.
