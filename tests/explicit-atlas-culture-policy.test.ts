import assert from "node:assert/strict";
import test from "node:test";
import { explicitPolicyDigest, validateExplicitPolicy, type ExplicitPolicyEvidence, type ExplicitPolicyScope } from "../lib/explicit-atlas-policy";
import { createExplicitAtlasWordsRoute } from "../lib/explicit-atlas-words-route";
import { createExplicitAtlasSearchRoute } from "../lib/explicit-atlas-search-route";
import excludedIds from "../data/australian-mainline-excluded-ids.json";

const six = ["chikuwa", "hanpen", "konjac", "oden", "roasted-sweet-potato", "steamed-meat-bun"];
const candidate = { id: "synthetic-reviewed-candidate" };
const subject = "synthetic-subject";
function validate(scope: ExplicitPolicyScope, wordId: string, mainline: boolean, practiceMode: "text" | "image" = "image") {
  const policy: ExplicitPolicyEvidence = {wordId, subjectId: subject, ...scope, candidateSha256: explicitPolicyDigest(candidate), mainline, practiceMode};
  return validateExplicitPolicy(policy, scope, subject, wordId, candidate, new Set([explicitPolicyDigest(policy)]));
}

test("six Australian extension words cannot be approved into mainline in either learning direction", () => {
  for (const word of six) for (const learning of ["zh-en", "zh-ja"] as const) for (const ui of ["zh-Hant", "zh-Hans", "en", "ja"] as const) {
    const scope = {destination: "australia", learning, ui} as const;
    assert.throws(() => validate(scope, word, true), /invalid policy/);
    if (word === "hanpen") assert.throws(() => validate(scope, word, false, "image"), /invalid policy/);
    else assert.doesNotThrow(() => validate(scope, word, false, "image"));
    assert.doesNotThrow(() => validate(scope, word, false, "text"));
  }
});

test("Australian hanpen requires text practice in both directions, without changing Japan", () => {
  for (const learning of ["zh-en", "zh-ja"] as const) for (const ui of ["zh-Hant", "zh-Hans", "en", "ja"] as const) {
    const au = {destination: "australia", learning, ui} as const;
    const jp = {destination: "japan", learning, ui} as const;
    assert.throws(() => validate(au, "hanpen", false, "image"), /invalid policy/);
    assert.doesNotThrow(() => validate(au, "hanpen", false, "text"));
    assert.doesNotThrow(() => validate(jp, "hanpen", true, "image"));
  }
});

test("eleven excluded Australian entries stay outside automatic mainline in both directions", () => {
  for(const word of excludedIds) for(const learning of ["zh-en","zh-ja"] as const) {
    const scope={destination:"australia",learning,ui:"zh-Hant"} as const;
    assert.throws(()=>validate(scope,word,true),/invalid policy/);
    assert.doesNotThrow(()=>validate(scope,word,false));
    assert.doesNotThrow(()=>validate({...scope,destination:"japan"},word,true));
  }
});

test("Japanese scope and the distinct oden-warmer retain their prior policy", () => {
  for (const learning of ["zh-en", "zh-ja"] as const) {
    for (const word of six) assert.doesNotThrow(() => validate({destination: "japan", learning, ui: "zh-Hant"}, word, true));
    assert.doesNotThrow(() => validate({destination: "australia", learning, ui: "zh-Hant"}, "oden-warmer", true));
  }
});

test("both scoped route seams reject a mainline override before projection", async () => {
  let mainline = true, registryReads = 0;
  const scope = {destination: "australia", learning: "zh-en", ui: "zh-Hant"} as const;
  const registry = new Proxy({}, { get() { registryReads++; return undefined; } });
  function input() {
    const base = {id: "oden"};
    const policy = {wordId: base.id, subjectId: subject, ...scope, candidateSha256: explicitPolicyDigest(candidate), mainline, practiceMode: "image" as const};
    const access = {subjectId: subject, wordId: base.id, destination: scope.destination, learning: scope.learning, allowed: true};
    const evidence = {wordId: base.id, subjectId: subject, ...scope, terms: ["oden"], practiceMode: policy.practiceMode, candidateSha256: explicitPolicyDigest(candidate)};
    return {subjectId: subject, scopeRevision:"11111111-1111-4111-8111-111111111111", entries: [{base, candidate, registry, access, policy, evidence}],
      approvedPolicySha256: new Set([explicitPolicyDigest(policy)]), approvedSearchSha256: new Set([explicitPolicyDigest(evidence)])};
  }
  const words = createExplicitAtlasWordsRoute({enabled: () => true, authenticatedSubject: async () => subject, read: async () => input() as never});
  const search = createExplicitAtlasSearchRoute({enabled: () => true, read: async () => input() as never});
  const request = new Request("https://example.invalid/api/words?regionalProjection=1&destination=australia&learning=zh-en&lang=zh-Hant&q=oden");
  for (const handler of [() => words(request), () => words(request, "oden"), () => search(request)]) {
    mainline = true; registryReads = 0;
    const blocked = await handler();
    assert.equal(blocked?.status, 503);
    assert.equal(blocked?.headers.get("Cache-Control"), "no-store");
    assert.equal(registryReads, 0, "guard must reject before loading projection registry");
    // An incomplete synthetic registry is still rejected after the accepted
    // non-mainline policy; this is not a positive authorization test.
    mainline = false; registryReads = 0;
    assert.equal((await handler())?.status, 503);
    assert.ok(registryReads > 0, "non-mainline policy reaches the existing projection gate");
  }
});
