// Default: read-only preflight. --apply is a separately authorized live write.
import fs from "node:fs";
import postgres from "postgres";
import { dbSsl } from "../lib/db-ssl.ts";

const input = "data/atlas-name-corrections/2026-12.json";
const entries = JSON.parse(fs.readFileSync(input, "utf8"));
const ids = entries.map(e => e.id);
if (new Set(ids).size !== ids.length || entries.some(e => !e.name?.trim() || /[。！？；]/.test(e.name))) throw Error("Invalid name list");
if (!process.env.DATABASE_URL) throw Error("DATABASE_URL missing");
const apply = process.argv.includes("--apply");
const resume = process.argv.includes("--resume");
const sql = postgres(process.env.DATABASE_URL, { ssl: dbSsl(process.env.DATABASE_URL), prepare: false, max: 1 });
try {
  const output = await sql.begin(async tx => {
    if (!apply) await tx`SET TRANSACTION READ ONLY`;
    const rows = await tx`SELECT w.id,w.category,w.status,w.deleted_at,w.chinese_definition,
      d.id AS definition_id,d.definition,t.term AS ja
      FROM words w JOIN word_definitions d ON d.word_id=w.id AND d.language='zh' AND d.sort_order=0
      JOIN word_terms t ON t.word_id=w.id AND t.language='ja'
      WHERE w.id=ANY(${ids}) ORDER BY w.id`;
    if (rows.length !== entries.length || new Set(rows.map(r=>r.id)).size !== entries.length) throw Error("Incomplete or duplicate source rows");
    for (const entry of entries) {
      const row = rows.find(r=>r.id===entry.id);
      if (!row || row.status !== "published" || row.deleted_at !== null || row.category !== entry.category || row.ja !== entry.ja || (row.definition !== entry.before && !(resume && row.definition === entry.name)) || row.chinese_definition !== entry.before) throw Error(`Source changed: ${entry.id}`);
    }
    const pending = entries.filter(entry => rows.find(r => r.id === entry.id)?.definition === entry.before);
    if (!apply) return { mode: "read-only", verified: rows.length, pending: pending.length };
    fs.mkdirSync("output/atlas-name-review", { recursive: true });
    fs.writeFileSync(`output/atlas-name-review/${resume ? "resume-before" : "apply-before"}.json`, JSON.stringify({ rows, entries }, null, 2), { flag: "wx" });
    for (const entry of pending) {
      const changed = await tx`UPDATE word_definitions SET definition=${entry.name}
        WHERE word_id=${entry.id} AND language='zh' AND sort_order=0 AND definition=${entry.before} RETURNING id`;
      if (changed.length !== 1) throw Error(`Update refused: ${entry.id}`);
    }
    return { mode: "applied", updated: pending.length };
  });
  console.log(JSON.stringify(output));
} finally { await sql.end(); }
