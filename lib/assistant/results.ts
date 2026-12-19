import type postgres from "postgres";
import type { CreditAccount } from "../credits/wallet";
import type { AssistantUsageRecord } from "./usage";

/** As in the usage log: a step that names no feature is 問 AI. */
type Feature = AssistantUsageRecord["feature"];

/** A result that was charged: what the person was sent and what it cost. */
export interface KeptResult {
  body: Record<string, unknown>;
  charged: number;
}

export interface AssistantResults {
  find: (account: CreditAccount, feature: Feature, requestId: string) => Promise<KeptResult | null>;
  /** Keeps the first result under an id; a later one under the same id is dropped. */
  save: (account: CreditAccount, feature: Feature, requestId: string, result: KeptResult) => Promise<void>;
}

/** The `assistant_results` table (lib/assistant/schema.ts). */
export function createAssistantResults(sql: postgres.Sql | postgres.TransactionSql, clock: () => Date = () => new Date()): AssistantResults {
  return {
    async find(account, feature, requestId) {
      const [row] = await sql`SELECT body, points_charged FROM assistant_results
        WHERE user_id = ${account.userId} AND environment = ${account.environment}
          AND feature = ${feature ?? "ask"} AND request_id = ${requestId}`;
      return row ? { body: row.body as Record<string, unknown>, charged: Number(row.points_charged) } : null;
    },
    async save(account, feature, requestId, result) {
      await sql`INSERT INTO assistant_results
        (user_id, environment, feature, request_id, body, points_charged, created_at)
        VALUES (${account.userId}, ${account.environment}, ${feature ?? "ask"}, ${requestId},
          ${sql.json(result.body as postgres.JSONValue)}, ${result.charged}, ${clock()})
        ON CONFLICT (user_id, environment, feature, request_id) DO NOTHING`;
    },
  };
}
