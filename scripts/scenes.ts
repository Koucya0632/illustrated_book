// 場面 releases. docs/SCENES_RELEASE.md says when to run which.
//
//   npm run scenes -- status
//   npm run scenes -- push <id…>
//   npm run scenes -- publish <code>          the code the Debug app shows above the list
//   npm run scenes -- rollback <id>
//   npm run scenes -- discard <id>            drops a draft and the files only it uses
//   npm run scenes -- import-bundled          once, before the first release
//   npm run scenes -- push-unsupported        a draft no app can play, for testing the apps
//
// --ios <path> is the tuji-ios checkout to read; ../tuji-ios when left out.
// The database and storage are the ones in .env.local, which is production.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import postgres from "postgres";
import { dbSsl } from "../lib/db-ssl";
import { encodePackage, type RawScene } from "../lib/scenes/package";
import { pushScenes, uploadScenes, type SceneStorage } from "../lib/scenes/push";
import {
  bundledImages, discardDraft, importBundled, nextRevision, publishCatalog, releaseRows, rollback, saveDraft, type SceneGroup,
} from "../lib/scenes/releases";
import { checkSources, readGroups, readScene } from "../lib/scenes/source-dir";
import { ensurePublicBucket, listPublicObjects, putPublicObject, removePublicObjects } from "../lib/storage/public-writer";
import { publicObjectUrl } from "../lib/storage/public-objects";

const BUNDLED = "Tuji/Resources/Scenes";

async function readSceneObject(file: string): Promise<Buffer> {
  if (!/^[0-9a-f]{64}\.(json|mp3|png|jpg)$/.test(file)) throw new Error("invalid scene object name");
  const response = await fetch(publicObjectUrl("scene-media", `files/${file}`), { cache: "no-store", redirect: "error" });
  if (!response.ok) throw new Error(`cannot read scene object: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > 5_000_000) throw new Error("scene object exceeds the allowed size");
  return bytes;
}

const storage: SceneStorage = {
  async stored() {
    await ensurePublicBucket("scene-media", {
      fileSizeLimit: "5MB", allowedMimeTypes: ["audio/mpeg", "image/jpeg", "image/png", "application/json"],
    });
    return new Set((await listPublicObjects("scene-media", "files")).map(path => path.replace(/^files\//, "")));
  },
  async put(file, bytes, contentType) {
    // The name is the content, so writing it again after an interrupted run changes nothing.
    await putPublicObject("scene-media", `files/${file}`, bytes, { contentType, upsert: true });
  },
};

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { ios: { type: "string" } } });
  const [command, ...rest] = positionals;
  const ios = resolve(values.ios ?? "../tuji-ios");
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const sql = postgres(url, { ssl: dbSsl(url), prepare: false, max: 1 });
  const some = (what: string) => {
    if (!rest.length) throw new Error(`${command} needs ${what}`);
    return rest;
  };

  try {
    switch (command) {
      case "status": {
        for (const row of await releaseRows(sql)) {
          if (row.status === "published" || row.status === "draft") console.log(`${row.sceneId} r${row.revision} ${row.code} ${row.status}`);
        }
        return;
      }
      case "push": {
        const drafts = await pushScenes({
          check: checkSources, storage,
          bundledImages: () => bundledImages(sql),
          nextRevision: id => nextRevision(sql, id),
          saveDraft: (pkg, groups) => saveDraft(sql, pkg, groups),
        }, ios, some("scene ids"));
        for (const draft of drafts) console.log(`${draft.id} r${draft.revision} ${draft.code}`);
        return;
      }
      case "publish": {
        const [code] = rest;
        if (rest.length !== 1 || !/^[0-9a-f]{8}$/.test(code)) {
          throw new Error("publish takes one catalogue code: the one the Debug app shows above the list");
        }
        await publishCatalog(sql, code, change => {
          for (const { id, from, to } of change.scenes) console.log(`${id}: ${from === null ? "new" : `r${from}`} → r${to}`);
          const lines = (groups: SceneGroup[]) => groups.map(group => `${group.id} ${JSON.stringify(group.title)}: ${group.scenes.join(", ")}`);
          const [from, to] = [lines(change.groups.from), lines(change.groups.to)];
          if (from.join("\n") === to.join("\n")) return;
          for (const line of from) if (!to.includes(line)) console.log(`- ${line}`);
          for (const line of to) console.log(`${from.includes(line) ? " " : "+"} ${line}`);
        }, readSceneObject);
        console.log("published");
        return;
      }
      case "rollback": {
        if (rest.length !== 1) throw new Error("rollback needs one scene id");
        const [id] = rest;
        const result = await rollback(sql, id, async pkg => { await uploadScenes(storage, [{ pkg, files: new Map() }]); });
        console.log("withdrawn" in result ? `${id}: taken down` : `${id}: r${result.restoredFrom} is published again as r${result.revision}`);
        return;
      }
      case "discard": {
        if (rest.length !== 1) throw new Error("discard needs one scene id");
        const [id] = rest;
        const { removed } = await discardDraft(sql, id, files => removePublicObjects("scene-media", files.map(file => `files/${file}`)));
        console.log(`${id}: draft dropped, ${removed.length} files removed`);
        return;
      }
      case "import-bundled": {
        const groups = readGroups(ios, BUNDLED);
        const scenes = [];
        for (const id of groups.flatMap(group => group.scenes)) scenes.push(await readScene(ios, BUNDLED, id, null));
        console.log(`uploaded ${await uploadScenes(storage, scenes)} files`);
        await importBundled(sql, scenes.map(({ pkg }) => pkg), groups);
        // Again, for a file a discard removed before these rows named it (lib/scenes/push.ts).
        await uploadScenes(storage, scenes);
        console.log(`${scenes.length} scenes published`);
        return;
      }
      case "push-unsupported": {
        const scene = JSON.parse(readFileSync("tests/fixtures/scenes/test-unsupported.json", "utf8")) as RawScene;
        const pkg = { packageVersion: 1 as const, scene, media: [] };
        await uploadScenes(storage, [{ pkg, files: new Map() }]);
        await saveDraft(sql, pkg, null);
        await uploadScenes(storage, [{ pkg, files: new Map() }]);
        console.log(`${scene.id} r${scene.revision} ${encodePackage(pkg).file.slice(0, 8)}`);
        return;
      }
      default:
        throw new Error("one of: status, push, publish, rollback, discard, import-bundled, push-unsupported");
    }
  } finally {
    await sql.end();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
