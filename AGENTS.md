<!-- BEGIN colby-ecosystem: managed by pull-agents, do not edit inside this block -->
## Machine-wide agent briefings (synced — do not edit here)

Pulled from `jmbish04/colby-ecosystem` by `.github/workflows/agents-sync.yml`, right-sized to this
repo's stack. Read them before your first load-bearing change; where they and the
notes below this block disagree, they win. Edit them in `jmbish04/colby-ecosystem`, never here.

@.agents/ecosystem/AGENTS.md
@.agents/ecosystem/AGENTS-maestro.md
@.agents/ecosystem/AGENTS-github.md
@.agents/ecosystem/AGENTS-cloudflare-workers.md
@.agents/ecosystem/AGENTS-frontend.md
@.agents/ecosystem/AGENTS-python.md
@.agents/ecosystem/AGENTS-mcp.md
@.agents/ecosystem/AGENTS-ai.md

The scripts in `scripts/` carrying a `colby-ecosystem: managed script` banner come from there too.
Use them rather than writing another: `scripts/gh.mjs` is the GitHub entry point
and wraps the `gh-tools` CLI, which already solves the auth this machine trips on.
`scripts/run.sh` is the verbose step runner: source it and put every step through
`run`, so a script that fails on its first line says so instead of reading as a
success. `bash scripts/run.sh --self-check` proves its own checks can fail.

Work is tracked in **colby-maestro** (`https://maestro.hacolby.app/mcp`; on the LAN
or with the tunnel down, `http://192.168.1.61/mcp`; bearer
`$(tokens show WORKER_API_KEY --value-only)`) — never in this repo and never
in colby-ecosystem, which only stores config. Refresh this block with
`.agents/ecosystem/pull-agents`.

Before a step these briefings do not plainly cover — a credential, a host, a database, a deploy, a backup — search **playbooks** on colby-maestro first, on a half-remembered fragment rather than a title, and say in the worklog what you found; write one when you had to work something out that nobody had written down (`.agents/ecosystem/AGENTS.md`, "Write down what you worked out").
<!-- END colby-ecosystem -->

# AGENTS

- At the start of every turn, use the `cloudflare-docs` MCP server to verify Cloudflare assumptions, architecture, and deprecations before writing or changing code.
- Review and apply the best practices in `.agents/skills/` and `.github/skills/` before implementing changes.
- Build new views as React islands on top of the existing Astro + Shadcn foundation, using the dark/moody theme system and subtle contrast instead of heavy borders.
- Enforce Zod validation on backend endpoints, expose OpenAPI v3.1.0 at `/openapi.json`, `/swagger`, and `/scalar`, and keep endpoints strongly typed.
- Every new service or view must expose `/health` and emit structured logs/metrics into the mirrored D1 logging layer.
# Agent Workspace Overview

Welcome to the `core-template-cfw-assets-astro-shadcn` template. This is a unified full-stack template combining Cloudflare Workers (Backend & Assets) with Astro and React + Shadcn/ui (Frontend).

## Core Architecture

- **Backend:** Cloudflare Workers, Hono (Routing), D1 (Database with Drizzle ORM).
- **Frontend:** Astro (SSR/Static Hybrid), React (Interactive Islands), Tailwind CSS, Shadcn/ui.
- **Deployment:** Deployed using Cloudflare Workers Assets via `wrangler.jsonc`.

## Mandatory Agent Directives

This repository relies heavily on AI agents for rapid prototyping and feature generation. If you are an AI agent, you must strictly follow these directives:

1. **Read Startup Rules:** Immediately review `.agent/rules/startup.md` before writing any code. It contains critical instructions for your first steps.
2. **Clean State Execution:** The template's default UI has been deliberately wiped clean and replaced with a temporary template-routing warning. Build the user's requested frontend directly from `src/frontend/pages/index.astro` or the route structure you introduce, and keep the shared header available on every page.
3. **Environment Strictness:** We use `worker-configuration.d.ts` for Cloudflare types. Never manually define `interface Bindings`. Always use `Bindings: Env` on Hono applications.
4. **Runtime Baseline:** Use Node.js 22+ when working with Wrangler or regenerating `worker-configuration.d.ts`.
5. **Package Management:** Default to `pnpm` for package installation and script execution.
6. **Authentication Rule:** Use the Secrets Store binding `WORKER_API_KEY` for protected API authentication and session creation. Do not add a `users` table back into this template.
7. **Schema Layout:** Keep Drizzle tables under `db/schemas/${useCase}/${tableName}.ts` and use Drizzle-Zod for API typing where table schemas are involved.
8. **Modularization:** Keep new code modular. Split helpers, components, routes, and persistence code by concern instead of adding large multipurpose files.
9. **Template Replacement Prompt:** If the user gives you the landing-page replacement prompt, replace the starter frontend, preserve the shared header, and keep the dynamic docs pointers to `/openapi.json`, `/swagger`, and `/scaler`.
10. **Frontend Errors:** Never use Chrome/browser alerts. Route every frontend error through the centralized frontend error handling utility and keep the copy-to-clipboard success/error feedback within shadcn components.
11. **Dependency Hygiene:** Follow `.agent/rules/dependency-maintenance.md` whenever dependencies, Wrangler, or generated Cloudflare types may be stale.
12. **Architecture Rules:** Follow `.agent/rules/architecture.md` and `.agent/rules/frontend-error-handling.md` for auth, modularization, and frontend error UX conventions.
12b. **Outgoing email:** Follow `.agent/rules/gmail-html-standard.md` for ANY change to how an email body is built. Never hand-write inline CSS in a tool call — send `markdown` or semantic `html` and let `compose.ts` apply the standard.
13. **CI Ownership:** If GitHub Actions or Cloudflare PR deployment checks fail because of frozen lockfiles, outdated dependencies, or stale Wrangler types, fix them in the same turn by refreshing pnpm dependencies and re-running validation before handing work back.
14. **Import Path Aliases:** ALWAYS use tsconfig path aliases (`@/backend/*`, `@/backend/db/*`, `@/backend/ai/*`, etc.) for all backend imports. Never use relative imports (`../../foo`). Run `node scripts/migrate-imports.mjs` to convert existing relative imports. See `.agent/rules/import-paths.md` for details.
15. **Comprehensive Documentation:** Every backend TypeScript file must have a file-level JSDoc comment explaining its purpose, key features, and usage. Every exported function/class must have JSDoc with `@param`, `@returns`, `@throws`, and `@example` tags where applicable. See `.agent/rules/docstrings.md` for standards.
16. **Agent Meta-Maintenance:** Update `AGENTS.md` and `.agent/rules` files when you add/modify features that future agents should know about. Keep rules concise (<12,000 chars per file), avoid duplication, and resolve conflicts. See `.agent/rules/meta-maintenance.md` for guidelines.
17. **Production Deploys:** Deploys are **not** automatic. When a deploy is needed — especially after a merge to `main` — trigger the manual **Deploy** workflow (`.github/workflows/deploy.yml`) via GitHub Actions → Deploy → *Run workflow*, or `gh workflow run deploy.yml`. It runs `pnpm run deploy` (astro build → remote D1 migrations → `wrangler deploy`). Requires the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repo secrets. Nothing reaches production until this runs.
    - **Migrate-only:** if only the D1 schema changed and the Worker doesn't need redeploying, run the **Migrate D1** workflow (`.github/workflows/migrate.yml`, `gh workflow run migrate.yml`) — it applies remote migrations (`pnpm run migrate:remote`) without a full deploy.
    - **Inspecting failures:** to debug a failed run, `gh run list --workflow=deploy.yml` (or `ci.yml` / `migrate.yml`) to find the run id, then `gh run view <id> --log-failed` for just the failing step's log (full log: `gh run view <id> --log`). Fix, then re-trigger the workflow.
18. **Drive IDs, never URLs:** Google APIs key off the bare Drive **id**, not the url. Whenever a tool/utility accepts Drive ids as params — especially arrays — normalize every element first: use `extractGoogleId(input)` (single) or `parseDriveRefs(input: string | string[])` (array → `{ requested, id }[]`, deduped, blanks dropped) from `@/backend/google/core/ids`. This means a caller can pass a full Docs/Sheets/Drive **url** in any element and it still resolves. `sheet-export.ts` and `doc-export.ts` are the reference consumers. Never pass a raw url straight to a Google API call.
19. **Shared Data Toolkit:** This template ships an isomorphic data/array/object utility toolkit built on [Remeda](https://github.com/remeda/remeda). Reach for it before hand-rolling array/object plumbing. Import from `@/backend/utils/data` on the Worker side and `@/lib/data` on the frontend — both re-export the same isomorphic core at `@/shared/data-utils`. It exposes curated Remeda re-exports (`pipe`, `groupBy`, `unique`, `sortBy`, `pick`, `difference`, …), the full Remeda surface as `R`, and template helpers Remeda doesn't ship (`diffArrays`, `findWhere`, `toggleInArray`, `moveItem`, `keyBy`, `compact`, `ensureArray`, `deal`, `truncate`, `tryParseJson`). Add genuinely-shared helpers to the shared core (never duplicate per-surface). Live demo + docs at `/showcase/utilities`. See `.agent/rules/data-utilities.md`.
20. **Linked GAS submodule (`gas/` → core-template-gas):** Standalone Apps Script projects the worker RUNS via `scripts.run` (currently `email-to-pdf`) live in the separate [`core-template-gas`](https://github.com/jmbish04/core-template-gas) repo, linked here as the **`gas/` git submodule**; their source is at `gas/projects/<name>/`. This worker does **not** build or deploy them — the submodule is excluded from the worker toolchain (not a pnpm package; outside `tsconfig` `include`; ignored by vitest/oxlint). The worker only (a) stores each project's per-account `scriptId` in `backend/appscript/gas-projects.ts` (override at runtime via `set_gas_script` / `global_config` key `gas_script:<project>:<account>`), and (b) invokes it (`gmail_to_pdf` with `via:"appscript"` → `scripts.run`). **Commits made inside `gas/` belong to core-template-gas, not this repo** — commit + push them to core-template-gas, then `git add gas` here to bump the recorded pointer. **Before editing anything under `gas/`, READ AND FOLLOW `gas/AGENTS.md`** — that repo has its own conventions (Deno/esbuild TS→GAS build, per-project `project.json` + root `projects.json` registry, deploy-affected CI, per-project `accounts[]` for multi-account deploy). Fresh clones must run `git submodule update --init` to populate `gas/`; after a core-template-gas merge, repoint with `git -C gas checkout master && git -C gas pull && git add gas`.

21. **Drive: one account creates, both can open.** `src/backend/drive/both-accounts.ts` adds the missing one of the owner's two accounts to every file this Worker creates or touches. Both Google clients call it after a create, and `mcp/tool-runner.ts` calls it for each file a tool names. A NEW create tool goes in `CREATE_TOOLS` there, so it runs in the personal account. A new Google create endpoint goes in `CREATE_URL`. It never shares another person's file and never sends a notification email. `DRIVE_SHARE_BOTH=off` stops it.

## Google Workspace MCP — Feature Map (this worker's real surface)

The `/mcp` surface is **code-mode-only** (Cloudflare search+execute pattern) to keep
the client tool-catalog under ~1k tokens. Only two tools are advertised; the full
`TOOLS` catalog stays internal.

- **Code-mode surface** (`mcp/server.ts` + `mcp/tools.ts#MCP_EXPOSED_TOOLS`): only
  `code_mode_search` (writes JS filtering `codemode.tools()` **inside the sandbox**,
  returns just the subset — never dumps the catalog) and `code_mode_run` (`await
  tools.<name>(args)`) are exposed; both carry an `outputSchema`. Sandbox in
  `mcp/code-mode.ts`. Add new tools to `TOOLS`; they're reachable in-sandbox, not
  advertised. Never remove the two from `MCP_EXPOSED_TOOLS`.
- **Central tool-runner** (`mcp/tool-runner.ts`): every tool call (server + code-mode)
  routes through `runTool` → **input sanitization** (`mcp/text-sanitize.ts`: mojibake
  + HTML-entity repair on content-key fields; `code` is deliberately NOT a content key)
  + **mandatory cross-account shadow search** for read-only tools in `SHADOW_TOOLS`.
- **`/mcp` auth — both doors** (`mcp/server.ts#resolveSub`, `mcp/oauth.ts`):
  `Authorization: Bearer <WORKER_API_KEY>` (constant-time) resolves to the default
  Workspace identity, the bare email from `auth/provider.ts#resolveAccount`
  (`GOOGLE_WORKSPACE_ACCOUNT_EMAIL || GOOGLE_USER_TO_IMPERSONATE || justin@126colby.com`
  — `||`, the vars ship as ""). OAuth `/authorize` renders a page offering **Passcode**
  (same secret, never named in UI/errors) or Google sign-in; passcode grants bind to the
  default identity, 1-year access tokens. Registration is open, so the **Passcode POST
  only completes for a redirect host on `oauth.ts#PASSCODE_REDIRECT_HOSTS`** (claude.ai,
  `*.claude.ai`, claude.com, `*.claude.com`, loopback) — otherwise a phishing link could trade one passcode entry for
  a year of full Workspace access. Google sign-in stays open to any host: it binds the
  signer's own identity. Failed passcodes are `console.warn`ed (host + client_id only).
  Live check: `scripts/auth-check.mjs`.
- **Batch-first Docs engine** (Maestro plan `5c89f396506d`; tools in
  `mcp/docs-engine-tools.ts`, pure helpers in `docs/`): every engine write goes through
  `docs/batch-runner.ts#runBatch` → `writeControl` passed through, new `revisionId`
  returned, Google failures typed by `docs/batch-errors.ts` (`REVISION_CONFLICT`,
  `INVALID_REQUEST`+`requestIndex`, `UNKNOWN_REQUEST_TYPE`, `WRITE_MODE_REFUSED`,
  `GOOGLE_ERROR`; Google's text kept in `googleMessage`) — never a raw 400.
  `docs_get_json` leads with `summary` (`docs/doc-summary.ts`: revisionId, documentMode,
  flattened tabs). `docs_set_page_setup` (`docs/page-setup.ts`) always sets `tabId`
  (margins fail without it) and names only the set fields (never `"*"`).
  `asUser`/`acct` live in `mcp/tool-common.ts` so spread-in tool modules avoid a
  circular value import of `tools.ts`.
  Positions: `docs_outline` (elements with range/style/bullet/table+cell/preview,
  per-tab endIndex, `format:"lines"`) and `docs_find` (all matches, bold true|false|
  "mixed", `inSuggestion`, never across a non-text element or cell). All pure index
  code lives in ONE module, `docs/index-core.ts` (`positions.ts`/`outline.ts`/`find.ts`
  and `locate.ts#flattenTabs|foldCase` re-export it): `code_mode_run` gets it as the
  frozen `docs` object by SOURCE TEXT (`mcp/sandbox-docs-helpers.ts`), so every function
  there must be a top-level `function` using only its params + same-file functions + inline
  anonymous callbacks (a cross-module call compiles to `__vite_ssr_import_0__.x`, which
  the sandbox lacks; a guard test enforces this). Table formulas were measured live:
  table at `i` starts `i+1`, empty cell (r,c) para `i+4+r(2C+1)+2c`, next insertAt
  `i+3+R(2C+1)`. `docs/__fixtures__/reference-resume.structure.json` is the real
  2026-10-08 reference resume structure (final positions) used by tests.
  Layout spec → batch: `docs_build_from_spec` (`mcp/docs-spec-tools.ts`) validates
  `docs/spec/schema.ts` (theme tokens + `styles` presets, checked with Zod paths), compiles
  with `docs/spec/compile.ts` (forward structure inserts → cell fills LAST to FIRST →
  bullets → styles at FINAL positions, identical ranges merged), sends ONE batch pinned to
  the read revision, re-reads and (insert mode) checks the text before/after is unchanged.
  Text before a table omits its last newline (the table's own newline ends it); only a table
  first/after a table/after a page break gets an empty gap paragraph. Every text/paragraph
  style names ALL managed fields, so inserts never inherit heading/bullet/link style.
  Google refuses `pageBreakBefore` on table-cell paragraphs — `requests.ts` leaves it out
  there. The golden resume spec (`docs/spec/golden/resume.ts`) compiles to 181 requests
  whose layout equals the reference exactly. `table_factory` = `docs/table-spec.ts` spec +
  same compiler, appended at the tab end in 1 batch (old `table-format.ts` kept for tests).
- **Dev Worker**: `pnpm run deploy:dev` → `google-workspace-mcp-dev` (`env.dev` in
  `wrangler.jsonc`, dev-only D1/KV/R2, no crons, no Hyperdrive/Vectorize, SELF_RPC →
  dev). Check with `pnpm run deploy:dev:dry-run` first. Never deploy prod from an agent.
  Google OAuth for dev: `pnpm run oauth:dev-setup` (`scripts/setup-dev-oauth.mjs`) checks
  both client files (gcloud project/APIs, live token + redirect probes), then
  `wrangler secret bulk --env dev` sets GOOGLE_CLIENT_ID/SECRET + the per-account pair.
  It refuses any non-`-dev` Worker. Normal web clients have no redirect-URI API: the
  script opens the Console page and re-checks.
- **Formatting-safe edits**: `docs_edit_text` (one occurrence; `insertText` inside the
  match + `deleteContentRange`, no style requests; mixed-style match →
  `{ok:false,mixedStyles:true,runs}`; non-text-element match →
  `{ok:false,spansNonText:true,runs}`; tracked-change match →
  `{ok:false,hasSuggestions:true,runs}` (the matched text carries a pending suggestion,
  so editing it would rewrite text whose author has not had it accepted/rejected — the
  agent must ask the user to resolve the suggestions first; this is only about the
  matched text, not the rest of the document's indices); the batch
  is pinned to the `revisionId` of the read via `writeControl.requiredRevisionId`
  (reported back as `pinnedRevision`), so a concurrent edit throws a clear "document
  changed, retry" error instead of a raw Google API 400 or deleting the wrong range;
  headers and footers are NOT searched; resolver `docs/locate.ts#locateText`, shared
  with `docs_style_text` via `GoogleDocsClient.findElement` — which calls
  `locateText` with no options, so `docs_style_text` always matches case-sensitively
  in the first tab, with no `matchCase`/`tabId` control. Tab ids resolve through
  `docs/locate.ts#flattenTabs`, so nested `childTabs` ids work) and `sheets_update_values`
  (values.update; `valueInputOption` defaults to USER_ENTERED, pass RAW for text from an
  untrusted or third-party source so `=IMPORTXML(...)` is stored, not executed).
  The Preserve/Redesign/Clarify editing policy lives in `mcp/code-mode.ts#apiGuide`.
- **Gmail compose — HTML is the standard** (`backend/gmail/compose.ts`): EVERY outgoing
  body goes through `composeBody`, which ALWAYS produces an HTML part following the
  **Gmail HTML standard** recorded in the colby-maestro plan *"Gmail HTML standard +
  draft studio"* (`fc8124b830f8`) — that plan is the authority, this is the summary:
  Arial/Helvetica **14px/1.5 #222222**; paragraphs are **`<p>` with `margin:0 0 16px 0`**
  (never an empty paragraph or stacked `<br>` — faked spacing collapses differently in
  every client, and the blank spacer divs in a body copied out of Gmail are DROPPED);
  links `#1155cc` underlined; `<ul>/<ol>` `padding-left:24px` with `<li>`
  `margin-bottom:6px`; `<blockquote>` 2px `#dadce0` left rule; class hooks
  `.highlight-red` (`#c5221f`/600) and `.signature`; container
  `max-width:650px;width:100%;text-align:left;background-color:transparent` — explicitly
  NOT a centered boxed card on a grey field. Every style is INLINE via `juice`: Gmail
  does support `<style>` with class/element/ID selectors and media queries
  (developers.google.com/workspace/gmail/design/css), but a `<style>` block does not
  survive quoting, so only media queries are left in one. A plain `body` string is
  escaped into the same paragraphs — there is no text-only send path any more, and the
  text/plain alternative keeps the blank line between paragraphs. It also (a) sanitizes
  (`<script>`/`<iframe>`/`<form>`/`<svg>`/on*/`javascript:`), (b) STRIPS the hidden
  `ref:<uuid>` markers and authorship watermarks belonging to OTHER messages, so an
  agent revising a previous draft no longer stacks up a second and third reference
  id, (c) stamps exactly one `ref:<uuid>` (`data-plaintext="omit"`, so it stays out
  of text/plain), (d) refuses a body that sanitizes to nothing (`GmailBodyError`),
  and (e) returns a `report` of everything removed, surfaced as `body` on the tool
  result. Never hand-write inline CSS in a tool call — send `markdown` or `html`.
  `prebuilt: true` ships pre-signed bytes (gmail_draft_html) unchanged.
  **Sender name**: `From` is `"Justin Bishop" <…>` on sends AND drafts, resolved from
  `global_config.email_sender_name` (set via the `set_sender_name` tool), else Gmail's
  own send-as `displayName`, cached 10 min per account; `mime.ts#formatAddress`.
  Attachments unchanged: unified `attachments[]` (`{driveFileId}` | `{blob,filename,
  mimeType}` | `{driveFileId, as:"link"}`, `outgoing-attachments.ts`), cumulative
  encoded 25 MiB budget, per-item Drive-link overflow + per-attachment report.
  MIME in `mime.ts`; orchestration in `build-outgoing.ts`.
- **Gmail verification harness** (`backend/gmail/harness/`, route
  `POST /api/gmail-harness/run`, agent-auth): proves the DEPLOYED worker, not the
  suite. Creates a real draft via `GmailService.createDraft` from a known markdown
  body (+ inline `cid:` image + file), reads it back from Gmail, checks the stored
  html/text/headers/parts against the standard (`checks.ts`), round-trips
  `getDraft`→`updateDraft`, deletes it. Each check has a severity; failed
  critical/major → `verdict:"fail"` + HTTP 503; any skipped → `incomplete`, never
  `pass`. `{"plant":"<name>"}` (`plant.ts`) injects a known regression into the
  checked COPY to prove a check can go red live. Run it after every deploy that
  touches `gmail/`. Draft-edit/attachment/transport contract:
  `docs/gmail-draft-attachment-transport-contract.md`.
- **Draft studio** (`backend/gmail/draft-studio.ts`, tables `email_drafts` /
  `email_draft_revisions` / `email_draft_comments`, page `/gws/draft-studio`): an email
  revised on the worker instead of in Gmail, for when it will take several rounds.
  MCP `email_draft_studio_create|update|get|list|send`; each update is an append-only
  numbered revision, so the page can diff any two (`shared/text-diff.ts`). The human
  edits in Tiptap (ReUI rich-text-editor-1 kit as shipped; `shared/tiptap-email.ts`
  serializes Tiptap→clean HTML on the Worker, `tiptapToHtml` — hand-written because
  `@tiptap/html`'s generateHTML needs a DOM/vm workerd has no support for) or
  highlights a passage and
  leaves a comment the agent reads back. Live updates come from the `EmailDraftRoom`
  DO (`draft-room.ts`, hibernatable WebSockets) — it holds NO state, every event is
  just a cue to re-read D1, so the feature degrades to "press refresh". Notifiers live
  in `draft-room-notify.ts`: `draft-room.ts` imports `cloudflare:workers`, which only
  resolves in workerd, so nothing but `_worker.ts` may import it. Gmail is touched only
  by `as:"gmail_draft"` (promote) or `as:"send"`.
- **Native-HTML drafts + authorship watermark** (`backend/gmail/authored-html.ts`):
  `gmail_draft_html` ALWAYS builds an HTML body shaped like Gmail's own compose
  (the house standard above — `<p>` paragraphs, 650px container), keeps the hidden
  white `ref:<uuid>`, and appends a hidden
  `[authored v1 <uuid> <n> <mac12>]` tag to every paragraph/list item (HMAC over
  normalised text + link hrefs). `gmail_verify_authorship` classifies blocks in a
  thread as verified / altered / missing / unmarked (untagged text inside the
  sender's quote = someone else's inline reply). Key: random, `global_config`
  `email_authorship_key` — NEVER derive it from WORKER_API_KEY (each email is an
  offline oracle). Hidden markers carry `data-plaintext="omit"` so
  `compose.ts#htmlToPlainText` keeps them out of text/plain. `via:"appscript"`
  creates the draft through the workspace-bridge GAS project instead of REST.
- **workspace-bridge GAS** (`backend/appscript/bridge.ts#runBridgeAction`, source
  `gas/projects/workspace-bridge`): Execution API `scripts.run runBridge(action,
  params)` → envelope `{ok,result}|{ok:false,code,error}`. Actions: `health`,
  `gmail.createDraft|updateDraft|getDraft|listDrafts`, `docs.hygiene` (MCP
  `docs_hygiene`: entities/markdown/heading markers/blank runs, range edits only).
  Runs on the Worker's OAuth token (Execution API always runs as the caller), so it
  lapses with that token — a public Web App was considered and rejected
  (`docs/decisions/2026-09-29-apps-script-bridge-public-web-app.md`). Register each
  account's scriptId with `set_gas_script({project:"workspace-bridge",…})`.
- **Scheduled email** (`backend/gmail/scheduled-email.ts`, table `scheduled_emails`):
  `schedule_email(send_at ISO-8601 UTC)` persists the full spec — Gmail has NO native
  scheduled-send API. Sweep runs on the `*/5` cron, claims each due row **atomically**
  (`scheduled/error → sending` conditional update → no double-send), sends via the
  gmail_send path, marks sent/error (retryable). `list_scheduled_emails` /
  `cancel_scheduled_email`. (Older draft+cron `gmail_schedule_send` → `scheduled_sends`,
  hourly cron, still present.)
- **Email preview + templates**: `email_preview_host` renders a draft and stores it
  (`email_previews`) for a sandboxed-iframe preview at `/gws/email-preview/<id>`.
  `email_templates_list/get/add` + built-in Gmail-safe templates (`backend/gmail/
  email-templates.ts`, table `email_templates`, seeded idempotently) + `/gws/email-templates`
  gallery.
- **Email → PDF** (`backend/gmail/thread-pdf.ts`): `gmail_to_pdf` prints a thread /
  message / message-subset. `via:"render"` (default) → Browser Rendering REST `/pdf`
  (`docs/browser-render.ts#renderHtmlToPdf`) into a worker-served `pdf_url` (previews
  bucket, 48h) and supports `highlights` ([{term,color}] → colored `<mark>`, tag-safe).
  `via:"appscript"` → the account's `email-to-pdf` GAS project (see directive #20) via
  `scripts.run`, saving a native-fidelity PDF to the user's Drive (`drive_url`).
- **Email read** (`backend/gmail/body-extract.ts`): `gmail_get_message` returns body in
  `bodyFormat` `text`(default)|`html`|`rfc`, ALWAYS with `urls:[{label,href}]`;
  `gmail_get_thread` carries per-message `body`+`urls`. `cc`/`bcc` supported on all
  compose tools (drafts included).
- **File contents → Markdown** (`backend/lib/to-markdown.ts`): PDF, Office, OpenDocument
  and Numbers bytes go through `env.AI.toMarkdown` (free for documents, no model runs).
  Used by `read_file_content` (Drive), `gmail_read_attachment` (one attachment, no Drive
  write), and the `doc_text` pipeline (`ocr-service.ts`, `attachment-drive.ts`). Images are
  never sent: Cloudflare runs two paid models per image. A scanned PDF returns "success"
  with only page headings, so `toMarkdown` maps that to null; `unpdf`/docling are fallbacks.
  Each conversion is recorded in core-guardian by `guardian-ai.ts#recordGuardianUsageInBackground`
  over the `GUARDIAN_HTTP` binding (workers.dev is refused, error 1042).
- **Doc/Sheet/PDF preview** (`docs/doc-preview.ts`): `preview_file` (+ `docs_create_from_markdown`
  by default) exports to PDF, rasterizes EACH page to a PNG in the previews R2 bucket
  (48h TTL via bucket lifecycle + hourly `purgeExpiredPreviews`, served `/api/preview/:id`),
  and optionally critiques each page via Ollama (`docs/vision-critique.ts` → `lib/guardian-ai.ts`,
  auth `WORKER_API_KEY`). Returns `{ pdf_url, pages:{pg_N:{image_url, vision_ai_notes}} }`.
- **Exports**: `sheets_export_json` (`google/sheet-export.ts`, table `sheet_export_jobs`)
  and `docs_export` (`google/doc-export.ts`, table `doc_export_jobs`) — array of id/urls
  (via `parseDriveRefs`), cross-account fallback, per-element error items, D1 tracking
  with `requestId` + content hash + source `modifiedTime`. Docs support tab scope
  (single-tab is markdown-only).
- **Accounts**: consumer `@gmail.com`/`@googlemail.com` are OAuth-only (never DWD) —
  `mcp/tokenProvider.ts#isConsumerGoogleAccount`; a missing token → actionable "log in"
  error, not a confusing DWD failure.
- **Collaborative documents** (`backend/db/schemas/documents/`, Postgres via
  Hyperdrive): `documents`, `suggestions`, and `document_comments` are
  first-class records with drizzle-zod schemas. CRUD/list is mounted at
  `/api/documents`, service health at `/api/documents/health`, and the separate
  Postgres migration target is `pnpm db:generate:postgres` →
  `drizzle-postgres/` (never mix these tables into the D1 migration target).
- **New frontend pages** (nav in `frontend/lib/config.ts`): `/gws/draft-studio`
  (+ `/gws/draft-studio/[id]`, `client:only="react"` — Tiptap), `/gws/scheduled-sends`
  (cancel via shadcn AlertDialog), `/gws/email-templates` (marketplace + add),
  `/gws/email-preview/[id]` (sandboxed iframe), `/gws/events-health` (Workspace
  Events E2E: trigger from UI or MCP `run_workspace_e2e_test` /
  `list_workspace_e2e_results`).
- **Workspace Events pipeline**: Pub/Sub push → `POST /api/webhooks/workspace?token=<WORKER_API_KEY>`
  (records `drive_notifications`, invalidates artifact cache). Probe creates a
  folder in Drive, subscribes via Workspace Events (`includeDescendants`) to
  `projects/discovery-383518/topics/workspace-events-topic` (must be the OAuth
  app's GCP project), then creates / renames / comments / deletes a Doc inside
  that folder and polls D1 (`workspace-events/e2e.ts`). UI: `/gws/events-health`.
  MCP: `run_workspace_e2e_test` / `list_workspace_e2e_results`. CLI:
  `node scripts/test-workspace-events-e2e.mjs` (optional `--configure-push`).
  `gen-lang-client-0933201592` `workspace-events-topic-sub` is also pushed to
  this Worker; Gemini usage stays on Core Guardian.

## Template App Surface (reference implementation)

This template ships a real, running app so new projects inherit working patterns
(extend or delete the pieces you don't need). All of it is wired to D1 via Hono;
no mock data.

- **CRITICAL — Agents SDK islands must mount `client:only="react"`, never `client:load`.**
  Any React island using `useAgent`/`useAgentChat`/assistant-ui (the
  agents/PartySocket stack) is browser-only. `client:load` server-renders it
  first, and `useAgent`'s `useMemo` hits a null React dispatcher in the SSR
  worker → `Cannot read properties of null (reading 'useMemo')`, which fails the
  whole route. This was the original "chat not working" bug. Plain fetch-based
  islands (inbox, dashboard, tasks) may use `client:load`. Note: the `ai` binding
  is remote-only, so `wrangler.jsonc` sets `"ai": { "binding": "AI", "remote": true }`.
- **Pages** (Astro SSR + React islands, Monolith dark theme):
  - `/dashboard` — admin dashboard: radial-gauge KPIs + grouped-bar, interactive
    donut, and polished time-series recharts (all OKLCH palette via `ui/chart.tsx`)
    with search + range + status filters. Components under `components/dashboard/`.
  - `/projects`, `/tasks/board` (kanban), `/tasks` (table with **faceted
    multi-select chip filters** — `components/tasks/FacetFilter.tsx`), `/tasks/[id]`.
    Task/kanban/project cards open preview modals. Components under `components/tasks/`.
  - `/notes` — **Tiptap** rich-text editor (`components/notes/`, ReUI
    rich-text-editor-1 kit as shipped); bodies persist as a versioned
    `{v:2,format:"tiptap",value}` JSON envelope in the team-notes `body`
    column, with legacy plain-text AND old `{v:1,format:"plate"}` envelopes
    read through a plain-text fallback (`notes-value.ts`) until re-saved.
  - `/inbox` — two-pane inbox backed by Cloudflare **Email Routing**: the Worker
    `email()` handler (`backend/email/inbound.ts`) stores inbound mail in the
    `email_messages` D1 table; UI under `components/inbox/`, API at `/api/inbox`.
  - `/chat` + `/showcase/{code-mode,browser-hitl,multi-agent,workflows,artifacts,
    mcp,thinking,skills,features}` — every Agents page mounts a LIVE interactive
    island (`components/showcase/`) wired to its Durable Object, not a static doc.
  - `/docs` (docs home, bound to `/api/docs/*`) + `/playbook` — documentation using
    the Shiki-backed `ui/code-block.tsx` (kibo-ui-style, base-ui, copy + tabs).
  - `/settings/{preferences,notifications,webhooks,activity,advanced}` (shared
    sub-nav) and `/notifications` (realtime). Components under `components/settings/`.
- **Schemas** live in `db/schemas/{projects,tasks,stats,settings,notifications}/`
  (drizzle-zod + `*_TABLE_DESCRIPTION`/`*_COLUMN_DESCRIPTIONS` for `/docs`).
- **APIs**: `/api/{projects,tasks,team-notes,settings,webhooks,activity,
  notifications,dashboard}` — CRUD + `?q=` search + filters + pagination. The
  dashboard exposes `/stats`, `/charts`, `/insights` (Workers AI via
  `ai/providers/ai-sdk.ts#getChatModel`).
- **Agents (Durable Objects, all bound + functional)**: `ChatBroker` (assistant-ui
  chat), `OrchestratorAgent` + `ResearcherAgent` + `CoderAgent` (real `getAgentByName`
  RPC delegation), `CodeModeAgent` (executes via `WORKER_LOADERS`), `WorkflowsAgent`
  (live progress via `setState`), `BrowserHitlAgent` (`MYBROWSER`; HITL approval gate),
  `McpAgent` (tool catalog + `callTool`), `ThinkingAgent` (streams reasoning then text),
  `SkillsAgent` (skills registry), `ArtifactAgent` (SQLite versioning), `NotificationsAgent`.
  Invoke via RPC (`getAgentByName`) or `@callable` + client `agent.call` — NEVER
  `stub.fetch`. Migrations are additive (v1→v3); never rewrite a shipped tag.
- **Realtime**: the `NotificationsAgent` Durable Object (`NOTIFICATIONS_AGENT`,
  instance `"global"`) syncs notification state over WebSocket. The client island
  is `components/NotificationsFeed.tsx` (`useAgent` + `onStateUpdate`); REST
  mutations proxy to it via `getAgentByName` (never `stub.fetch`).
- **Shared frontend helpers**: `lib/api.ts` (`apiGet`/`apiSend`/`ApiError`;
  always `credentials: "include"` plus session Bearer when the `gsuite_session`
  cookie is readable) and
  `lib/format.ts` (`relativeTime`/`shortDate`/`compactNumber`). Charts use the
  shadcn `ui/chart.tsx` wrapper + the OKLCH `--chart-1..5` palette in `global.css`.
- **Shared data toolkit** (isomorphic, Remeda-backed): one core at
  `shared/data-utils.ts`, re-exported by `lib/data.ts` (frontend, `@/lib/data`)
  and `backend/utils/data.ts` (`@/backend/utils/data`). Curated Remeda re-exports
  + full `R` namespace + template helpers (`diffArrays`, `findWhere`,
  `toggleInArray`, `moveItem`, `keyBy`, `compact`, `ensureArray`, `deal`,
  `truncate`, `tryParseJson`). Live demo: `/showcase/utilities`.
- **Seed demo data**: `POST /api/seed` (idempotent). Locally:
  `pnpm run migrate:local` then `curl -X POST http://localhost:8787/api/seed`.
- **SSR note**: `src/_worker.ts` exports `start(manifest)` + `createExports()`;
  page requests are rendered via `@astrojs/cloudflare/handler#handle`. Do NOT
  revert this to a bare `env.ASSETS.fetch()` fallback — that 404s every SSR page.
- **Auth**: signed session cookie only (no `users`/`sessions` table). Auth gates
  `/api/admin/*`; the feature APIs are intentionally open so the template runs
  out of the box. Tighten before production.
