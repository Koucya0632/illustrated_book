import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { isJapanTravelRelease, newJapanTravelWordIds, previouslyPublishedJapanWordIds, type JapanTravelRelease } from "../japan-releases";
import { japanReleaseMediaPath } from "../../storage/japan-release-media";
import { publicObjectUrl } from "../../storage/public-objects";
import { readWorkspaceFile } from "./chubu01-publication";
import { projectSpans, projectWord, type ExampleSource, type ReviewWord } from "./chubu01-plan";
import { digest, PUBLISHER_SOURCES, sha256, type PublishPlan } from "./plan";

const KIND = "japan-travel-publication-v1";
export const JAPAN_PUBLICATION_SOURCES = [
  ...PUBLISHER_SOURCES,
  "data/japan-travel-release-ids.json", "lib/catalogue/japan-releases.ts",
  "lib/catalogue/publish/chubu01-plan.ts", "lib/catalogue/publish/chubu01-publication.ts",
  "lib/catalogue/publish/japan-publication.ts", "lib/storage/japan-release-media.ts",
  "scripts/prepare-japan-release.ts",
] as const;

type Pin = { file: string; sha256: string };
type Image = Pin & { width: number; height: number; license: string; credit: string | null; rights: "approved" };
type Audio = Pin & { sourceText: string; voice: string | null; model: string | null; listening: "pass" };
type SourceExample = ExampleSource & { audio: Audio };
type NewTopic = {
  id: "outdoor-activities";
  name: string; nameZh: string; nameJa: string; emoji: string; color: string;
  description: string; descriptionEn: string; descriptionJa: string;
  image: Image;
};
type FinalizedRelease = {
  release: JapanTravelRelease;
  evidence: Pin[];
  entries: { word: ReviewWord; image: Image; audio: Audio; examples: SourceExample[] }[];
  outdoorActivities?: NewTopic;
};
type CategoryRow = { id: string };
type TranslationRow = { category_id: string; language: string };
export type JapanCategorySnapshot = { categories: CategoryRow[]; translations: TranslationRow[] };
export type JapanPublishedDependency = { id: string; word: string; category: string; image_url: string; ja: string };

export function isJapanPublication(plan: PublishPlan): boolean {
  return plan?.kind === KIND && isJapanTravelRelease(plan.release) && plan.series === plan.release;
}

function readFinalizedRelease(codeRoot: string, release: JapanTravelRelease) {
  const file = `data/japan-travel-releases/${release}.json`;
  const source = path.join(codeRoot, file);
  if (!fs.existsSync(source)) throw new Error(`${release}: finalized content is needed at ${file}`);
  const bytes = readWorkspaceFile(codeRoot, file);
  const input = JSON.parse(bytes.toString("utf8")) as FinalizedRelease;
  const expected = [...newJapanTravelWordIds(release)].sort();
  if (input.release !== release || !Array.isArray(input.entries) ||
      digest(input.entries.map(({ word }) => word.id).sort()) !== digest(expected) ||
      !Array.isArray(input.evidence) || !input.evidence.length ||
      new Set(input.evidence.map(({ file }) => file)).size !== input.evidence.length) {
    throw new Error(`${release}: finalized release does not match the registered word IDs or review evidence`);
  }
  return { input, source: { file, sha256: sha256(bytes) } };
}

export function japanPublicationCategories(codeRoot: string, release: JapanTravelRelease) {
  return [...new Set(readFinalizedRelease(codeRoot, release).input.entries.map(({ word }) => word.category))].sort();
}

function pinnedBytes(root: string, { file, sha256: expected }: Pin) {
  const bytes = readWorkspaceFile(root, file);
  if (!bytes.length || sha256(bytes) !== expected) throw new Error(`reviewed source changed: ${file}`);
  return bytes;
}

function imageArtifact(root: string, release: JapanTravelRelease, image: Image, kind: "word" | "category", id: string) {
  const bytes = pinnedBytes(root, image);
  if (image.rights !== "approved" || !image.license?.trim() ||
      !Number.isSafeInteger(image.width) || image.width < 1 ||
      !Number.isSafeInteger(image.height) || image.height < 1 ||
      (image.credit !== null && typeof image.credit !== "string")) throw new Error(`invalid image review: ${id}`);
  const storagePath = japanReleaseMediaPath(release, kind, id, image.sha256);
  return {
    bucket: "word-images" as const, storagePath, url: publicObjectUrl("word-images", storagePath),
    localFile: image.file, sourceFile: image.file, bytes: bytes.length, contentSha256: image.sha256,
    mimeType: "image/webp", width: image.width, height: image.height, license: image.license, credit: image.credit,
  };
}

function audioArtifact(root: string, release: JapanTravelRelease, audio: Audio, text: string, owner: string, kind: "headword" | "example") {
  const bytes = pinnedBytes(root, audio);
  // Historical clips may have no surviving provenance for these fields.
  // Require explicit null for unknown values; omitted, blank or malformed
  // values are not accepted as review evidence.
  const knownOrUnknown = (value: unknown) => value === null || (typeof value === "string" && value.trim().length > 0);
  if (audio.listening !== "pass" || audio.sourceText !== text || !text.trim() ||
      !knownOrUnknown(audio.voice) || !knownOrUnknown(audio.model)) {
    throw new Error(`Japanese listening review does not match ${owner}`);
  }
  return {
    bucket: "word-audio" as const, localFile: audio.file, bytes: bytes.length, contentSha256: audio.sha256,
    storagePath: japanReleaseMediaPath(release, kind, kind === "example" ? "{exampleId}" : owner, audio.sha256),
    mimeType: "audio/mpeg", locale: "ja-JP", voice: audio.voice, model: audio.model, sourceText: text,
    sourceDigest: sha256(`ja-JP\0${text}`),
  };
}

function namespacePlan(
  codeRoot: string, root: string, release: JapanTravelRelease, categoryBefore: JapanCategorySnapshot,
  hostFingerprint: string, storageFingerprint: string, reused: JapanPublishedDependency[],
) {
  const { input, source } = readFinalizedRelease(codeRoot, release);
  if (digest(reused.map(({ id }) => id).sort()) !== digest([...previouslyPublishedJapanWordIds(release)].sort())) {
    throw new Error(`${release}: already-published dependency snapshot is incomplete`);
  }
  for (const pin of input.evidence) pinnedBytes(root, pin);
  const primary = new Set(input.entries.map(({ word }) => word.category));
  const preserved = new Set(categoryBefore.categories.map(({ id }) => id));
  const missing = [...primary].filter(id => !preserved.has(id));
  if (preserved.size !== categoryBefore.categories.length || [...preserved].some(id => !primary.has(id)) ||
      categoryBefore.translations.some(({ category_id }) => !preserved.has(category_id)) ||
      new Set(categoryBefore.translations.map(({ category_id, language }) => `${category_id}:${language}`)).size !== categoryBefore.translations.length) {
    throw new Error(`${release}: category snapshot differs from the reviewed primary categories`);
  }

  let category;
  if (missing.length) {
    const topic = input.outdoorActivities;
    if (missing.length !== 1 || missing[0] !== "outdoor-activities" || topic?.id !== "outdoor-activities") {
      throw new Error(`${release}: missing existing categories: ${missing.join(", ")}. For the first Outdoor Activities release, include its reviewed category and cover.`);
    }
    const { id, name, nameZh, nameJa, emoji, color, description, descriptionEn, descriptionJa } = topic;
    if ([name, nameZh, nameJa, emoji, color, description, descriptionEn, descriptionJa].some(value => !value?.trim())) {
      throw new Error("Outdoor Activities requires trilingual category copy");
    }
    const image = imageArtifact(root, release, topic.image, "category", id);
    category = { id, name, nameZh, nameJa, emoji, color, description, descriptionEn, descriptionJa, image, imageUrl: image.url };
  }
  const english = new Set<string>();
  const japanese = new Set<string>();
  const entries = input.entries.map(({ word, image, audio, examples }) => {
    if (examples.length !== 2 ||
        [word.en, word.zh, word.ja, word.reading, word.enDefinition, word.jaDefinition, word.zhExplanation,
          word.partOfSpeech, word.cefrLevel].some(text => !text?.trim()) ||
        !Array.isArray(word.relatedWords) || !Array.isArray(word.readingSegments) ||
        word.readingSegments.map(({ text }) => text).join("") !== word.ja) {
      throw new Error(`incomplete finalized word: ${word.id}`);
    }
    return {
      word: { ...projectWord(word), pronunciation: word.ipa ?? "" }, image: imageArtifact(root, release, image, "word", word.id),
      headwordAudio: [audioArtifact(root, release, audio, word.ja, word.id, "headword")],
      examples: examples.map((example, sortOrder) => {
        const ownerKey = `${word.id}:${sortOrder}`;
        const { en, ja, zh, cefrLevel } = example;
        if ([en, ja, zh].some(text => !text?.trim()) || english.has(en) || japanese.has(ja) ||
            (cefrLevel !== null && !/^[ABC][12]$/.test(cefrLevel))) throw new Error(`incomplete or duplicated example: ${ownerKey}`);
        english.add(en); japanese.add(ja);
        const maxEnglishTaps = release !== "travel-chugoku-01" ? 8 :
          ownerKey === "crane-bird:1" && en === "We asked where we would be able to watch cranes and leave them undisturbed." ? 10 :
          ownerKey === "camel:1" && en === "We watched the camel stand up, then waited until it began walking before moving on." ? 9 : 8;
        return {
          ownerKey, sortOrder, en, ja, zh, cefrLevel,
          spans: { en: projectSpans(example, "en", ownerKey, maxEnglishTaps), ja: projectSpans(example, "ja", ownerKey) },
          audio: [audioArtifact(root, release, example.audio, ja, ownerKey, "example")],
        };
      }),
    };
  });
  return {
    kind: KIND, release, series: release, productionWriteAllowed: false, finalizedSource: source,
    publisherSources: Object.fromEntries(JAPAN_PUBLICATION_SOURCES.map(file => [file, sha256(readWorkspaceFile(codeRoot, file))])),
    databasePreflight: { databaseHostFingerprint: hostFingerprint }, storageTarget: { fingerprint: storageFingerprint },
    categoryBefore, reused, ...(category ? { category } : {}), entries,
    summary: { words: entries.length, examples: entries.length * 2, categoryImages: Number(Boolean(category)),
      storageObjects: entries.length * 4 + Number(Boolean(category)) },
  };
}

export async function prepareJapanPublication(
  codeRoot: string, root: string, release: JapanTravelRelease, categoryBefore: JapanCategorySnapshot,
  hostFingerprint: string, storageFingerprint: string, reused: JapanPublishedDependency[],
) {
  const content = namespacePlan(codeRoot, root, release, categoryBefore, hostFingerprint, storageFingerprint, reused);
  const images = [...content.entries.map(entry => entry.image), ...(content.category ? [content.category.image] : [])];
  for (const image of images) {
    const metadata = await sharp(pinnedBytes(root, { file: image.localFile, sha256: image.contentSha256 })).metadata();
    if (metadata.format !== "webp" || metadata.width !== image.width || metadata.height !== image.height) {
      throw new Error(`reviewed WebP dimensions differ: ${image.localFile}`);
    }
  }
  return { ...content, planDigest: digest(content) };
}

export function loadJapanPublication(planFile: string, root: string, codeRoot: string, release: JapanTravelRelease) {
  const bytes = fs.readFileSync(planFile);
  const plan: PublishPlan = JSON.parse(bytes.toString("utf8"));
  if (!isJapanPublication(plan) || plan.release !== release) throw new Error("publisher refused a plan for another release");
  const { planDigest, ...provided } = plan;
  const trusted = namespacePlan(codeRoot, root, release, plan.categoryBefore,
    plan.databasePreflight?.databaseHostFingerprint, plan.storageTarget?.fingerprint, plan.reused);
  const expected = digest(trusted);
  if (planDigest !== expected || digest(provided) !== expected) throw new Error("plan differs from finalized content or publisher source");
  return { plan, planSha256: sha256(bytes), journalDirectory: path.join(root, "output", `${release}-publication`) };
}
