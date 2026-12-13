CREATE SCHEMA "archive";
--> statement-breakpoint
CREATE SCHEMA "auth";
--> statement-breakpoint
CREATE SCHEMA "cluster";
--> statement-breakpoint
CREATE SCHEMA "memory";
--> statement-breakpoint
CREATE SCHEMA "projection";
--> statement-breakpoint
CREATE SCHEMA "record";
--> statement-breakpoint
CREATE SCHEMA "settings";
--> statement-breakpoint
CREATE SCHEMA "sim";
--> statement-breakpoint
CREATE TABLE "projection"."energy" (
	"working_day" integer NOT NULL,
	"kind" text,
	"level" text,
	"purpose" text NOT NULL,
	"decisions" integer NOT NULL,
	"calls" integer NOT NULL,
	"cost_micro_usd" bigint NOT NULL,
	CONSTRAINT "energy_dimensions" UNIQUE NULLS NOT DISTINCT("working_day","kind","level","purpose")
);
--> statement-breakpoint
CREATE TABLE "projection"."jobs" (
	"job_id" uuid PRIMARY KEY,
	"submitter_id" uuid NOT NULL,
	"image_id" text NOT NULL,
	"received_day" integer NOT NULL,
	"status" text NOT NULL,
	"kind" text,
	"level" text,
	"decision" text,
	"decided_day" integer,
	"last_position" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projection"."judged_pool" (
	"job_id" uuid PRIMARY KEY,
	"kind" text NOT NULL,
	"verdict" text NOT NULL,
	"outcome" text NOT NULL,
	"judged_day" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projection"."ladder" (
	"kind" text PRIMARY KEY,
	"earned" boolean DEFAULT false NOT NULL,
	"changed_day" integer,
	"last_position" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projection"."queue" (
	"working_day" integer,
	"job_id" uuid,
	"position" integer NOT NULL,
	"stratum" text NOT NULL,
	CONSTRAINT "queue_pkey" PRIMARY KEY("working_day","job_id"),
	CONSTRAINT "queue_working_day_position" UNIQUE("working_day","position")
);
--> statement-breakpoint
CREATE TABLE "record"."events" (
	"id" uuid PRIMARY KEY,
	"position" bigint GENERATED ALWAYS AS IDENTITY (sequence name "record"."events_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"type" text NOT NULL,
	"job_id" uuid,
	"execution_id" text,
	"step_name" text,
	"call_id" uuid,
	"working_day" integer NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	"payload" jsonb NOT NULL,
	CONSTRAINT "events_execution_step_pair" CHECK (("execution_id" IS NULL) = ("step_name" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "record"."images" (
	"id" text PRIMARY KEY,
	"media_type" text NOT NULL,
	"bytes" bytea NOT NULL,
	"stored_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "images_id_is_sha256" CHECK ("id" = encode(sha256("bytes"), 'hex')),
	CONSTRAINT "images_media_type" CHECK ("media_type" IN ('image/jpeg', 'image/png', 'image/webp'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "events_logical_key" ON "record"."events" ("execution_id","step_name","type") WHERE "execution_id" IS NOT NULL AND "call_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "events_call" ON "record"."events" ("call_id","type") WHERE "call_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "events_job_position" ON "record"."events" ("job_id","position");