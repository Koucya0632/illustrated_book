import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";

test("legacy shard callback source and explicit SQL remain stable", () => {
  const source = fs.readFileSync(new URL("../lib/data.ts", import.meta.url), "utf8");
  const file = ts.createSourceFile("data.ts", source, ts.ScriptTarget.Latest, true);
  const declaration = file.statements.flatMap((node) => ts.isVariableStatement(node) ? [...node.declarationList.declarations] : [])
    .find((item) => item.name.getText(file) === "fetchShardFromDb");
  assert.ok(declaration && declaration.initializer && ts.isCallExpression(declaration.initializer));
  const callback = declaration.initializer.arguments[0].getText(file);
  assert.equal(createHash("sha256").update(callback).digest("hex"), "ea4da032b406cc52a6201fa38fdf6ea276b98115e61abaf025a776abe8dbb575");
  const uncached = file.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "fetchCatalogueShardUncached");
  assert.ok(uncached);
  const raw = file.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "getExplicitAtlasRawEntriesUncached");
  assert.ok(raw && ts.isFunctionDeclaration(raw));
  assert.ok(!raw.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword), "raw entries must stay module-private");
  const wordInput = file.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "getExplicitAtlasWordInputSnapshotUncached");
  assert.ok(wordInput && ts.isFunctionDeclaration(wordInput));
  assert.ok(!wordInput.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword), "word input must stay module-private");
  const getSqlTemplate = (text: string) => {
    const found = text.match(/await sql`([\s\S]*?)`\) as unknown as/);
    assert.ok(found, "catalogue SQL template missing");
    return found[1];
  };
  const explicitSql = getSqlTemplate(uncached.getText(file))
    .replace('          ${wordIds ? sql`AND w.id=ANY(${wordIds}::text[])` : sql``}\n', "")
    .replace('${shard === null ? sql`` : sql`WHERE mod(abs(hashtext(o.id)), ${CATALOGUE_SHARDS}) = ${shard}`}',
      'WHERE mod(abs(hashtext(o.id)), ${CATALOGUE_SHARDS}) = ${shard}');
  assert.equal(getSqlTemplate(callback), explicitSql);
});
