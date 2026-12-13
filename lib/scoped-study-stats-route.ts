import type { Sql, TransactionSql } from "postgres";
import { explicitAtlasNoStoreJson, parseExplicitAtlasScope } from "./explicit-atlas-scope";
import { readScopedQueueReleaseInTransaction } from "./scoped-queue-release";
import { studyDeckFor } from "./settings";
import { readScopedStudyBaseline, scopedStudyEntries } from "./scoped-study-baseline";
import { readTimezone } from "./timezone";

export function createScopedStudyStatsRoute(deps: {
  enabled: () => boolean;
  sql: () => Sql | null;
  authenticatedSession: (req: Request) => Promise<{subject: string; sessionId: string} | null>;
  sessionActive: (tx: TransactionSql, subject: string, sessionId: string) => Promise<boolean>;
}) {
  return async function scopedStudyStats(req: Request): Promise<Response | undefined> {
    const parsed = parseExplicitAtlasScope(req);
    if (parsed.kind === "legacy") return;
    if (parsed.kind === "invalid") return explicitAtlasNoStoreJson({error:"invalid regional request"},400);
    const params = new URL(req.url).searchParams;
    const categories = [...new Set((params.get("category") ?? "").split(",").map(category => category.trim()).filter(category => category && category !== "all"))];
    const supported = new Set(["regionalProjection","destination","learning","lang","category"]);
    if ([...params.keys()].some(key => !supported.has(key)) || params.getAll("category").length > 1 ||
        categories.length > 100 || categories.some(category => !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(category) || category === "custom" || category === "community")) {
      return explicitAtlasNoStoreJson({error:"unsupported regional request"},400);
    }
    try {
      const sql = deps.sql();
      if (!deps.enabled() || !sql || req.signal.aborted) throw Error("scope unavailable");
      const session = await deps.authenticatedSession(req);
      if (!session) return explicitAtlasNoStoreJson({error:"unauthorized"},401);
      const {subject,sessionId} = session;
      const tz = readTimezone(req);
      const period = await sql.begin(async tx => {
        await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
        if (!await deps.sessionActive(tx,subject,sessionId)) throw Error("session unavailable");
        const [selection] = await tx`SELECT revision::text AS revision FROM user_atlas_scope_settings
          WHERE user_id=${subject}::uuid AND destination=${parsed.destination} AND learning_direction=${parsed.learning}`;
        if (!selection) throw Error("scope unavailable");
        const scope = {destination:parsed.destination,learning:parsed.learning,ui:parsed.lang ?? "zh-Hant",revision:selection.revision as string};
        const release = await readScopedQueueReleaseInTransaction(tx,subject,scope);
        const entries = scopedStudyEntries(release,await readScopedStudyBaseline(tx,scope,release));
        const selected = new Set(categories);
        const selectedEntries = entries.filter(entry => !selected.size || selected.has(entry.category));
        const visible = selectedEntries.map(entry => entry.wordId);
        const mainline = selectedEntries.filter(entry => entry.mainline).map(entry => entry.wordId);
        const review = entries.map(entry => entry.wordId);
        const deck = studyDeckFor(scope.learning);
        const rows = await tx<{status:string|null;seen:number;due:number;fresh:number;today:number}[]>`
          SELECT uc.status,
            count(*) FILTER (WHERE c.word_id=ANY(${visible}::text[]) AND uc.card_id IS NOT NULL)::int AS seen,
            count(*) FILTER (WHERE uc.next_review_at<=now())::int AS due,
            count(*) FILTER (WHERE c.word_id=ANY(${mainline}::text[]) AND uc.card_id IS NULL)::int AS fresh,
            count(*) FILTER (WHERE c.word_id=ANY(${visible}::text[]) AND
              (uc.created_at AT TIME ZONE ${tz})::date=(now() AT TIME ZONE ${tz})::date)::int AS today
          FROM cards c JOIN words w ON w.id=c.word_id AND w.status='published' AND w.deleted_at IS NULL
          LEFT JOIN user_cards uc ON uc.user_id=${subject}::uuid AND uc.card_id=c.id
          WHERE c.deck_key=${deck} AND c.word_id=ANY(${review}::text[])
          GROUP BY uc.status`;
        const stats = {total:0,seen:0,due:0,new:0,todayNew:0,byStatus:[] as {status:string;c:number}[]};
        for (const row of rows) {
          stats.seen += row.seen;
          stats.due += row.due;
          stats.new += row.fresh;
          stats.todayNew += row.today;
          if (row.status && row.seen) stats.byStatus.push({status:row.status,c:row.seen});
        }
        stats.total = stats.seen + stats.new;
        return {stats,scopeRevision:scope.revision};
      });
      if (req.signal.aborted) throw Error("request aborted");
      return explicitAtlasNoStoreJson(period);
    } catch {
      return explicitAtlasNoStoreJson({error:"regional projection unavailable"},503);
    }
  };
}
