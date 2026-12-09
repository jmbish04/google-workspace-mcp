ALTER TYPE "gws"."job_kind" ADD VALUE 'drive_pull';--> statement-breakpoint
ALTER TABLE "gws"."ingest_jobs" ADD COLUMN "drive_file_id" integer;--> statement-breakpoint
ALTER TABLE "gws"."ingest_jobs" ADD COLUMN "account" text;--> statement-breakpoint
ALTER TABLE "gws"."ingest_jobs" ADD COLUMN "folder_id" text;--> statement-breakpoint
ALTER TABLE "gws"."ingest_jobs" ADD COLUMN "file_id" text;--> statement-breakpoint
ALTER TABLE "gws"."ingest_jobs" ADD COLUMN "maestro_project_key" text DEFAULT 'google-workspace-mcp' NOT NULL;--> statement-breakpoint
ALTER TABLE "gws"."ingest_jobs" ADD COLUMN "maestro_issue_id" integer;--> statement-breakpoint
ALTER TABLE "gws"."ingest_jobs" ADD CONSTRAINT "ingest_jobs_drive_file_id_drive_files_id_fk" FOREIGN KEY ("drive_file_id") REFERENCES "gws"."drive_files"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ingest_jobs_drive_file_idx" ON "gws"."ingest_jobs" USING btree ("drive_file_id");