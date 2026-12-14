/**
 * @fileoverview HealthPanel — the hosted human-facing `/health` dashboard island.
 *
 * Fetches live binding, secret, environment, Postgres (Hyperdrive), and LXC 156
 * `gws-ingest` VPC daemon probes from `GET /api/gsuite-health`, renders:
 * - An overall status banner with Re-run Probes + Copy for coding agent actions
 * - Four ReUI `Frame` KPI tiles (`gws.drive_files`, `gws.file_contents`,
 *   `gws.gmail_messages`, `gws.ingest_jobs`) formatted via `Intl.NumberFormat`
 * - A ReUI `DataGrid` of all subsystem checks
 *
 * UX rules honored: ReUI `Frame` + `DataGrid` + `Badge` primitives, semantic
 * design tokens only (no raw palette colors, no raw `<table>`, no pie/donut
 * charts), `Intl.NumberFormat` for every visible count/latency, NO browser
 * `alert`/`confirm`/`prompt`, and `logError` for fetch failures.
 */

"use client";

import { useTable, type ColumnDef } from "@tanstack/react-table";
import {
  ActivityIcon,
  AlertTriangleIcon,
  CheckCircle2Icon,
  DatabaseIcon,
  FileTextIcon,
  HardDriveIcon,
  LayersIcon,
  MailIcon,
  RefreshCwIcon,
  XCircleIcon,
} from "lucide-react";
import * as React from "react";
import { z } from "zod";

import { CopyButton } from "@/components/CopyButton";
import { Badge } from "@/components/reui/badge";
import {
  DataGrid,
  DataGridContainer,
  dataGridFeatures,
  type DataGridFeatures,
} from "@/components/reui/data-grid/data-grid";
import { DataGridColumnHeader } from "@/components/reui/data-grid/data-grid-column-header";
import { DataGridScrollArea } from "@/components/reui/data-grid/data-grid-scroll-area";
import { DataGridTable } from "@/components/reui/data-grid/data-grid-table";
import {
  Frame,
  FrameDescription,
  FrameHeader,
  FramePanel,
  FrameTitle,
} from "@/components/reui/frame";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { logError } from "@/lib/error-log";
import { formatCount, formatLatency } from "@/lib/format";
import { cn } from "@/lib/utils";

/** Counts returned by the `postgres_hyperdrive` probe for `gws.*` tables. */
export type GwsIngestCounts = {
  drive_files?: number;
  file_contents?: number;
  gmail_messages?: number;
  ingest_jobs?: number;
};

/** One subsystem check result from `/api/gsuite-health`. */
export type CheckResult = {
  status: "ok" | "fail" | "degraded";
  latencyMs?: number;
  error?: string;
  missing?: string[];
  database?: string;
  pgvector?: string | null;
  counts?: GwsIngestCounts;
  httpStatus?: number;
  checks?: Record<string, unknown>;
  accounts?: unknown[];
};

/** Full `/api/gsuite-health` response shape. */
export type HealthReport = {
  status: "ok" | "fail" | "degraded";
  timestamp: string;
  checks: Record<string, CheckResult>;
};

const NormalizedStatusSchema = z
  .string()
  .optional()
  .transform((val): "ok" | "fail" | "degraded" =>
    val === "ok" || val === "degraded" || val === "fail" ? val : "fail",
  );

const CheckResultSchema = z
  .object({
    status: NormalizedStatusSchema,
    latencyMs: z.number().optional(),
    error: z
      .unknown()
      .optional()
      .transform((val) => {
        if (val === undefined || val === null) return undefined;
        if (typeof val === "string") return val;
        try {
          return JSON.stringify(val);
        } catch {
          return String(val);
        }
      }),
    missing: z.array(z.string()).optional(),
    database: z.string().optional(),
    pgvector: z.string().nullable().optional(),
    counts: z
      .object({
        drive_files: z.number().optional(),
        file_contents: z.number().optional(),
        gmail_messages: z.number().optional(),
        ingest_jobs: z.number().optional(),
      })
      .optional(),
    httpStatus: z.number().optional(),
    checks: z.record(z.string(), z.unknown()).optional(),
    accounts: z.array(z.unknown()).optional(),
  })
  .passthrough();

export const HealthReportSchema = z.object({
  status: NormalizedStatusSchema,
  timestamp: z.string().optional().default(() => new Date().toISOString()),
  checks: z.record(z.string(), CheckResultSchema).default({}),
});

/** Validate and normalize a raw `/api/gsuite-health` payload. */
export function parseHealthReport(raw: unknown): HealthReport {
  const parsed = HealthReportSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error("Malformed health report payload");
  }
  return parsed.data;
}

type OverallStatus = "ok" | "fail" | "degraded";

type CheckRow = {
  id: string;
  label: string;
  status: OverallStatus;
  latencyMs?: number;
  detail: string;
};

/** Human labels for the known subsystem keys. */
export const CHECK_LABELS: Record<string, string> = {
  d1: "D1 Database",
  kv: "KV (Sessions)",
  secrets: "Secrets Store",
  env: "Environment Vars",
  oauth: "Google OAuth",
  subscriptions: "Workspace Events",
  postgres_hyperdrive: "Postgres (Hyperdrive)",
  gws_ingest_daemon: "gws-ingest Daemon (LXC 156)",
};

/** Map a status to semantic ReUI badge variant, icon, and label. */
function statusVisual(status: OverallStatus) {
  switch (status) {
    case "ok":
      return {
        label: "Healthy",
        badgeVariant: "success-light" as const,
        icon: CheckCircle2Icon,
        tone: "text-foreground",
      };
    case "degraded":
      return {
        label: "Degraded",
        badgeVariant: "warning-light" as const,
        icon: AlertTriangleIcon,
        tone: "text-warning-foreground",
      };
    default:
      return {
        label: "Failing",
        badgeVariant: "destructive-light" as const,
        icon: XCircleIcon,
        tone: "text-destructive",
      };
  }
}

/** Build a concise human-readable detail string for a subsystem row. */
function formatCheckDetail(id: string, result: CheckResult): string {
  if (result.error) return result.error;
  if (result.missing?.length) return `Missing: ${result.missing.join(", ")}`;
  if (id === "postgres_hyperdrive" && result.database) {
    return result.pgvector
      ? `Database ${result.database} · pgvector ${result.pgvector}`
      : `Database ${result.database}`;
  }
  if (id === "gws_ingest_daemon") {
    const subKeys = result.checks ? Object.keys(result.checks) : [];
    const suffix = subKeys.length ? ` (${subKeys.join(", ")})` : "";
    const statusPart = result.httpStatus != null ? `HTTP ${formatCount(result.httpStatus)}` : "—";
    return `${statusPart}${suffix}`;
  }
  if (Array.isArray(result.accounts)) {
    return `${formatCount(result.accounts.length)} account(s) checked`;
  }
  return "Probe passed";
}

/**
 * Build a ready-to-paste prompt that wraps the current health report so a coding
 * agent can fix any failing checks.
 */
export function buildAgentPrompt(report: HealthReport): string {
  return `You are a senior Cloudflare Workers engineer working on this Worker (Hono + Drizzle/D1 + Postgres/Hyperdrive + Astro SSR + Cloudflare Agents SDK).

Below is the live health report from \`GET /api/gsuite-health\`. Investigate and FIX every check whose status is not "ok". For each failing/degraded check, identify the root cause and give the exact code or config change.

Health report (captured ${report.timestamp}):
\`\`\`json
${JSON.stringify(report, null, 2)}
\`\`\`

Where to look by check:
- d1: the \`DB\` D1 binding in \`wrangler.jsonc\`, drizzle migrations, and \`src/backend/db/\`.
- kv: the \`SESSIONS\` KV binding in \`wrangler.jsonc\`.
- secrets: a Secrets Store binding name vs \`secret_name\` mismatch, or a secret missing from the store. Check \`src/backend/utils/health.ts\` against \`secrets_store_secrets\` in \`wrangler.jsonc\`.
- env: a required var listed in \`checkEnvVars\` (\`src/backend/utils/health.ts\`) missing from \`wrangler.jsonc\` \`vars\`.
- oauth / subscriptions: Google OAuth grants in D1 (\`google_accounts\`) and Workspace Events subscriptions.
- postgres_hyperdrive: \`HYPERDRIVE\` binding in \`wrangler.jsonc\` and LXC 109 Postgres (\`gws.*\` tables + \`vector\` extension).
- gws_ingest_daemon: \`GWS_INGEST\` VPC service binding in \`wrangler.jsonc\` pointing at \`http://192.168.1.234:8765\` over tunnel \`74451ffa-0481-4f01-8fbc-9149214c714e\` and systemd unit \`gws-ingest\` on LXC 156.

After any \`wrangler.jsonc\` binding change run \`pnpm run cf-typegen\`. Return a concrete, file-by-file fix plan, then apply it.`;
}

/** Skeleton placeholders shown while the initial probe is in flight. */
function LoadingSkeleton() {
  return (
    <div className="space-y-4">
      <Frame>
        <FramePanel>
          <Skeleton className="h-16 w-full" />
        </FramePanel>
      </Frame>
      <Frame>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <FramePanel key={i}>
              <Skeleton className="h-20 w-full" />
            </FramePanel>
          ))}
        </div>
      </Frame>
      <Frame>
        <FramePanel>
          <Skeleton className="h-56 w-full" />
        </FramePanel>
      </Frame>
    </div>
  );
}

export function HealthPanel() {
  const [report, setReport] = React.useState<HealthReport | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [failed, setFailed] = React.useState(false);

  const runChecks = React.useCallback(async () => {
    setLoading(true);
    setFailed(false);
    try {
      const res = await fetch("/api/gsuite-health", {
        method: "GET",
        headers: { accept: "application/json" },
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`/api/gsuite-health returned ${res.status} ${res.statusText}`);
      const raw: unknown = await res.json();
      setReport(parseHealthReport(raw));
    } catch (error) {
      setFailed(true);
      logError({
        title: "Health check failed",
        message: "Could not load the health report from /api/gsuite-health.",
        detail: error,
        source: "HealthPanel.runChecks",
      });
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void runChecks();
  }, [runChecks]);

  const rows = React.useMemo<CheckRow[]>(() => {
    if (!report?.checks) return [];
    return Object.entries(report.checks).map(([id, result]) => ({
      id,
      label: CHECK_LABELS[id] ?? id,
      status: result.status,
      latencyMs: result.latencyMs,
      detail: formatCheckDetail(id, result),
    }));
  }, [report]);

  const columns = React.useMemo<ColumnDef<DataGridFeatures, CheckRow>[]>(
    () => [
      {
        id: "label",
        accessorKey: "label",
        header: ({ column }) => <DataGridColumnHeader column={column} title="Subsystem" />,
        cell: ({ row }) => (
          <div className="flex flex-col gap-0.5">
            <span className="font-medium text-foreground">{row.original.label}</span>
            <span className="font-mono text-xs text-muted-foreground">{row.original.id}</span>
          </div>
        ),
        size: 220,
      },
      {
        id: "status",
        accessorKey: "status",
        header: ({ column }) => <DataGridColumnHeader column={column} title="Status" />,
        cell: ({ row }) => {
          const v = statusVisual(row.original.status);
          return <Badge variant={v.badgeVariant}>{v.label}</Badge>;
        },
        size: 120,
      },
      {
        id: "latencyMs",
        accessorKey: "latencyMs",
        header: ({ column }) => <DataGridColumnHeader column={column} title="Latency" />,
        cell: ({ row }) => (
          <span className="font-mono text-xs text-muted-foreground">
            {formatLatency(row.original.latencyMs)}
          </span>
        ),
        size: 110,
      },
      {
        id: "detail",
        accessorKey: "detail",
        header: ({ column }) => <DataGridColumnHeader column={column} title="Details" />,
        cell: ({ row }) => (
          <span
            className={cn(
              "text-xs break-words",
              row.original.status === "fail" ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {row.original.detail}
          </span>
        ),
        size: 320,
      },
    ],
    [],
  );

  const table = useTable({
    features: dataGridFeatures,
    data: rows,
    columns,
    getRowId: (row) => row.id,
    initialState: { pagination: { pageSize: 50, pageIndex: 0 } },
  });

  const overall = report?.status ?? "fail";
  const visual = statusVisual(overall);
  const OverallIcon = visual.icon;

  const counts = report?.checks?.postgres_hyperdrive?.counts;
  const passingCount = rows.filter((r) => r.status === "ok").length;
  const totalCount = rows.length;

  const kpiTiles = [
    {
      id: "drive_files",
      label: "Drive Files",
      table: "gws.drive_files",
      value: counts?.drive_files,
      icon: HardDriveIcon,
    },
    {
      id: "file_contents",
      label: "File Contents",
      table: "gws.file_contents",
      value: counts?.file_contents,
      icon: FileTextIcon,
    },
    {
      id: "gmail_messages",
      label: "Gmail Messages",
      table: "gws.gmail_messages",
      value: counts?.gmail_messages,
      icon: MailIcon,
    },
    {
      id: "ingest_jobs",
      label: "Ingest Jobs",
      table: "gws.ingest_jobs",
      value: counts?.ingest_jobs,
      icon: LayersIcon,
    },
  ];

  return (
    <div className="mx-auto w-full max-w-5xl space-y-6 p-4 lg:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-semibold tracking-tight text-foreground">
            <ActivityIcon className="size-5" /> Service Health
          </h1>
          <p className="text-sm text-muted-foreground">
            Live Worker, Postgres (Hyperdrive), and LXC 156 gws-ingest VPC probes.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" onClick={() => void runChecks()} disabled={loading}>
            <RefreshCwIcon className={cn("size-4", loading && "animate-spin")} />
            {loading ? "Probing…" : "Re-run Probes"}
          </Button>
          {report ? (
            <CopyButton
              label="Copy for coding agent"
              copiedLabel="Copied"
              text={buildAgentPrompt(report)}
            />
          ) : null}
        </div>
      </div>

      {loading && !report ? (
        <LoadingSkeleton />
      ) : failed && !report ? (
        <Frame>
          <FramePanel>
            <FrameHeader>
              <FrameTitle className="flex items-center gap-2 text-destructive">
                <XCircleIcon className="size-4" /> Health probe unavailable
              </FrameTitle>
              <FrameDescription>
                Could not load the health report from /api/gsuite-health. Use “Re-run Probes” to
                retry — details were logged to the error console.
              </FrameDescription>
            </FrameHeader>
          </FramePanel>
        </Frame>
      ) : report ? (
        <>
          {/* Overall status banner */}
          <Frame>
            <FramePanel>
              <div className="flex flex-wrap items-center justify-between gap-3 p-4">
                <div className="flex items-center gap-3">
                  <OverallIcon className={cn("size-6 shrink-0", visual.tone)} />
                  <div>
                    <div className="flex items-center gap-2">
                      <span className={cn("text-base font-semibold", visual.tone)}>
                        {visual.label}
                      </span>
                      <Badge variant={visual.badgeVariant}>
                        {formatCount(passingCount)} / {formatCount(totalCount)} passing
                      </Badge>
                    </div>
                    <div className="text-xs text-muted-foreground">
                      Last checked {new Date(report.timestamp).toLocaleString()}
                    </div>
                  </div>
                </div>
                {loading ? (
                  <RefreshCwIcon className="size-4 animate-spin text-muted-foreground" />
                ) : null}
              </div>
            </FramePanel>
          </Frame>

          {/* 4 ReUI Frame KPI tiles for gws.* Postgres ingest metrics */}
          <Frame>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {kpiTiles.map((tile) => {
                const TileIcon = tile.icon;
                return (
                  <FramePanel key={tile.id}>
                    <div className="flex items-start justify-between gap-2 p-4">
                      <div className="space-y-1">
                        <div className="text-xs font-medium text-muted-foreground">
                          {tile.label}
                        </div>
                        <div className="text-2xl font-semibold tracking-tight text-foreground">
                          {formatCount(tile.value)}
                        </div>
                        <div className="font-mono text-xs text-muted-foreground">{tile.table}</div>
                      </div>
                      <TileIcon className="size-4 shrink-0 text-muted-foreground" />
                    </div>
                  </FramePanel>
                );
              })}
            </div>
          </Frame>

          {/* Subsystem checks DataGrid */}
          <Frame>
            <FramePanel>
              <FrameHeader>
                <FrameTitle className="flex items-center gap-2">
                  <DatabaseIcon className="size-4" /> Subsystem Checks
                </FrameTitle>
                <FrameDescription>
                  Isolated probes across Cloudflare bindings, Hyperdrive Postgres, and the LXC 156
                  gws-ingest VPC service.
                </FrameDescription>
              </FrameHeader>
              <DataGrid
                table={table}
                recordCount={rows.length}
                isLoading={loading}
                tableLayout={{
                  dense: true,
                  headerBackground: true,
                  rowBorder: true,
                  width: "auto",
                }}
              >
                <DataGridContainer>
                  <DataGridScrollArea orientation="horizontal">
                    <DataGridTable />
                  </DataGridScrollArea>
                </DataGridContainer>
              </DataGrid>
            </FramePanel>
          </Frame>
        </>
      ) : null}
    </div>
  );
}
