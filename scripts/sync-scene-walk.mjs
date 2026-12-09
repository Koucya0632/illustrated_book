// Copies the released scenes from the iOS repo's scene JSON into the server's copy.
// Usage: node scripts/sync-scene-walk.mjs <scenesDir>
// The scenes dir comes from tuji-ios origin/main; "source" records that commit.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scenesDir = process.argv[2];
if (!scenesDir) {
  console.error("usage: node scripts/sync-scene-walk.mjs <scenesDir>");
  process.exit(1);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const iosRepo = process.env.TUJI_IOS_REPO ?? resolve(root, "../tuji-ios");
const source = execFileSync("git", ["-C", iosRepo, "rev-parse", "--short", "origin/main"], {
  encoding: "utf8",
}).trim();

const readJson = (file) => JSON.parse(readFileSync(join(scenesDir, file), "utf8"));

function text(value) {
  const out = { "zh-Hant": value["zh-Hant"], "zh-Hans": value["zh-Hans"] };
  if (value.en) out.en = value.en;
  return out;
}

function mapScene(raw) {
  const steps = raw.stage?.steps ?? {};
  const questions = raw.questions.map((q) => ({
    id: q.id,
    kind: q.kind,
    goal: text(q.goal),
    lines: q.phrasings
      .filter((p) => p.text != null)
      .map((p) => ({ speaker: p.speaker, text: p.text })),
    replies: (steps[q.id]?.replies ?? []).map((r) => ({
      text: r.text,
      meaning: text(r.meaning),
      fits: r.fits,
    })),
  }));
  const routes = raw.stage?.routes?.length
    ? raw.stage.routes.map((r) => ({
        id: r.id,
        title: text(r.title),
        intent: text(r.intent),
        questions: r.questions,
      }))
    : [
        {
          id: "all",
          title: text(raw.title),
          intent: text(raw.summary),
          questions: raw.questions.map((q) => q.id),
        },
      ];
  return {
    id: raw.id,
    revision: raw.revision,
    access: raw.access,
    title: text(raw.title),
    routes,
    questions,
  };
}

const { released } = readJson("index.json");
const scenes = released.map((id) => mapScene(readJson(`${id}.json`)));
const outFile = join(root, "data/scene-walk/scenes.json");
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, `${JSON.stringify({ source, scenes })}\n`);
console.log(`wrote ${scenes.length} scenes from ${source}`);
