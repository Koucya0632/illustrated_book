// 場面 releases. docs/SCENES_RELEASE.md says when to run which.
//
//   npm run scenes -- status
//   npm run scenes -- push <id…>
//   npm run scenes -- publish <id>@<code>…
//   npm run scenes -- rollback <id>
//   npm run scenes -- import-bundled          once, before the first release
//   npm run scenes -- push-unsupported        a draft no app can play, for testing the apps
//
// --ios <path> is the tuji-ios checkout to read; ../tuji-ios when left out.
// The database and storage are the ones in .env.local, which is production.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import postgres from "postgres";
import { encodePackage, type RawScene } from "../lib/scenes/package";
import { pushScenes, uploadScenes, type SceneStorage } from "../lib/scenes/push";
import {
  bundledImages, catalogFor, importBundled, nextRevision, publishDrafts, releaseRows, rollback, saveDraft,
} from "../lib/scenes/releases";
import { checkSources, readGroups, readScene } from "../lib/scenes/source-dir";
import { ensurePublicBucket, listPublicObjects, putPublicObject } from "../lib/storage/public-writer";

const BUNDLED = "Tuji/Resources/Scenes";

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
  const sql = postgres(url, { ssl: "require", prepare: false, max: 1 });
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
        const wanted = some("<id>@<code>").map(argument => {
          const [id, code] = argument.split("@");
          if (!id || !/^[0-9a-f]{8}$/.test(code ?? "")) throw new Error(`${argument}: write it as <id>@<code>, with the code the Debug app shows`);
          return { id, code };
        });
        const before = await catalogFor(sql, "published");
        await publishDrafts(sql, wanted);
        const after = await catalogFor(sql, "published");
        for (const { id } of wanted) {
          const was = before.scenes.find(scene => scene.id === id);
          console.log(`${id}: ${was ? `r${was.revision}` : "new"} → r${after.scenes.find(scene => scene.id === id)!.revision}`);
        }
        if (JSON.stringify(before.groups) !== JSON.stringify(after.groups)) {
          console.log(`groups now: ${after.groups.map(group => `${group.id} (${group.scenes.join(", ")})`).join("; ")}`);
        }
        return;
      }
      case "rollback": {
        const [id] = some("one scene id");
        const result = await rollback(sql, id, async pkg => { await uploadScenes(storage, [{ pkg, files: new Map() }]); });
        console.log("withdrawn" in result ? `${id}: taken down` : `${id}: r${result.restoredFrom} is published again as r${result.revision}`);
        return;
      }
      case "import-bundled": {
        const groups = readGroups(ios, BUNDLED);
        const scenes = [];
        for (const id of groups.flatMap(group => group.scenes)) scenes.push(await readScene(ios, BUNDLED, id, null));
        console.log(`uploaded ${await uploadScenes(storage, scenes)} files`);
        await importBundled(sql, scenes.map(({ pkg }) => pkg), groups);
        console.log(`${scenes.length} scenes published`);
        return;
      }
      case "push-unsupported": {
        const scene = JSON.parse(readFileSync("tests/fixtures/scenes/test-unsupported.json", "utf8")) as RawScene;
        const pkg = { packageVersion: 1 as const, scene, media: [] };
        await uploadScenes(storage, [{ pkg, files: new Map() }]);
        await saveDraft(sql, pkg, null);
        console.log(`${scene.id} r${scene.revision} ${encodePackage(pkg).file.slice(0, 8)}`);
        return;
      }
      default:
        throw new Error("one of: status, push, publish, rollback, import-bundled, push-unsupported");
    }
  } finally {
    await sql.end();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
