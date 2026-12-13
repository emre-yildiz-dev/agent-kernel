CREATE TABLE "archive"."precedents" (
	"id" uuid,
	"kind" text NOT NULL,
	"content" jsonb NOT NULL,
	"version_id" uuid NOT NULL,
	"review_id" uuid NOT NULL,
	"merge_id" uuid NOT NULL,
	"archived_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "archived_precedents_pkey" PRIMARY KEY("id")
);
--> statement-breakpoint
CREATE TABLE "auth"."sessions" (
	"id" uuid PRIMARY KEY,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL CONSTRAINT "sessions_token_hash_key" UNIQUE,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth"."users" (
	"id" uuid PRIMARY KEY,
	"name" text NOT NULL,
	"role" text NOT NULL,
	"password_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_role" CHECK ("role" IN ('employee', 'finance', 'operator'))
);
--> statement-breakpoint
CREATE TABLE "memory"."merges" (
	"id" uuid PRIMARY KEY,
	"kind" text NOT NULL,
	"version_id" uuid NOT NULL,
	"review_id" uuid NOT NULL,
	"review_subject" text DEFAULT 'merge' NOT NULL,
	"review_approve" boolean DEFAULT true NOT NULL,
	"committed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "merges_review_subject" CHECK ("review_subject" = 'merge'),
	CONSTRAINT "merges_review_approve" CHECK ("review_approve")
);
--> statement-breakpoint
CREATE TABLE "memory"."precedents" (
	"id" uuid PRIMARY KEY,
	"kind" text NOT NULL,
	"content" jsonb NOT NULL,
	"version_id" uuid NOT NULL,
	"review_id" uuid NOT NULL,
	"review_subject" text NOT NULL,
	"source_id" uuid NOT NULL,
	"review_approve" boolean DEFAULT true NOT NULL,
	"committed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "precedents_review_subject" CHECK ("review_subject" IN ('precedent', 'merge')),
	CONSTRAINT "precedents_review_approve" CHECK ("review_approve")
);
--> statement-breakpoint
CREATE TABLE "memory"."proposals" (
	"id" uuid PRIMARY KEY,
	"kind" text NOT NULL,
	"job_id" uuid NOT NULL,
	"producer" text NOT NULL,
	"content" jsonb NOT NULL,
	"proposed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "proposals_producer_party" CHECK ("producer" ~ '^(run:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$')
);
--> statement-breakpoint
CREATE TABLE "memory"."reviews" (
	"id" uuid PRIMARY KEY,
	"subject" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"producer" text NOT NULL,
	"reviewer" text NOT NULL,
	"approve" boolean NOT NULL,
	"reason" text,
	"reviewed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reviews_approval_key" UNIQUE("id","subject","subject_id","approve"),
	CONSTRAINT "reviews_subject" CHECK ("subject" IN ('precedent', 'merge', 'promotion')),
	CONSTRAINT "reviews_producer_party" CHECK ("producer" ~ '^(user:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|run:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|bootstrap)$'),
	CONSTRAINT "reviews_reviewer_party" CHECK ("reviewer" ~ '^(user:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|rule:[a-z][a-z0-9-]*)$'),
	CONSTRAINT "reviews_reviewer_is_not_producer" CHECK ("reviewer" <> "producer")
);
--> statement-breakpoint
CREATE TABLE "memory"."versions" (
	"id" uuid PRIMARY KEY,
	"number" integer NOT NULL CONSTRAINT "versions_number_key" UNIQUE,
	"working_day" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "versions_number" CHECK ("number" >= 1)
);
--> statement-breakpoint
CREATE TABLE "settings"."bundle_versions" (
	"id" uuid PRIMARY KEY,
	"number" integer NOT NULL CONSTRAINT "bundle_versions_number_key" UNIQUE,
	"memory_version_id" uuid NOT NULL,
	"change_id" uuid NOT NULL,
	"content" jsonb NOT NULL,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bundle_versions_number" CHECK ("number" >= 1)
);
--> statement-breakpoint
CREATE TABLE "settings"."confirmations" (
	"change_id" uuid PRIMARY KEY,
	"proposer" text NOT NULL,
	"confirmer" text NOT NULL,
	"why" text NOT NULL,
	"confirmed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "confirmations_confirmer_party" CHECK ("confirmer" ~ '^(user:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'),
	CONSTRAINT "confirmations_confirmer_is_not_proposer" CHECK ("confirmer" <> "proposer")
);
--> statement-breakpoint
CREATE TABLE "settings"."operator_changes" (
	"id" uuid PRIMARY KEY,
	"setting" text NOT NULL,
	"value" jsonb NOT NULL,
	"proposer" text NOT NULL,
	"why" text NOT NULL,
	"loosens" boolean NOT NULL,
	"working_day" integer NOT NULL,
	"proposed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"applied_at" timestamp with time zone,
	CONSTRAINT "operator_changes_id_proposer" UNIQUE("id","proposer"),
	CONSTRAINT "operator_changes_proposer_party" CHECK ("proposer" ~ '^(user:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|bootstrap)$'),
	CONSTRAINT "operator_changes_why" CHECK ("why" <> '')
);
--> statement-breakpoint
CREATE TABLE "settings"."policy_versions" (
	"id" uuid PRIMARY KEY,
	"content" jsonb NOT NULL,
	"sent_by" text NOT NULL,
	"working_day" integer NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "policy_versions_sent_by_party" CHECK ("sent_by" ~ '^(user:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|bootstrap)$')
);
--> statement-breakpoint
CREATE TABLE "settings"."price_lists" (
	"id" uuid PRIMARY KEY,
	"change_id" uuid NOT NULL,
	"content" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "settings"."promotions" (
	"id" uuid PRIMARY KEY,
	"bundle_version_id" uuid NOT NULL,
	"kinds" text[] NOT NULL,
	"review_id" uuid NOT NULL,
	"review_subject" text DEFAULT 'promotion' NOT NULL,
	"review_approve" boolean DEFAULT true NOT NULL,
	"signed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "promotions_review_subject" CHECK ("review_subject" = 'promotion'),
	CONSTRAINT "promotions_review_approve" CHECK ("review_approve")
);
--> statement-breakpoint
CREATE TABLE "sim"."right_answers" (
	"id" uuid PRIMARY KEY,
	"image_id" text NOT NULL CONSTRAINT "right_answers_image_id_key" UNIQUE,
	"kind" text,
	"answer" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "users_name_lower" ON "auth"."users" (lower("name"));--> statement-breakpoint
CREATE INDEX "precedents_kind_version" ON "memory"."precedents" ("kind","version_id");--> statement-breakpoint
ALTER TABLE "archive"."precedents" ADD CONSTRAINT "archived_precedents_version_fk" FOREIGN KEY ("version_id") REFERENCES "memory"."versions"("id");--> statement-breakpoint
ALTER TABLE "archive"."precedents" ADD CONSTRAINT "archived_precedents_review_fk" FOREIGN KEY ("review_id") REFERENCES "memory"."reviews"("id");--> statement-breakpoint
ALTER TABLE "archive"."precedents" ADD CONSTRAINT "archived_precedents_merge_fk" FOREIGN KEY ("merge_id") REFERENCES "memory"."merges"("id");--> statement-breakpoint
ALTER TABLE "auth"."sessions" ADD CONSTRAINT "sessions_user_fk" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory"."merges" ADD CONSTRAINT "merges_version_fk" FOREIGN KEY ("version_id") REFERENCES "memory"."versions"("id");--> statement-breakpoint
ALTER TABLE "memory"."merges" ADD CONSTRAINT "merges_approving_review_fk" FOREIGN KEY ("review_id","review_subject","id","review_approve") REFERENCES "memory"."reviews"("id","subject","subject_id","approve");--> statement-breakpoint
ALTER TABLE "memory"."precedents" ADD CONSTRAINT "precedents_version_fk" FOREIGN KEY ("version_id") REFERENCES "memory"."versions"("id");--> statement-breakpoint
ALTER TABLE "memory"."precedents" ADD CONSTRAINT "precedents_approving_review_fk" FOREIGN KEY ("review_id","review_subject","source_id","review_approve") REFERENCES "memory"."reviews"("id","subject","subject_id","approve");--> statement-breakpoint
ALTER TABLE "settings"."bundle_versions" ADD CONSTRAINT "bundle_versions_memory_version_fk" FOREIGN KEY ("memory_version_id") REFERENCES "memory"."versions"("id");--> statement-breakpoint
ALTER TABLE "settings"."bundle_versions" ADD CONSTRAINT "bundle_versions_change_fk" FOREIGN KEY ("change_id") REFERENCES "settings"."operator_changes"("id");--> statement-breakpoint
ALTER TABLE "settings"."confirmations" ADD CONSTRAINT "confirmations_change_proposer_fk" FOREIGN KEY ("change_id","proposer") REFERENCES "settings"."operator_changes"("id","proposer");--> statement-breakpoint
ALTER TABLE "settings"."price_lists" ADD CONSTRAINT "price_lists_change_fk" FOREIGN KEY ("change_id") REFERENCES "settings"."operator_changes"("id");--> statement-breakpoint
ALTER TABLE "settings"."promotions" ADD CONSTRAINT "promotions_bundle_version_fk" FOREIGN KEY ("bundle_version_id") REFERENCES "settings"."bundle_versions"("id");--> statement-breakpoint
ALTER TABLE "settings"."promotions" ADD CONSTRAINT "promotions_approving_review_fk" FOREIGN KEY ("review_id","review_subject","id","review_approve") REFERENCES "memory"."reviews"("id","subject","subject_id","approve");