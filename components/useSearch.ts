"use client";

import { useEffect, useRef, useState } from "react";
import type { CardWord } from "@/types";
import { useAtlasSelection,useSettings } from "./SettingsProvider";
import { atlasRequestPath,atlasResponseMatches } from "@/lib/atlas-request";

export interface SearchState {
  results: CardWord[];
  loading: boolean;
  source: "idle" | "cache" | "server" | "error";
}

// Process-wide LRU-ish cache (cap to avoid unbounded growth on long sessions).
const CACHE_MAX = 64;
const cache = new Map<string, CardWord[]>();

function readCache(key: string): CardWord[] | undefined {
  const v = cache.get(key);
  if (!v) return undefined;
  // Touch — re-insert to keep this entry "recent" in iteration order.
  cache.delete(key);
  cache.set(key, v);
  return v;
}

function writeCache(key: string, results: CardWord[]): void {
  cache.delete(key);
  cache.set(key, results);
  if (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

export function useSearch(
  query: string,
  options: { debounceMs?: number; limit?: number } = {},
): SearchState {
  const { debounceMs = 300, limit = 50 } = options;
  // Search results are scoped to the learning direction, so it belongs in the
  // request *and* in the cache key. Neither carried it: switching 學習語言 and
  // repeating a search was answered out of this map with the other language's
  // rows, and the request left the scope for the server to guess from settings
  // it may not have received yet.
  const { uiLang, learningDirection } = useSettings();
  const scope = useAtlasSelection();
  const contextKey = scope ? `${scope.subject}/${scope.revision}/${uiLang}` : `public/${learningDirection}/${uiLang}`;
  const [state, setState] = useState<SearchState>({
    results: [],
    loading: false,
    source: "idle",
  });
  // Bump on each effect run so stale fetches can short-circuit.
  const reqId = useRef(0);
  const [resultContext,setResultContext] = useState(contextKey);

  useEffect(() => {
    const q = query.trim();
    const id = ++reqId.current;
    setResultContext(contextKey);
    if (!q) {
      setState({ results: [], loading: false, source: "idle" });
      return;
    }

    const cacheKey = `${q}|${limit}|${uiLang}|${learningDirection}`;
    const cached = scope ? undefined : readCache(cacheKey);
    if (cached) {
      setState({ results: cached, loading: false, source: "cache" });
      return;
    }

    setState({results:[], loading:true, source:"idle"});
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const url = atlasRequestPath(
          `/api/search?q=${encodeURIComponent(q)}&limit=${limit}` +
            `&lang=${encodeURIComponent(uiLang)}` +
            `&learning=${encodeURIComponent(learningDirection)}`,
          scope,uiLang,
        );
        const res = await fetch(url,{signal:controller.signal,...(scope ? {cache:"no-store" as const} : {})});
        if (id !== reqId.current) return;
        if (!res.ok) throw new Error(`search ${res.status}`);
        const json = (await res.json()) as { results: CardWord[] };
        if (id !== reqId.current) return;
        if(!atlasResponseMatches(json,scope) || !Array.isArray(json.results)) throw Error("Search scope changed");
        if(!scope)writeCache(cacheKey, json.results);
        setState({
          results: json.results,
          loading: false,
          source: "server",
        });
      } catch (err) {
        if (id !== reqId.current) return;
        if ((err as { name?: string }).name === "AbortError") return;
        console.warn("[useSearch] fetch failed", err);
        setState({ results: [], loading: false, source: "error" });
      }
    }, debounceMs);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
    // A direction switch re-runs the search rather than leaving the previous
    // language's rows on screen.
  }, [query, debounceMs, limit, uiLang, learningDirection,scope,contextKey]);

  return contextKey === resultContext ? state : {results:[],loading:!!query.trim(),source:"idle"};
}
