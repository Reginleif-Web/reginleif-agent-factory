CREATE TABLE "chronicle_entries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "chronicle_entries_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"commit_xid" "xid8" DEFAULT pg_current_xact_id() NOT NULL,
	"author_kind" text NOT NULL,
	"author_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"text" text,
	"linked_event_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"erased_at" timestamp with time zone,
	"erased_by" text,
	"erase_reason" text,
	CONSTRAINT "chronicle_entries_seq_unique" UNIQUE("seq"),
	CONSTRAINT "chronicle_entries_author_kind" CHECK ("chronicle_entries"."author_kind" IN ('agent','role','human','system')),
	CONSTRAINT "chronicle_entries_text" CHECK ("chronicle_entries"."erased_at" IS NOT NULL OR "chronicle_entries"."text" IS NOT NULL),
	CONSTRAINT "chronicle_entries_tombstone" CHECK ((("chronicle_entries"."erased_at" IS NULL) = ("chronicle_entries"."erased_by" IS NULL)) AND (("chronicle_entries"."erased_at" IS NULL) = ("chronicle_entries"."erase_reason" IS NULL)) AND ("chronicle_entries"."erase_reason" IS NULL OR "chronicle_entries"."erase_reason" IN ('secret','personal_data')) AND ("chronicle_entries"."erased_at" IS NULL OR "chronicle_entries"."text" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "history_erase_list" (
	"id" uuid PRIMARY KEY NOT NULL,
	"target_table" text NOT NULL,
	"target_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"erased_by" text NOT NULL,
	"erased_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "history_erase_list_target" UNIQUE("target_table","target_id"),
	CONSTRAINT "history_erase_list_table" CHECK ("history_erase_list"."target_table" IN ('history_events','chronicle_entries')),
	CONSTRAINT "history_erase_list_reason" CHECK ("history_erase_list"."reason" IN ('secret','personal_data'))
);
--> statement-breakpoint
CREATE TABLE "history_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "history_events_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"commit_xid" "xid8" DEFAULT pg_current_xact_id() NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"initiator_kind" text NOT NULL,
	"initiator_id" text NOT NULL,
	"kind" text NOT NULL,
	"rationale" text,
	"related_event_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"source_type" text,
	"source_id" uuid,
	"erased_at" timestamp with time zone,
	"erased_by" text,
	"erase_reason" text,
	CONSTRAINT "history_events_seq_unique" UNIQUE("seq"),
	CONSTRAINT "history_events_initiator_kind" CHECK ("history_events"."initiator_kind" IN ('agent','role','human','system')),
	CONSTRAINT "history_events_kind" CHECK ("history_events"."kind" IN ('registry_decision','registry_supersession','regulation_change','audit_event_of_note','task_event_of_note','right_grant','right_revocation','right_suspension','own_initiative','disagreement','human_intervention','model_replacement','significant_error','activity_without_task','role_change','org_structure_change','consequence','correction','erase','selection_rule')),
	CONSTRAINT "history_events_source_type" CHECK ("history_events"."source_type" IN ('registry_records','regulation_versions','audit_log','task_events','right_grants','rights_suspensions')),
	CONSTRAINT "history_events_source_shape" CHECK (("history_events"."kind" IN ('registry_decision','registry_supersession','regulation_change','audit_event_of_note','task_event_of_note','right_grant','right_revocation','right_suspension')) = ("history_events"."source_type" IS NOT NULL) AND ("history_events"."source_type" IS NULL) = ("history_events"."source_id" IS NULL)),
	CONSTRAINT "history_events_source_not_copied" CHECK ("history_events"."source_type" IS NULL OR "history_events"."rationale" IS NULL),
	CONSTRAINT "history_events_own_rationale" CHECK ("history_events"."source_type" IS NOT NULL OR "history_events"."erased_at" IS NOT NULL OR "history_events"."rationale" IS NOT NULL),
	CONSTRAINT "history_events_linked" CHECK ("history_events"."kind" NOT IN ('consequence','correction') OR cardinality("history_events"."related_event_ids") >= 1),
	CONSTRAINT "history_events_tombstone" CHECK ((("history_events"."erased_at" IS NULL) = ("history_events"."erased_by" IS NULL)) AND (("history_events"."erased_at" IS NULL) = ("history_events"."erase_reason" IS NULL)) AND ("history_events"."erase_reason" IS NULL OR "history_events"."erase_reason" IN ('secret','personal_data')) AND ("history_events"."erased_at" IS NULL OR "history_events"."rationale" IS NULL))
);
--> statement-breakpoint
CREATE INDEX "chronicle_entries_cursor" ON "chronicle_entries" USING btree ("commit_xid","seq");--> statement-breakpoint
CREATE INDEX "history_events_cursor" ON "history_events" USING btree ("commit_xid","seq");--> statement-breakpoint
CREATE INDEX "history_events_source" ON "history_events" USING btree ("source_type","source_id");