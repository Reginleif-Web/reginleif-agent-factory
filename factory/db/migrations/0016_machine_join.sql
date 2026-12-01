ALTER TABLE "workers" ADD COLUMN "certificate_id" text;--> statement-breakpoint
ALTER TABLE "workers" ADD COLUMN "join_code_hash" text;--> statement-breakpoint
ALTER TABLE "workers" ADD COLUMN "join_code_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workers" ADD COLUMN "join_code_used_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workers" ADD COLUMN "join_created_by" uuid;--> statement-breakpoint
ALTER TABLE "workers" ADD CONSTRAINT "workers_join_created_by_owners_id_fk" FOREIGN KEY ("join_created_by") REFERENCES "public"."owners"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workers" ADD CONSTRAINT "workers_certificate_id_unique" UNIQUE("certificate_id");--> statement-breakpoint
ALTER TABLE "workers" ADD CONSTRAINT "workers_join_code_hash_unique" UNIQUE("join_code_hash");