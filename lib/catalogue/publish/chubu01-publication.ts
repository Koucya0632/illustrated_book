import fs from "node:fs";
import path from "node:path";
import { CHUBU01, chubu01AudioPath, chubu01ImagePath } from "../../storage/chubu01-media";
import { CHUBU01_HELD_WORD_IDS } from "../release-hold";
import { CHUBU01_PUBLISHER_SOURCES, digest, sha256, type PublishPlan } from "./plan";

export const CHUBU01_PUBLICATION = "chubu01-preserve-categories-publication";
export const CHUBU01_JOURNAL = "output/chubu01-publication";
const APPROVAL = "data/travel-chubu-01-publication-approval.json";

export function isChubu01Publication(plan: PublishPlan): boolean {
  return plan.kind === CHUBU01_PUBLICATION && plan.series === CHUBU01;
}

export function chubu01DatabaseUrl(env: NodeJS.ProcessEnv): string {
  const explicit = env.DATABASE_URL_UNPOOLED?.trim();
  if (explicit) return explicit;
  if (!env.DATABASE_URL?.trim()) throw new Error("Chubu 01 requires the catalogue database URL");
  const url = new URL(env.DATABASE_URL.trim());
  // The same Supavisor endpoint, database and credentials support session
  // mode on 5432. A transaction pooler cannot hold our session lock.
  if (url.hostname.endsWith(".pooler.supabase.com") && url.port === "6543") {
    url.port = "5432";
    return url.toString();
  }
  throw new Error("Chubu 01 requires a direct or Supavisor session-mode database URL");
}

export function readWorkspaceFile(root: string, file: string): Buffer {
  if (typeof file !== "string" || path.isAbsolute(file)) throw new Error("Chubu 01 input must be workspace-relative");
  const realRoot = fs.realpathSync(root);
  const full = fs.realpathSync(path.resolve(realRoot, file));
  if (!full.startsWith(`${realRoot}${path.sep}`)) throw new Error(`Chubu 01 input escapes the workspace: ${file}`);
  return fs.readFileSync(full);
}

export function loadChubu01Publication(planFile: string, root: string, codeRoot: string) {
  const bytes = fs.readFileSync(planFile);
  const plan: PublishPlan = JSON.parse(bytes.toString("utf8"));
  if (!isChubu01Publication(plan) || plan.release !== CHUBU01 || plan.productionWriteAllowed !== false ||
      plan.publishable !== true || plan.category !== undefined) {
    throw new Error("publisher hard hold: Chubu 01 requires its approved independent publication plan");
  }
  const { planDigest, ...content } = plan;
  const approvalPath = path.join(codeRoot, APPROVAL);
  if (!fs.existsSync(approvalPath)) throw new Error("publisher hard hold: no Chubu 01 approval in the release checkout");
  const { approvedPlanDigest } = JSON.parse(fs.readFileSync(approvalPath, "utf8"));
  if (planDigest !== approvedPlanDigest || planDigest !== digest(content)) {
    throw new Error("publisher hard hold: Chubu 01 plan differs from its approved digest");
  }
  for (const file of CHUBU01_PUBLISHER_SOURCES) {
    if (sha256(fs.readFileSync(path.join(codeRoot, file))) !== plan.publisherSources[file]) {
      throw new Error(`Chubu 01 publisher source differs from the approved code: ${file}`);
    }
  }
  for (const { file, sha256: expected } of plan.sourcePins) {
    if (sha256(readWorkspaceFile(root, file)) !== expected) throw new Error(`Chubu 01 source changed: ${file}`);
  }
  const ids = new Set<string>();
  const categories = new Set<string>(plan.categoryBefore.categories.map(({ id }: { id: string }) => id));
  const primaryCategories = new Set<string>();
  const verifyArtifact = (object: { bucket: string; storagePath: string; localFile: string; bytes: number;
    contentSha256: string; mimeType: string }, bucket: string, key: string, mime: string) => {
    const local = readWorkspaceFile(root, object.localFile);
    if (object.bucket !== bucket || object.storagePath !== key || object.mimeType !== mime ||
        !local.length || local.length !== object.bytes || sha256(local) !== object.contentSha256) {
      throw new Error(`Chubu 01 media identity differs from the approved artifact: ${key}`);
    }
  };
  for (const { word, image, imageRightsReleaseDecision, headwordAudio, examples } of plan.entries) {
    if (!CHUBU01_HELD_WORD_IDS.has(word.id) || ids.has(word.id) || !categories.has(word.category) ||
        !word.pronunciation?.trim() || imageRightsReleaseDecision !== "user-approved" ||
        headwordAudio.length !== 1 || examples.length !== 2) throw new Error(`invalid Chubu 01 entry: ${word.id}`);
    ids.add(word.id);
    primaryCategories.add(word.category);
    verifyArtifact(image, "word-images", chubu01ImagePath("word", word.id, image.contentSha256), "image/webp");
    const verifyClip = (clip: (typeof headwordAudio)[number], key: string, text: string) => {
      if (clip.locale !== "ja-JP" || clip.sourceText !== text || clip.sourceDigest !== sha256(`ja-JP\0${text}`)) {
        throw new Error(`Chubu 01 recording metadata differs: ${key}`);
      }
      verifyArtifact(clip, "word-audio", key, "audio/mpeg");
    };
    const headword = headwordAudio[0];
    verifyClip(headword, chubu01AudioPath("headword", word.id, "ja-JP", headword.contentSha256), word.ja);
    for (const [index, example] of examples.entries()) {
      if (example.ownerKey !== `${word.id}:${index}` || example.sortOrder !== index || example.audio.length !== 1) {
        throw new Error(`invalid Chubu 01 example binding: ${word.id}:${index}`);
      }
      const clip = example.audio[0];
      verifyClip(clip, chubu01AudioPath("example", "{exampleId}", "ja-JP", clip.contentSha256), example.ja);
    }
  }
  if (ids.size !== CHUBU01_HELD_WORD_IDS.size || primaryCategories.size !== categories.size ||
      plan.categoryBefore.categories.length !== categories.size || plan.summary.words !== ids.size ||
      plan.summary.examples !== ids.size * 2 || plan.summary.storageObjects !== ids.size * 4 ||
      plan.summary.categoryImages !== 0) throw new Error("Chubu 01 publication coverage differs");
  return { plan, planSha256: sha256(bytes), journalDirectory: path.join(root, CHUBU01_JOURNAL) };
}
