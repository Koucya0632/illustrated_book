import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { CHUBU01_PUBLISHER_SOURCES, digest, sha256 } from "../lib/catalogue/publish/plan";
import { CHUBU01_JOURNAL, CHUBU01_PUBLICATION, chubu01DatabaseUrl, readWorkspaceFile } from "../lib/catalogue/publish/chubu01-publication";
import { prepareChubu01Plan } from "../lib/catalogue/publish/chubu01-plan";
import { databaseHostFingerprint } from "../lib/catalogue/publish/publish";
import { storageTarget } from "../lib/catalogue/publish/storage";

const REVIEW = "output/chubu01-release-readiness-20261204";
const CONTENT = "docs/content/travel-chubu-01";
const EARLIER_TRANSACTION = "output/worktrees/japan-publisher-hard-hold-20261204/output/chubu01-transaction";
const APPROVAL = `${CHUBU01_JOURNAL}/image-release-approval.json`;

type Receipt = {
  owner: string;
  storagePathTemplate: string;
  matchingReceipt: {
    export: string;
    exportSha256: string;
    manifest: string;
    manifestSha256: string;
    sourceText: string;
    sha256: string;
    bytes: number;
    verdict: string;
  };
};

async function main() {
  const [, , workspaceArg] = process.argv;
  if (!workspaceArg || process.argv.length !== 3) throw new Error("pass the Tuji workspace root");
  const workspace = fs.realpathSync(workspaceArg);
  const input = (file: string) => readWorkspaceFile(workspace, file);
  const parse = <T>(file: string): T => JSON.parse(input(file).toString("utf8"));
  const review = prepareChubu01Plan(workspace, {
    review: `${REVIEW}/release-review-ipa.json`,
    candidate: `${CONTENT}/ipa-complete-review-2026-12-04/candidate.json`,
    before: `${REVIEW}/production-ipa-preflight.json`,
    mediaCoverage: "output/publisher-hard-hold-20261204/chubu01-retention-scope/coverage.json",
  });
  const approval = parse<{ imageSha256: Record<string, string>; decision: string }>(APPROVAL);
  const images = Object.fromEntries(review.entries.map(({ word, image }) => [word.id, image.contentSha256]));
  if (approval.decision !== "user-approved" || digest(approval.imageSha256) !== digest(images)) {
    throw new Error("the image approval must cover the exact 23 selected WebP files");
  }
  const receiptsFile = `${EARLIER_TRANSACTION}/listening-receipts-result.json`;
  const receipts = parse<{ planDigest: string; bindings: Receipt[] }>(receiptsFile);
  if (receipts.planDigest !== review.planDigest) throw new Error("Japanese listening receipts belong to another plan");
  const remaining = new Map(receipts.bindings.map(row => [row.owner, row]));
  if (remaining.size !== review.summary.examples + review.summary.words || remaining.size !== receipts.bindings.length) {
    throw new Error("Japanese listening receipt coverage differs");
  }
  const receiptPins = new Map<string, string>();
  const pinnedAudioEvidence = (file: string, hash: string) => {
    const bytes = input(file);
    if (sha256(bytes) !== hash) throw new Error(`Japanese listening evidence changed: ${file}`);
    receiptPins.set(file, hash);
    return JSON.parse(bytes.toString("utf8"));
  };
  const entries = await Promise.all(review.entries.map(async item => {
    const attachAudio = (owner: string, text: string, clip: typeof item.headwordAudio[number]) => {
      const row = remaining.get(owner);
      const proved = row?.matchingReceipt;
      if (!proved || row.storagePathTemplate !== clip.storagePath || proved.sourceText !== text ||
          proved.sha256 !== clip.contentSha256 || proved.bytes !== clip.bytes || proved.verdict !== "pass") {
        throw new Error(`Japanese listening approval differs from the selected recording: ${owner}`);
      }
      const manifest = pinnedAudioEvidence(proved.manifest, proved.manifestSha256);
      pinnedAudioEvidence(proved.export, proved.exportSha256);
      const manifestRows = manifest.items ?? manifest.rows;
      const recorded = manifestRows?.find((candidate: { owner: string; sha256: string }) =>
        candidate.owner === owner && candidate.sha256 === proved.sha256);
      if (!recorded) throw new Error(`Japanese recording missing from original manifest: ${owner}`);
      remaining.delete(owner);
      return { ...clip, sourceText: text, sourceDigest: sha256(`ja-JP\0${text}`), locale: "ja-JP",
        voice: recorded.voice ?? manifest.voice ?? null, model: "google-cloud-tts" };
    };
    const dimensions = await sharp(input(item.image.localFile)).metadata();
    if (dimensions.format !== "webp" || !dimensions.width || !dimensions.height) {
      throw new Error(`invalid selected WebP: ${item.word.id}`);
    }
    return {
      ...item,
      imageRightsReleaseDecision: "user-approved",
      image: { ...item.image, width: dimensions.width, height: dimensions.height,
        license: "Authorized for Tuji publication", credit: null, sourceFile: item.image.localFile },
      headwordAudio: [attachAudio(item.word.id, item.word.ja, item.headwordAudio[0])],
      examples: item.examples.map(example => ({ ...example,
        // Keep the approved words and recording; the independent review places this sentence at upper A2.
        cefrLevel: example.ownerKey === "sake-brewery:1" ? "A2" : example.cefrLevel,
        audio: [attachAudio(example.ownerKey, example.ja, example.audio[0])],
      })),
    };
  }));
  if (remaining.size) throw new Error("unused Japanese listening approvals");
  const db = chubu01DatabaseUrl(process.env);
  const target = storageTarget();
  if (target.backend !== "r2" || target.bucket !== "tuji-assets" || target.publicBase !== "https://img.nexflow.team") {
    throw new Error("the formal Chubu 01 target must be the Tuji public R2 bucket");
  }
  const categoryBefore = {
    categories: [...review.categoryBefore.categories].sort((a, b) => a.id.localeCompare(b.id)),
    translations: [...review.categoryBefore.translations].sort((a, b) =>
      a.category_id.localeCompare(b.category_id) || a.language.localeCompare(b.language)),
  };
  const content = {
    kind: CHUBU01_PUBLICATION, series: review.series, release: review.series,
    productionWriteAllowed: false, publishable: true,
    publisherSources: Object.fromEntries(CHUBU01_PUBLISHER_SOURCES.map(file => [file, sha256(fs.readFileSync(file))])),
    sourcePins: [...review.sourcePins,
      ...[APPROVAL, receiptsFile, `${EARLIER_TRANSACTION}/EXAMPLE-REVIEW.md`, `${EARLIER_TRANSACTION}/LOANWORD-PRONUNCIATION.md`]
        .map(file => ({ file, sha256: sha256(input(file)) })),
      ...[...receiptPins].sort(([a], [b]) => a.localeCompare(b)).map(([file, sha256]) => ({ file, sha256 })),
    ],
    editorialDecisions: {
      yukitsuriExample: "Keep the newer B1 sentence about the ropes supporting branches, with the matching recording.",
      sakeExample: "Keep exact reviewed text and audio. Use A2 per the independent sentence-level review.",
      iroriExample: "Preserve the user-approved null grade for the exact second sentence.",
      englishPronunciation: "Retain the reviewed American-English transcriptions; kishimen, yukitsuri and mitarashi dango are editorial approximations.",
    },
    databasePreflight: { databaseHostFingerprint: databaseHostFingerprint(db) },
    storageTarget: { fingerprint: target.fingerprint },
    categoryBefore, entries, summary: review.summary,
  };
  const planDigest = digest(content);
  const output = path.join(workspace, CHUBU01_JOURNAL, "publish-plan.json");
  fs.writeFileSync(output, `${JSON.stringify({ ...content, planDigest }, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify({ output, planDigest, summary: content.summary }));
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
