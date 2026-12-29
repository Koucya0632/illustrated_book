// Guarded, reversible catalogue correction. Default mode is read-only.
import fs from "node:fs";
import postgres from "postgres";
import { dbSsl } from "../lib/db-ssl.ts";

const names = {
  "paraglider": ["利用傘翼在空中滑翔的裝備。", "滑翔傘"],
  "sandboard": ["用來在沙坡上滑行的板。", "滑沙板"],
  "fishing-boat": ["用於捕魚的船。", "漁船"],
  "glass-bottom-boat": ["船底有透明玻璃，可從船上觀察水中景物的船。", "玻璃船"],
  "steam-locomotive": ["以蒸汽機推動的鐵路機車。", "蒸汽機關車"],
  "ferry-terminal": ["旅客搭乘渡輪的碼頭設施。", "渡輪碼頭"],
};
const station = ["ticket-machine", "ticket-gate", "platform-screen-door", "train-strap", "bus-stop-button"];
const outdoor = ["paraglider", "sandboard", "roller-skates", "skateboard", "bicycle-helmet"];
const ids = [...new Set([...Object.keys(names), ...station, ...outdoor])];
const apply = process.argv.includes("--apply");
if (!process.env.DATABASE_URL) throw Error("DATABASE_URL missing");
const sql = postgres(process.env.DATABASE_URL, { ssl: dbSsl(process.env.DATABASE_URL), prepare: false, max: 1 });
try {
  const result = await sql.begin(async tx => {
    if (!apply) await tx`SET TRANSACTION READ ONLY`;
    const words = await tx`SELECT id, category, status, deleted_at FROM words WHERE id=ANY(${ids}) ORDER BY id`;
    const definitions = await tx`SELECT id,word_id,language,definition,sort_order FROM word_definitions WHERE word_id=ANY(${Object.keys(names)}) AND language='zh' ORDER BY word_id,sort_order,id`;
    const categories = await tx`SELECT id FROM categories WHERE id=ANY(${["station-commuting", "outdoor-activities"]})`;
    if (words.length !== ids.length || words.some(w => w.status !== "published" || w.deleted_at || w.category !== "transportation") || categories.length !== 2) throw Error("Word or category precondition failed");
    for (const [id, [old]] of Object.entries(names)) {
      const rows = definitions.filter(d => d.word_id === id);
      if (rows.length !== 1 || rows[0].sort_order !== 0 || rows[0].definition !== old) throw Error(`Definition precondition failed: ${id}`);
    }
    const plan = { words, definitions, categories, names, moves: { "station-commuting": station, "outdoor-activities": outdoor } };
    if (!apply) return { mode: "read-only", plan };
    fs.mkdirSync("output/transportation-correction", { recursive: true });
    fs.writeFileSync("output/transportation-correction/before.json", JSON.stringify(plan, null, 2), { flag: "wx" });
    for (const [id, [old, value]] of Object.entries(names)) {
      const rows = await tx`UPDATE word_definitions SET definition=${value} WHERE word_id=${id} AND language='zh' AND sort_order=0 AND definition=${old} RETURNING id`;
      if (rows.length !== 1) throw Error(`Definition update failed: ${id}`);
    }
    for (const [category, moving] of Object.entries(plan.moves)) {
      const rows = await tx`UPDATE words SET category=${category} WHERE id=ANY(${moving}) AND category='transportation' AND status='published' AND deleted_at IS NULL RETURNING id`;
      if (rows.length !== moving.length) throw Error(`Category update failed: ${category}`);
    }
    return { mode: "applied", names: Object.keys(names).length, moved: station.length + outdoor.length };
  });
  console.log(JSON.stringify(result, null, 2));
} finally { await sql.end(); }
