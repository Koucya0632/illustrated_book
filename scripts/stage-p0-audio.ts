import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { publicObjectUrl } from "../lib/storage/public-objects";
import { assertWriterConfigured, writeBackend } from "../lib/storage/public-writer";
import {
  storageTarget, liveStoragePort, stageStorage,
  type StorageObjectPlan, type StoragePort,
} from "../lib/catalogue/publish/storage";
import { sha256 } from "../lib/catalogue/publish/plan";

const [mode, inputPath, journalPath, expectedPlan] = process.argv.slice(2);
assert(mode === "--prepare" || mode === "--rehearse" || mode === "--upload",
  "Use --prepare, --rehearse or --upload followed by the input and journal paths");
assert(inputPath && journalPath && process.argv.length <= 6, "Input and journal paths are required");
assert(mode === "--upload" ? /^[a-f0-9]{64}$/.test(expectedPlan ?? "") : expectedPlan === undefined,
  "--upload requires the digest printed by --prepare");

const input = fs.realpathSync(inputPath);
const root = fs.realpathSync(path.join(path.dirname(input), ".."));
const journalFile = path.resolve(journalPath);
assert(journalFile !== input);
const sourceBytes = fs.readFileSync(input);
const inventory = JSON.parse(sourceBytes.toString());
const bilingual = inventory.status === "p0-bilingual-local-release-inputs";
assert(bilingual || (inventory.status === "local-release-inputs" && inventory.locale === "en-AU"));
assert(Array.isArray(inventory.slots) && inventory.slots.length === (bilingual ? 2640 : 417), "Unexpected release scope");

type Slot = {
  wordId: string; kind: "headword" | "example" | "example-0" | "example-1"; sortOrder: number | null;
  destination?: "japan" | "australia"; learning?: "zh-en" | "zh-ja"; locale?: string; url?: string;
  text: string; sourceTextSha256: string; source: "existing-url" | "local-candidate";
  file?: string; sha256?: string; bytes?: number; proposedObjectKey?: string;
};
const objects: StorageObjectPlan[] = [];
const slots = new Set<string>();
const wordPositions = new Map<string, Set<string>>();
for (const slot of inventory.slots as Slot[]) {
  assert.match(slot.wordId, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  const destination = bilingual ? slot.destination : "australia";
  const learning = bilingual ? slot.learning : "zh-en";
  const locale = bilingual ? slot.locale : "en-AU";
  assert(destination === "japan" || destination === "australia");
  assert(learning === "zh-en" || learning === "zh-ja");
  const locales = !bilingual ? ["en-AU"] : learning === "zh-ja" ? ["ja-JP"]
    : destination === "australia" ? ["en-US","en-GB","en-AU"] : ["en-US","en-GB"];
  assert(locale && locales.includes(locale));
  const position = bilingual ? slot.kind : slot.kind === "headword" ? "headword" : `example-${slot.sortOrder}`;
  assert(["headword","example-0","example-1"].includes(position));
  const wordKey = `${destination}/${learning}/${slot.wordId}`;
  const key = `${wordKey}/${position}/${locale}`;
  assert(!slots.has(key), `Duplicate slot ${key}`);
  slots.add(key);
  const positions = wordPositions.get(wordKey) ?? new Set();
  positions.add(`${position}/${locale}`);
  wordPositions.set(wordKey, positions);
  assert(slot.text.trim() && sha256(slot.text) === slot.sourceTextSha256, `Text changed for ${key}`);
  if (slot.source === "existing-url") {
    const url = new URL(slot.url!);
    assert(url.protocol === "https:" && url.host === "img.nexflow.team");
    continue;
  }
  assert.equal(slot.source, "local-candidate");
  assert.match(slot.sha256 ?? "", /^[a-f0-9]{64}$/);
  const storagePath = `p0-atlas-20261210/${destination}/${slot.wordId}/${position}/${locale}/${slot.sha256}.mp3`;
  assert.equal(slot.proposedObjectKey, storagePath);
  assert(slot.file && !path.isAbsolute(slot.file), `Invalid local path for ${key}`);
  const fullPath = fs.realpathSync(path.resolve(bilingual ? root : path.dirname(input), slot.file));
  const localFile = path.relative(root, fullPath);
  assert(localFile && !localFile.startsWith("..") && !path.isAbsolute(localFile));
  assert(journalFile !== fullPath);
  const bytes = fs.readFileSync(fullPath);
  assert(bytes.length === slot.bytes && sha256(bytes) === slot.sha256, `Audio changed for ${key}`);
  objects.push({
    key: `word-audio|${storagePath}`, bucket: "word-audio", storagePath,
    url: publicObjectUrl("word-audio", storagePath), localFile, bytes: bytes.length,
    contentSha256: slot.sha256!, mimeType: "audio/mpeg",
    existedBefore: false, uploadedByRun: false, uploadIntent: false, verified: false,
  });
}
assert.equal(wordPositions.size,bilingual ? 494 : 139);
for(const [wordKey, positions] of wordPositions){
  const [destination, learning]=wordKey.split("/");
  const expected=!bilingual || learning==="zh-ja" ? 3 : destination==="australia" ? 9 : 6;
  assert.equal(positions.size,expected,`${wordKey}: missing audio input positions`);
}
assert.equal(objects.length,bilingual ? 455 : 387);
assert.equal(new Set(objects.map(object => object.key)).size, objects.length);
const {fingerprint} = storageTarget();
const planDigest = sha256(JSON.stringify({input:sha256(sourceBytes),fingerprint,objects}));
const manifest = {mode,status:"prepared",planDigest,fingerprint,updatedAt:new Date().toISOString(),storageObjects:objects};

function rehearsalStorage() {
  const byUrl = new Map(objects.map((object, index) => [object.url, String(index)]));
  const byKey = new Map(objects.map(object => [object.storagePath, object.url]));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "tuji-p0-audio-"));
  const port: StoragePort = {
    list: async () => [],
    async put(bucket, key, bytes, mime) {
      assert.equal(bucket,"word-audio");
      assert.equal(mime,"audio/mpeg");
      const url = byKey.get(key);
      const name = url && byUrl.get(url);
      assert(url && name);
      fs.writeFileSync(path.join(temp,name),bytes,{flag:"wx"});
      return url;
    },
    async fetch(url) {
      const name = byUrl.get(url);
      assert(name);
      return {status:200,contentType:"audio/mpeg",bytes:fs.readFileSync(path.join(temp,name))};
    },
  };
  return {port,close:()=>fs.rmSync(temp,{recursive:true,force:true})};
}

async function main() {
  if (mode === "--upload") {
    assert.equal(planDigest,expectedPlan,"Plan or storage target has changed");
    assert.equal(writeBackend(),"r2","Expected R2 audio storage");
    assertWriterConfigured();
  }
  // Reserve a new journal. Subsequent writes use an atomic rename.
  fs.writeFileSync(journalFile,JSON.stringify(manifest,null,2)+"\n",{flag:"wx"});
  const journal = () => {
    const temp = `${journalFile}.${process.pid}.tmp`;
    fs.writeFileSync(temp,JSON.stringify(manifest,null,2)+"\n",{flag:"wx"});
    fs.renameSync(temp,journalFile);
  };
  if (mode === "--rehearse") {
    const rehearsal = rehearsalStorage();
    try {
      await stageStorage(rehearsal.port, root, manifest, journal, console.log);
      manifest.status = "rehearsed";
      journal();
    } finally {
      rehearsal.close();
    }
  } else if (mode === "--upload") {
    await stageStorage(liveStoragePort(), root, manifest, journal, console.log);
  }
  console.log(JSON.stringify({mode,status:manifest.status,objects:objects.length,planDigest}));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
