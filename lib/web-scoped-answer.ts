import type { AtlasBrowserSelection } from "./atlas-request";
import type { Rating } from "./srs";

type Answer = {
  answerId: string;
  grant: string;
  rating: Rating;
  activity: "mcq" | "new_recognize";
};

function prefix(selection: AtlasBrowserSelection) {
  return `tuji:scoped-answer:${selection.subject}:${selection.revision}:`;
}

function post(path: string, body: Answer, signal: AbortSignal) {
  return fetch(`/api/study/scoped-answer${path}`, {
    method: "POST",
    cache: "no-store",
    headers: {"content-type":"application/json"},
    body: JSON.stringify(body),
    signal,
  });
}

function saved(value: unknown): value is {ok:true} {
  return !!value && typeof value === "object" && "ok" in value && value.ok === true;
}

function clear(key: string, answer: Answer) {
  if (localStorage.getItem(key) === JSON.stringify(answer)) localStorage.removeItem(key);
}

async function commit(key: string, answer: Answer, retry: boolean, signal: AbortSignal) {
  let current = answer;
  if (retry) {
    // Recovery checks for a receipt first and otherwise revalidates the
    // original grant against the current session, content and progress.
    const response = await post("/recover",answer,signal);
    const result = await response.json();
    if (response.ok && result.kind === "receipt" && saved(result.response)) {
      clear(key,answer);
      return answer.rating;
    }
    if (response.status === 409 && result.kind === "needs_review") clear(key,answer);
    if (!response.ok || result.kind !== "grant" || typeof result.grant !== "string") {
      throw Error("Answer recovery unavailable");
    }
    current = {...answer,grant:result.grant};
  }
  const response = await post("",current,signal);
  if (!response.ok || !saved(await response.json())) throw Error("Answer receipt unavailable");
  clear(key,answer);
  return answer.rating;
}

function withAnswerLock<T>(key: string, signal: AbortSignal, apply: () => Promise<T>) {
  return navigator.locks ? navigator.locks.request(key,{signal},apply) : apply();
}

export async function submitWebScopedAnswer(
  selection: AtlasBrowserSelection, cardId: number, grant: string, rating: Rating,
  activity: Answer["activity"], signal: AbortSignal,
) {
  const key = prefix(selection)+cardId;
  return withAnswerLock(key,signal,async () => {
    const pending = localStorage.getItem(key);
    if (pending) return commit(key,JSON.parse(pending),true,signal);
    const answer: Answer = {answerId:crypto.randomUUID(),grant,rating,activity};
    localStorage.setItem(key,JSON.stringify(answer));
    return commit(key,answer,false,signal);
  });
}

export async function resumeWebScopedAnswers(selection: AtlasBrowserSelection, signal: AbortSignal) {
  const keyPrefix = prefix(selection);
  const keys = Object.keys(localStorage).filter(key => key.startsWith(keyPrefix));
  for (const key of keys) {
    if (signal.aborted) break;
    await withAnswerLock(key,signal,async () => {
      const pending = localStorage.getItem(key);
      if (pending) await commit(key,JSON.parse(pending),true,signal);
    }).catch(() => {});
  }
}
