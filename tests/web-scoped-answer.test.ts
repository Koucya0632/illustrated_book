import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import type { AtlasBrowserSelection } from "../lib/atlas-request";
import { resumeWebScopedAnswers, submitWebScopedAnswer } from "../lib/web-scoped-answer";

const {JSDOM} = createRequire(import.meta.url)("jsdom");
const selection: AtlasBrowserSelection = {
  destination:"australia",learningDirection:"zh-ja",
  subject:"10000000-0000-4000-8000-000000000001",revision:"20000000-0000-4000-8000-000000000001",
};

test("a lost response leaves one scoped answer recoverable without a second write", async (ctx) => {
  const dom = new JSDOM("",{url:"https://example.test"});
  const prior = Object.getOwnPropertyDescriptor(globalThis,"localStorage");
  Object.defineProperty(globalThis,"localStorage",{configurable:true,value:dom.window.localStorage});
  ctx.after(() => {
    if (prior) Object.defineProperty(globalThis,"localStorage",prior);
    else Reflect.deleteProperty(globalThis,"localStorage");
    dom.window.close();
  });

  const calls: {path:string;body:unknown}[] = [];
  const signal = new AbortController().signal;
  ctx.mock.method(globalThis,"fetch",async (path: string, init: RequestInit) => {
    assert.equal(init.cache,"no-store");
    calls.push({path,body:JSON.parse(String(init.body))});
    if (calls.length === 1) throw Error("Connection lost after commit");
    return Response.json({kind:"receipt",response:{ok:true}});
  });

  await assert.rejects(submitWebScopedAnswer(selection,42,"original grant","穩定","new_recognize",signal),
    /Connection lost after commit/);
  assert.equal(localStorage.length,1);
  await resumeWebScopedAnswers({...selection,subject:"different owner"},signal);
  await resumeWebScopedAnswers({...selection,revision:"different revision"},signal);
  assert.equal(calls.length,1);
  await resumeWebScopedAnswers(selection,signal);
  assert.deepEqual(calls.map(call => call.path),["/api/study/scoped-answer","/api/study/scoped-answer/recover"]);
  assert.deepEqual(calls[0].body,calls[1].body);
  assert.equal(localStorage.length,0);
});
