import fs from "node:fs";
import path from "node:path";
import type postgres from "postgres";
import { spansCoverSentence } from "../../example-spans";
import { CHUBU01, chubu01AudioPath, chubu01ImagePath } from "../../storage/chubu01-media";
import { assertRowSet } from "./database";
import { CHUBU01_HELD_WORD_IDS } from "../release-hold";
import { digest, sha256 } from "./plan";
import { resolveStorageObjects, type PlannedEntryMedia } from "./storage";

type Pin = { file: string; sha256: string };
type Category = { id: string; image_url: string } & Record<string, unknown>;
type CategoryTranslation = { category_id: string; language: string } & Record<string, unknown>;
type CategorySnapshot = {
  categories: Category[];
  translations: CategoryTranslation[];
};
type SourceMedia = {
  kind: "word-image" | "headword-audio" | "example-audio";
  owner: string;
  locale?: string;
  file: string;
  bytes: number;
  sha256: string;
  proposedKey: string;
};
export type ReviewWord = {
  id: string;
  category: string;
  en: string;
  enDefinition: string;
  ja: string;
  jaDefinition: string;
  zh: string;
  zhExplanation: string;
  reading: string;
  readingSegments: { text: string; ruby: string | null }[];
  partOfSpeech: string;
  ipa: string | null;
  cefrLevel: string;
  relatedWords: string[];
};
type ReviewedSpan = { text: string; reading?: string; gloss?: { zh: string; ja: string; en: string } };
type ExampleText = { en: string; ja: string; zh: string; cefrLevel: string | null };
export type ExampleSource = ExampleText & { clickTranslations: Record<"en" | "ja", { spans: ReviewedSpan[] }> };
type PublisherSpan = { t: string; r?: string; z?: string; j?: string; e?: string };
type ReviewExample = {
  ownerKey: string;
  slot: number;
  storedExampleId: null;
  word: ExampleSource;
  japaneseAudio: SourceMedia;
};
type ReviewEntry = {
  id: string;
  category: string;
  word: ReviewWord;
  image: SourceMedia;
  japaneseHeadwordAudio: SourceMedia;
  examples: ReviewExample[];
  imageRightsReleaseDecision: string;
};
type ExampleLevelEvidence = {
  assessment: Pin;
  exception: Pin;
};
type ExampleLevelAssessment = {
  ownerKey: string;
  sourceText: Pick<ExampleText, "en" | "ja" | "zh">;
  sourceTextSha256: string;
  candidateValue: null;
  proposedValue: string | null;
  state: "editorial-assessment" | "user-exception-mapping-pending";
};
type ExampleLevelException = {
  owner: string;
  sentence: ExampleLevelAssessment["sourceText"];
  canonicalTextSha256: string;
  userDecision: string;
  actualSentenceCefrField: null;
  publisherMapping: string;
  publishable: boolean;
};
type Review = {
  exampleLevelEvidence?: ExampleLevelEvidence;
  batch: string;
  publishable: boolean;
  productionWriteAllowed: boolean;
  sources: Pin[];
  newCategoryImages: number;
  categories: { id: string; operation: string; existingCover: string }[];
  entries: ReviewEntry[];
};
type Candidate = {
  batch: string;
  words: (ReviewEntry["word"] & { examples: ReviewExample["word"][] })[];
};
type Before = {
  candidateSha256: string;
  transactionReadOnly: boolean;
  roleNonPrivileged: boolean;
  categoryFullBaselineSha256: string;
  categoryFullBaseline: CategorySnapshot;
};
type PublisherWord = {
  id: string;
  word: string;
  chinese: string;
  chineseDefinition: string;
  category: string;
  partOfSpeech: string;
  pronunciation: string | null;
  cefrLevel: string;
  definitions: { language: "en" | "ja" | "zh"; definition: string; sortOrder: number }[];
  relatedWords: string[];
  ja: string;
  jaReading: string;
  jaReadingSegments: ReviewWord["readingSegments"];
};
type PlanEntry = Omit<PlannedEntryMedia, "examples"> & {
  word: PublisherWord;
  imageRightsReleaseDecision: string;
  examples: (PlannedEntryMedia["examples"][number] & ExampleText & {
    sortOrder: number; spans: Record<"en" | "ja", PublisherSpan[]>;
    levelEvidence?: { kind: "editorial-assessment" | "user-approved-exception"; sourceTextSha256: string };
  })[];
};
type Chubu01PlanContent = {
  kind: "chubu01-preserve-categories-review";
  series: typeof CHUBU01;
  productionWriteAllowed: false;
  publishable: false;
  categoryBefore: CategorySnapshot;
  sourcePins: Pin[];
  entries: PlanEntry[];
  summary: { words: number; examples: number; categoryImages: 0; storageObjects: number };
};
export type Chubu01Plan = Chubu01PlanContent & { planDigest: string };

function sourceBytes(root: string, file: string): Buffer {
  const full = fs.realpathSync(path.resolve(root, file));
  const relative = path.relative(root, full);
  if (path.isAbsolute(file) || relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`)) {
    throw new Error(`release input escapes its workspace: ${file}`);
  }
  return fs.readFileSync(full);
}

function pinSource(root: string, file: string, expectedHash?: string) {
  const bytes = sourceBytes(root, file);
  const hash = sha256(bytes);
  if (expectedHash && expectedHash !== hash) throw new Error(`release input changed: ${file}`);
  return { bytes, pin: { file, sha256: hash } };
}

function parse<T>(bytes: Buffer): T {
  return JSON.parse(bytes.toString("utf8")) as T;
}

function planDigestMatches(plan: Chubu01Plan) {
  const { planDigest, ...content } = plan;
  if (planDigest !== digest(content) || plan.kind !== "chubu01-preserve-categories-review" ||
      plan.series !== CHUBU01 || plan.publishable !== false || plan.productionWriteAllowed !== false) {
    throw new Error("Chubu 01 review plan identity or digest changed");
  }
}

export function projectSpans(example: ExampleSource, language: "en" | "ja", owner: string, maxTappable: 8 | 9 | 10 = 8): PublisherSpan[] {
  const spans = example.clickTranslations[language].spans;
  if (!spansCoverSentence(spans, example[language])) {
    throw new Error(`spans do not reproduce the sentence: ${owner}/${language}`);
  }
  const taps = spans.filter(span => span.gloss);
  if (taps.length < 2 || taps.length > maxTappable || taps.some(({ gloss, reading }) =>
    !gloss?.zh?.trim() || !gloss.ja?.trim() || !gloss.en?.trim() || (language === "ja" && !reading?.trim()))) {
    throw new Error(`tappable spans are incomplete: ${owner}/${language}`);
  }
  return spans.map(({ text, reading, gloss }) => ({
    t: text,
    ...(reading && language === "ja" ? { r: reading } : {}),
    ...(gloss ? { z: gloss.zh, j: gloss.ja, e: gloss.en } : {}),
  }));
}

export function projectWord(word: ReviewWord): PublisherWord {
  const { id, category, partOfSpeech, relatedWords, cefrLevel, ja } = word;
  return {
    id, category, partOfSpeech, relatedWords, cefrLevel, ja,
    word: word.en, chinese: word.zh, chineseDefinition: word.zhExplanation, pronunciation: word.ipa,
    definitions: [
      { language: "en", definition: word.enDefinition, sortOrder: 0 },
      { language: "ja", definition: word.jaDefinition, sortOrder: 0 },
      { language: "zh", definition: word.zhExplanation, sortOrder: 0 },
    ],
    jaReading: word.reading, jaReadingSegments: word.readingSegments,
  };
}

function planExampleLevels(
  references: ExampleLevelEvidence,
  pins: ReadonlyMap<string, string>,
  evidence: ReadonlyMap<string, Buffer>,
) {
  const readEvidence = <T>(pin: Pin): T => {
    const bytes = evidence.get(pin.file);
    if (!bytes || pins.get(pin.file) !== pin.sha256) {
      throw new Error("Chubu 01 example-level evidence is not pinned");
    }
    return parse<T>(bytes);
  };
  const assessment = readEvidence<{
    changesTextOrAudio: boolean;
    publishable: boolean;
    assessment: ExampleLevelAssessment[];
  }>(references.assessment);
  const exception = readEvidence<ExampleLevelException>(references.exception);
  const grades = new Map(assessment.assessment.map(item => [item.ownerKey, item]));
  if (assessment.changesTextOrAudio !== false || assessment.publishable !== false ||
      grades.size !== assessment.assessment.length || exception.owner !== "irori-hearth:1" ||
      exception.userDecision !== "difficulty-exception-accepted" || exception.actualSentenceCefrField !== null ||
      exception.publisherMapping !== "hold-do-not-map" || exception.publishable !== false) {
    throw new Error("Chubu 01 example-level evidence or accepted exception differs");
  }
  let exceptionUsed = false;
  return {
    assign(example: ExampleSource, owner: string, slot: number) {
      if (example.cefrLevel !== null && !grades.has(owner)) return {};
      const decision = grades.get(owner);
      const { en, ja, zh } = example;
      const sentenceSha256 = digest({ en, ja, zh });
      if (!decision || example.cefrLevel !== decision.candidateValue || decision.candidateValue !== null ||
          decision.sourceTextSha256 !== sentenceSha256 || digest(decision.sourceText) !== sentenceSha256) {
        throw new Error(`Chubu 01 missing or stale example-level evidence: ${owner}`);
      }
      grades.delete(owner);
      if (owner === exception.owner) {
        if (slot !== 1 || decision.proposedValue !== null || decision.state !== "user-exception-mapping-pending" ||
            exception.canonicalTextSha256 !== sentenceSha256 || digest(exception.sentence) !== sentenceSha256) {
          throw new Error("Chubu 01 accepted difficulty exception must preserve the exact sentence and null grade");
        }
        exceptionUsed = true;
        return { cefrLevel: null, levelEvidence: {
          kind: "user-approved-exception" as const, sourceTextSha256: sentenceSha256,
        } };
      }
      const permitted = slot === 0 ? ["A1", "A2"] : ["B1", "B2"];
      if (decision.state !== "editorial-assessment" || !decision.proposedValue || !permitted.includes(decision.proposedValue)) {
        throw new Error(`Chubu 01 example-level proposal outside its required band: ${owner}`);
      }
      return { cefrLevel: decision.proposedValue, levelEvidence: {
        kind: "editorial-assessment" as const, sourceTextSha256: sentenceSha256,
      } };
    },
    finish() {
      if (grades.size || !exceptionUsed) throw new Error("Chubu 01 has unused example-level evidence");
    },
  };
}

/** Convert exact review evidence to the data and media shapes used by the publisher.
 * The formal release gate continues to reject this review-only plan. */
export function prepareChubu01Plan(
  workspace: string,
  inputs: { review: string; candidate: string; before: string; mediaCoverage: string },
): Chubu01Plan {
  const root = fs.realpathSync(workspace);
  const reviewInput = pinSource(root, inputs.review);
  const review = parse<Review>(reviewInput.bytes);
  if (review.batch !== CHUBU01 || review.publishable !== false || review.productionWriteAllowed !== false ||
      review.newCategoryImages !== 0 || !review.entries.length) {
    throw new Error("expected Chubu 01 review-only inputs and existing categories");
  }
  const pins = new Map(review.sources.map(pin => [pin.file, pin.sha256]));
  if (pins.size !== review.sources.length || !pins.has(inputs.candidate) || !pins.has(inputs.before) || !pins.has(inputs.mediaCoverage)) {
    throw new Error("Chubu 01 evidence pins are incomplete");
  }
  const evidence = new Map(review.sources.map(({ file, sha256 }) => [file, pinSource(root, file, sha256).bytes]));
  const candidate = parse<Candidate>(evidence.get(inputs.candidate)!);
  const before = parse<Before>(evidence.get(inputs.before)!);
  const coverage = parse<{ batch: string; publishable: boolean; rows: SourceMedia[] }>(evidence.get(inputs.mediaCoverage)!);
  const inventory = new Map(coverage.rows.map(record => [`${record.kind}:${record.owner}`, digest(record)]));
  if (coverage.batch !== CHUBU01 || coverage.publishable !== false || inventory.size !== coverage.rows.length) {
    throw new Error("Chubu 01 media inventory is inconsistent");
  }
  const categoryBefore = before.categoryFullBaseline;
  if (candidate.batch !== CHUBU01 || before.candidateSha256 !== pins.get(inputs.candidate) ||
      !before.transactionReadOnly || !before.roleNonPrivileged ||
      sha256(JSON.stringify(categoryBefore)) !== before.categoryFullBaselineSha256) {
    throw new Error("Chubu 01 candidate or verified category snapshot differs from its evidence");
  }
  const expectedCategories = [...new Set(candidate.words.map(word => word.category))];
  assertRowSet("Chubu 01 reviewed category IDs", review.categories.map(({ id }) => id), expectedCategories);
  assertRowSet("Chubu 01 preserved category IDs", categoryBefore.categories.map(({ id }) => id), expectedCategories);
  assertRowSet("Chubu 01 Japanese category translations", categoryBefore.translations
    .filter(({ language }) => language === "ja").map(({ category_id }) => category_id), expectedCategories);
  for (const category of review.categories) {
    if (category.operation !== "preserve" || !category.existingCover ||
        !categoryBefore.categories.some(row => row.id === category.id && row.image_url === category.existingCover)) {
      throw new Error(`Chubu 01 category cover must be preserved: ${category.id}`);
    }
  }
  assertRowSet("Chubu 01 reviewed word IDs", review.entries.map(({ id }) => id), candidate.words.map(({ id }) => id));
  assertRowSet("Chubu 01 guarded seed word IDs", candidate.words.map(({ id }) => id), [...CHUBU01_HELD_WORD_IDS]);
  if (new Set(candidate.words.map(({ id }) => id)).size !== candidate.words.length) {
    throw new Error("duplicate Chubu 01 word ID");
  }

  const mediaArtifact = (
    media: SourceMedia,
    owner: string,
    kind: SourceMedia["kind"],
    storagePath: string,
  ) => {
    const image = kind === "word-image";
    const bucket = image ? "word-images" : "word-audio";
    const inventoryPath = storagePath.replace("{exampleId}", `{exampleId:${owner}}`);
    const inventoryKey = `${kind}:${owner}`;
    if (media.owner !== owner || media.kind !== kind || (!image && media.locale !== "ja-JP") ||
        media.proposedKey !== `${bucket}/${inventoryPath}` || inventory.get(inventoryKey) !== digest(media)) {
      throw new Error(`Chubu 01 media owner, locale or path differs: ${owner}`);
    }
    inventory.delete(inventoryKey);
    const { bytes } = pinSource(root, media.file, media.sha256);
    if (bytes.length !== media.bytes || bytes.length === 0) throw new Error(`Chubu 01 media size differs: ${owner}`);
    return {
      bucket, storagePath, localFile: media.file, bytes: media.bytes, contentSha256: media.sha256,
      mimeType: image ? "image/webp" : "audio/mpeg",
    } as const;
  };

  const levels = review.exampleLevelEvidence && planExampleLevels(review.exampleLevelEvidence, pins, evidence);
  const originals = new Map(candidate.words.map(({ examples, ...word }) => [word.id, { word, examples }]));
  const entries = review.entries.map((entry) => {
    const original = originals.get(entry.id)!;
    if (entry.category !== original.word.category || digest(original.word) !== digest(entry.word) ||
        entry.examples.length !== 2 || original.examples.length !== 2) {
      throw new Error(`Chubu 01 word or example coverage differs: ${entry.id}`);
    }
    return {
      word: projectWord(entry.word),
      imageRightsReleaseDecision: entry.imageRightsReleaseDecision,
      image: mediaArtifact(entry.image, entry.id, "word-image", chubu01ImagePath("word", entry.id, entry.image.sha256)),
      headwordAudio: [mediaArtifact(entry.japaneseHeadwordAudio, entry.id, "headword-audio",
        chubu01AudioPath("headword", entry.id, "ja-JP", entry.japaneseHeadwordAudio.sha256))],
      examples: entry.examples.map((example, sortOrder) => {
        const owner = `${entry.id}:${sortOrder}`;
        if (example.ownerKey !== owner || example.slot !== sortOrder || example.storedExampleId !== null ||
            digest(example.word) !== digest(original.examples[sortOrder])) {
          throw new Error(`Chubu 01 example differs from reviewed text: ${owner}`);
        }
        const { en, ja, zh, cefrLevel } = example.word;
        return {
          en, ja, zh, cefrLevel, ownerKey: owner, sortOrder,
          ...levels?.assign(example.word, owner, sortOrder),
          spans: { en: projectSpans(example.word, "en", owner), ja: projectSpans(example.word, "ja", owner) },
          audio: [mediaArtifact(example.japaneseAudio, owner, "example-audio",
            chubu01AudioPath("example", "{exampleId}", "ja-JP", example.japaneseAudio.sha256))],
        };
      }),
    };
  });
  levels?.finish();
  if (inventory.size !== 0) throw new Error("Chubu 01 review did not use the complete media inventory");
  const summary = { words: entries.length, examples: entries.length * 2, categoryImages: 0 as const,
    storageObjects: entries.reduce((count, item) => count + 1 + item.headwordAudio.length +
      item.examples.reduce((clips, example) => clips + example.audio.length, 0), 0) };
  const content: Chubu01PlanContent = {
    kind: "chubu01-preserve-categories-review", series: CHUBU01,
    productionWriteAllowed: false, publishable: false,
    categoryBefore, sourcePins: [reviewInput.pin, ...review.sources], entries, summary,
  };
  return { ...content, planDigest: digest(content) };
}

export function resolveChubu01Media(plan: Chubu01Plan, exampleIds: Record<string, string>) {
  planDigestMatches(plan);
  const owners = plan.entries.flatMap(({ examples }) => examples.map(({ ownerKey }) => ownerKey));
  assertRowSet("Chubu 01 resolved example owners", Object.keys(exampleIds), owners);
  const resolved = owners.map(owner => exampleIds[owner]);
  if (resolved.some(id => typeof id !== "string" || !/^[1-9][0-9]*$/.test(id)) ||
      new Set(resolved).size !== owners.length) {
    throw new Error("Chubu 01 example IDs must be unique positive database identities");
  }
  return resolveStorageObjects(plan.entries, [], exampleIds, plan.summary.storageObjects);
}

/** Verify all preserved rows inside the caller's transaction, with locks
 * covering existing parents and translations until that transaction ends. */
export async function assertChubu01CategoriesPreserved(tx: postgres.TransactionSql, plan: Chubu01Plan) {
  planDigestMatches(plan);
  const ids = plan.categoryBefore.categories.map(({ id }) => id);
  const categories = await tx<{ value: Category }[]>`
    SELECT to_jsonb(c) AS value FROM categories c
    WHERE id = ANY(${ids}) ORDER BY id FOR UPDATE
  `;
  const translations = await tx<{ value: CategoryTranslation }[]>`
    SELECT to_jsonb(t) AS value FROM category_translations t
    WHERE category_id = ANY(${ids}) ORDER BY category_id, language FOR UPDATE
  `;
  assertRowSet("Chubu 01 preserved categories", categories.map(({ value }) => value), plan.categoryBefore.categories);
  assertRowSet("Chubu 01 preserved category translations", translations.map(({ value }) => value), plan.categoryBefore.translations);
}
