import type postgres from "postgres";
import { onlyIf } from "../ddl";

/**
 * 圖鑑主題對話's tables (tuji@1b8fac93:docs/ATLAS_AI_CONVERSATION_DESIGN.md §9.3).
 *
 * - `topic_chats` — one saved conversation. Its learning direction never
 *   changes; its topic does, and every change bumps `topic_version`, which is
 *   what makes a reply started under the old topic unable to land.
 * - `topic_chat_messages` — what the person reads: AI turns, their answers and
 *   the topic dividers. An answer and the reply to it are written together, so
 *   a failed or stopped reply leaves no orphaned answer behind.
 * - `topic_chat_requests` — one row per generation, keyed by the client's
 *   request id. The status is how the server, not the order responses reach
 *   the phone, decides between "the reply was committed" and "it was stopped,
 *   switched away from, or deleted". At most one chat-changing generation is
 *   pending per conversation.
 *
 * Deleting a chat cascades to both, and deleting the account to the chat.
 */
export const TOPIC_CHAT_TABLES = ["topic_chats", "topic_chat_messages", "topic_chat_requests"] as const;

export const TOPIC_CHAT_DDL = [
  `CREATE TABLE IF NOT EXISTS topic_chats (
    id UUID PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    learning_direction TEXT NOT NULL CHECK (learning_direction IN ('zh-en', 'zh-ja')),
    topic_id TEXT NOT NULL,
    topic_version INT NOT NULL DEFAULT 1 CHECK (topic_version >= 1),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended')),
    created_request_id UUID NOT NULL UNIQUE,
    review JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    ended_at TIMESTAMPTZ
  )`,
  // Reviews from before 回顧 kept sentences and 答法 are cleared; 「整理回顧」 makes them anew, free.
  `UPDATE topic_chats SET review = NULL WHERE review IS NOT NULL AND NOT (review ? 'sentences')`,
  // Points the conversation's replies took, for 目前消耗點數 and the review.
  `ALTER TABLE topic_chats ADD COLUMN IF NOT EXISTS points_spent INT NOT NULL DEFAULT 0`,
  // 走一遍 shares the table: a topic chat (what shipped apps know) or a scene walk.
  `ALTER TABLE topic_chats ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'topic'`,
  onlyIf(`NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'topic_chats'::regclass
      AND conname = 'topic_chats_kind_check'
      AND pg_get_constraintdef(oid) LIKE ALL (ARRAY['%''topic''%', '%''scene''%']))`,
    `ALTER TABLE topic_chats DROP CONSTRAINT IF EXISTS topic_chats_kind_check`,
    `ALTER TABLE topic_chats ADD CONSTRAINT topic_chats_kind_check CHECK (kind IN ('topic', 'scene'))`),
  `ALTER TABLE topic_chats ADD COLUMN IF NOT EXISTS scene_route TEXT`,
  `ALTER TABLE topic_chats ADD COLUMN IF NOT EXISTS scene_revision INT`,
  `ALTER TABLE topic_chats ADD COLUMN IF NOT EXISTS entry TEXT`,
  // One topic chat to continue per learning direction, one walk per scene (its topic_id).
  // The new indexes come first so an older server keeps working during a deploy.
  `CREATE UNIQUE INDEX IF NOT EXISTS topic_chats_one_active_topic_idx
    ON topic_chats(user_id, learning_direction) WHERE status = 'active' AND kind = 'topic'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS topic_chats_one_active_scene_idx
    ON topic_chats(user_id, topic_id) WHERE status = 'active' AND kind = 'scene'`,
  `DROP INDEX IF EXISTS topic_chats_one_active_idx`,
  `CREATE INDEX IF NOT EXISTS topic_chats_user_idx ON topic_chats(user_id, learning_direction, updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS topic_chat_messages (
    id UUID PRIMARY KEY,
    chat_id UUID NOT NULL REFERENCES topic_chats(id) ON DELETE CASCADE,
    seq BIGINT GENERATED ALWAYS AS IDENTITY,
    kind TEXT NOT NULL CHECK (kind IN ('ai', 'user', 'topic')),
    topic_id TEXT NOT NULL,
    topic_version INT NOT NULL,
    request_id UUID NOT NULL,
    body JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (chat_id, request_id, kind)
  )`,
  `CREATE INDEX IF NOT EXISTS topic_chat_messages_chat_idx ON topic_chat_messages(chat_id, seq)`,
  `CREATE TABLE IF NOT EXISTS topic_chat_requests (
    request_id UUID PRIMARY KEY,
    chat_id UUID NOT NULL REFERENCES topic_chats(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('opening', 'reply', 'another', 'simplify', 'express', 'review')),
    status TEXT NOT NULL CHECK (status IN ('pending', 'committed', 'failed', 'stopped', 'stale')),
    topic_version INT NOT NULL,
    anchor_message_id UUID,
    payload JSONB,
    result JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  // The backend's half of "one reply at a time"; the app's disabled button is the other.
  `CREATE UNIQUE INDEX IF NOT EXISTS topic_chat_requests_one_pending_idx
    ON topic_chat_requests(chat_id) WHERE status = 'pending' AND kind IN ('opening', 'reply', 'another', 'simplify')`,
  `CREATE INDEX IF NOT EXISTS topic_chat_requests_chat_idx ON topic_chat_requests(chat_id, created_at)`,
  ...TOPIC_CHAT_TABLES.map(table => `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`),
] as const;

/** Requires auth.users. */
export async function migrateTopicChatSchema(sql: postgres.Sql): Promise<void> {
  await sql.begin(async tx => {
    for (const statement of TOPIC_CHAT_DDL) await tx.unsafe(statement);
  });
}
