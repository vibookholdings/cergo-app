CREATE TYPE "public"."conversation_mode" AS ENUM('bot', 'human');--> statement-breakpoint
CREATE TYPE "public"."conversation_status" AS ENUM('open', 'closed');--> statement-breakpoint
CREATE TYPE "public"."message_author" AS ENUM('guest', 'agent', 'staff', 'hotel_app', 'system');--> statement-breakpoint
CREATE TYPE "public"."message_direction" AS ENUM('in', 'out');--> statement-breakpoint
CREATE TYPE "public"."message_status" AS ENUM('received', 'queued', 'sent', 'delivered', 'read', 'failed');--> statement-breakpoint
CREATE TYPE "public"."wa_account_status" AS ENUM('connected', 'disconnected', 'error');--> statement-breakpoint
CREATE TABLE "conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"hotel_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"channel" text DEFAULT 'whatsapp' NOT NULL,
	"status" "conversation_status" DEFAULT 'open' NOT NULL,
	"mode" "conversation_mode" DEFAULT 'bot' NOT NULL,
	"bot_paused_until" timestamp with time zone,
	"assigned_to" uuid,
	"last_message_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_inbound_at" timestamp with time zone,
	"last_preview" text,
	"unread" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"hotel_id" uuid NOT NULL,
	"direction" "message_direction" NOT NULL,
	"author" "message_author" NOT NULL,
	"author_user_id" uuid,
	"external_id" text,
	"type" text DEFAULT 'text' NOT NULL,
	"text" text,
	"media" jsonb,
	"status" "message_status" NOT NULL,
	"error" text,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "whatsapp_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"hotel_id" uuid NOT NULL,
	"waba_id" text NOT NULL,
	"phone_number_id" text NOT NULL,
	"display_phone" text NOT NULL,
	"verified_name" text,
	"coexistence" boolean DEFAULT true NOT NULL,
	"access_token_enc" text NOT NULL,
	"status" "wa_account_status" DEFAULT 'connected' NOT NULL,
	"last_error" text,
	"connected_by" uuid,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_hotel_id_organizations_id_fk" FOREIGN KEY ("hotel_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_contact_id_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."contacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_assigned_to_users_id_fk" FOREIGN KEY ("assigned_to") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_hotel_id_organizations_id_fk" FOREIGN KEY ("hotel_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_author_user_id_users_id_fk" FOREIGN KEY ("author_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_accounts" ADD CONSTRAINT "whatsapp_accounts_hotel_id_organizations_id_fk" FOREIGN KEY ("hotel_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_accounts" ADD CONSTRAINT "whatsapp_accounts_connected_by_users_id_fk" FOREIGN KEY ("connected_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_contact_channel_key" ON "conversations" USING btree ("hotel_id","contact_id","channel");--> statement-breakpoint
CREATE INDEX "conversations_hotel_last_idx" ON "conversations" USING btree ("hotel_id","last_message_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "messages_external_key" ON "messages" USING btree ("external_id");--> statement-breakpoint
CREATE INDEX "messages_conversation_idx" ON "messages" USING btree ("conversation_id","sent_at");--> statement-breakpoint
CREATE INDEX "messages_text_search_idx" ON "messages" USING gin (to_tsvector('simple', coalesce("text", '')));--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_accounts_hotel_key" ON "whatsapp_accounts" USING btree ("hotel_id");--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_accounts_phone_key" ON "whatsapp_accounts" USING btree ("phone_number_id");--> statement-breakpoint
-- RLS (regla de 0001_rls.sql). El token del hotel queda cifrado, pero igual el rol de la app no
-- lo puede leer: solo el worker, con el usuario dueño, lo usa para hablar con Meta.
GRANT SELECT (id, hotel_id, waba_id, phone_number_id, display_phone, verified_name, coexistence, status, last_error, connected_by, connected_at, created_at, updated_at) ON whatsapp_accounts TO cergo_app;
--> statement-breakpoint
GRANT INSERT, UPDATE ON whatsapp_accounts TO cergo_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON conversations, messages TO cergo_app;
--> statement-breakpoint
ALTER TABLE whatsapp_accounts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON whatsapp_accounts TO cergo_app
  USING (hotel_id = app_hotel_id()) WITH CHECK (hotel_id = app_hotel_id());
--> statement-breakpoint
ALTER TABLE conversations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON conversations TO cergo_app
  USING (hotel_id = app_hotel_id()) WITH CHECK (hotel_id = app_hotel_id());
--> statement-breakpoint
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON messages TO cergo_app
  USING (hotel_id = app_hotel_id()) WITH CHECK (hotel_id = app_hotel_id());
