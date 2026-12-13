import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import FavoriteButton from "@/components/FavoriteButton";
import PronunciationButton from "@/components/PronunciationButton";
import { WordTile, scoreTier } from "@/components/tuji/ui";
import { getCategoriesFromDb } from "@/lib/categories-db";
import { getCurrentUserId } from "@/lib/current-user";
import { getLearningWord } from "@/lib/data";
import { getWebAtlasCategories,getWebAtlasSelection,getWebAtlasWord } from "@/lib/web-atlas-scope";
import { effectiveAtlasSettings } from "@/lib/atlas-request";
import { applyDecay } from "@/lib/mastery";
import { getMasteryRow, getSettings } from "@/lib/users-db";
import { DEFAULT_SETTINGS } from "@/lib/settings";
import { t } from "@/lib/i18n";
import MarkLearned from "./MarkLearned";
import { PERSONAL_FEATURES_ENABLED } from "@/lib/features";
import EventTracker from "@/components/EventTracker";
import DefinitionTabs from "./DefinitionTabs";

// Dynamic so the page can render in the signed-in user's language + show their
// mastery. (It already read cookies for mastery, so it wasn't statically cached.)
export const dynamic = "force-dynamic";

// Highlight occurrences of `term` inside a sentence with a yellow chip.
function highlight(sentence: string, term: string) {
  if (!term) return sentence;
  const parts = sentence.split(new RegExp(`(${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "gi"));
  return parts.map((p, i) =>
    p.toLowerCase() === term.toLowerCase() ? (
      <span key={i} className="rounded bg-tuji-yellow px-1.5 font-extrabold text-tuji-ink">
        {p}
      </span>
    ) : (
      <span key={i}>{p}</span>
    ),
  );
}

function learningSentence(
  example: { target?: string; en: string },
  targetLanguage?: "en" | "ja",
): string {
  return example.target ?? (targetLanguage === "ja" ? "" : example.en);
}

// One URL per word serves searches in both languages ("電鍋 日文" and
// "電鍋 英文"), so the title and description name the Japanese and English
// headwords whatever the visitor's own learning direction is.
export async function generateMetadata(props: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await props.params;
  const [en, ja] = await Promise.all([
    getLearningWord(id, "zh-Hant", "zh-en"),
    getLearningWord(id, "zh-Hant", "zh-ja"),
  ]);
  if (!en) return {};
  const zh = en.chinese;
  const jaLabel = ja ? (ja.reading && ja.reading !== ja.word ? `${ja.word}（${ja.reading}）` : ja.word) : "";
  const title = ja
    ? `${zh} 日文、英文怎麼說？${jaLabel}・${en.word} · Tuji`
    : `${zh} 英文怎麼說？${en.word} · Tuji`;
  const jaExample = ja?.examples.find((e) => e.target)?.target;
  const description = [
    ja ? `「${zh}」的日文是「${jaLabel}」，英文是「${en.word}」。` : `「${zh}」的英文是「${en.word}」。`,
    "附圖片、真人發音與例句",
    jaExample ? `：${jaExample}` : "。",
  ].join("");
  const canonical = `/word/${encodeURIComponent(id)}`;
  return {
    title,
    description,
    alternates: { canonical },
    openGraph: {
      type: "article",
      siteName: "Tuji",
      locale: "zh_TW",
      url: canonical,
      title,
      description,
      images: en.imageUrl ? [{ url: en.imageUrl, alt: `${zh} ${en.word}` }] : undefined,
    },
  };
}

export default async function WordDetailPage(props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const userId = await getCurrentUserId();
  const selection = userId ? await getWebAtlasSelection() : null;
  const settings = effectiveAtlasSettings(userId ? await getSettings(userId) : DEFAULT_SETTINGS,selection);
  const lang = settings.uiLang;
  const tr = (key: string, vars?: Record<string, string | number>) => t(lang, key, vars);

  // The same word in the language the reader is NOT studying, shown as a
  // compact panel so every page teaches both 日文 and 英文.
  const counterpartDirection = settings.learningDirection === "zh-ja" ? "zh-en" : "zh-ja";
  const [w, counterpart, cats] = await Promise.all([
    selection ? getWebAtlasWord(params.id,lang,selection) : getLearningWord(params.id, lang, settings.learningDirection),
    selection ? getWebAtlasWord(params.id,lang,selection,counterpartDirection) : getLearningWord(params.id, lang, counterpartDirection),
    selection ? getWebAtlasCategories(lang,selection).then(result=>result.categories) : getCategoriesFromDb(lang, settings.learningDirection),
  ]);
  if (!w) notFound();
  const wordLanguage = w.targetLanguage ?? (settings.learningDirection === "zh-ja" ? "ja" : "en");
  const cat = cats.find((c) => c.id === w.category);
  const counterpartExamples = (counterpart?.examples ?? [])
    .map((ex) => ({ sentence: learningSentence(ex, counterpart?.targetLanguage), zh: ex.zh }))
    .filter((ex) => ex.sentence)
    .slice(0, 2);

  // After localization, `definitions` carries only the chosen language. The
  // "other languages" panel below is reserved for definitions in OTHER
  // languages (e.g. ja shown when the user is viewing zh), which we don't
  // surface in this single-lang display path — keep it empty for now.
  const zhDefs = w.definitions;
  const otherDefs: typeof w.definitions = [];
  const headlineZh = zhDefs.length > 0 ? zhDefs.map((d) => d.definition).join("；") : w.chinese;

  let mastery: number | null = null;
  if (userId) {
    const row = await getMasteryRow(
      userId,
      w.id,
      settings.learningDirection === "zh-ja" ? "ja" : "en",
    );
    if (row) {
      mastery = applyDecay(row.mastery, row.last_reviewed_at ? new Date(row.last_reviewed_at) : null);
    }
  }
  const tier = mastery !== null ? scoreTier(mastery) : null;

  const tabs: { key: string; label: string; content: React.ReactNode }[] = [];
  if (w.chineseDefinition || w.targetDefinition) {
    tabs.push({
      key: "definitions",
      label: tr("word.tabDefinitions"),
      content: (
        <>
          {w.targetLanguage === "ja" && w.targetDefinition && (
            <div>
              <div className="mb-1 text-[11px] font-extrabold uppercase tracking-[0.12em] text-tuji-ink3">
                日本語
              </div>
              <div className="text-[14px] leading-relaxed text-tuji-ink">{w.targetDefinition}</div>
            </div>
          )}
          {w.chineseDefinition && (
            <div className={w.targetDefinition ? "mt-3" : ""}>
              <div className="mb-1 text-[11px] font-extrabold uppercase tracking-[0.12em] text-tuji-ink3">
                {tr("word.definitionLocal")}
              </div>
              <div className="text-[14px] leading-relaxed text-tuji-ink">{w.chineseDefinition}</div>
            </div>
          )}
          {w.targetLanguage !== "ja" && w.targetDefinition && (
            <div className={w.chineseDefinition ? "mt-3" : ""}>
              <div className="mb-1 text-[11px] font-extrabold uppercase tracking-[0.12em] text-tuji-ink3">
                {tr("word.definitionEnglish")}
              </div>
              <div className="text-[14px] leading-relaxed text-tuji-ink2">{w.targetDefinition}</div>
            </div>
          )}
        </>
      ),
    });
  }
  if (w.forms && w.forms.length > 0) {
    tabs.push({
      key: "forms",
      label: tr("word.forms"),
      content: (
        <div className="flex flex-wrap gap-2">
          {w.forms.map((f, i) => (
            <span key={i} className="rounded-full bg-tuji-bg px-3 py-1.5 text-xs text-tuji-ink2">
              <span className="font-bold text-tuji-ink3">{f.label}</span>
              <span className="mx-1 text-tuji-ink4">·</span>
              <span className="font-extrabold text-tuji-ink">{f.value}</span>
            </span>
          ))}
        </div>
      ),
    });
  }
  if (w.etymology) {
    tabs.push({
      key: "etymology",
      label: tr("word.etymology"),
      content: <div className="text-[14px] leading-relaxed text-tuji-ink2">{w.etymology}</div>,
    });
  }

  return (
    <div className="mx-auto max-w-6xl px-5 py-6 sm:px-7">
      <MarkLearned id={w.id} signedIn={userId !== null} />
      <EventTracker wordId={w.id} category={w.category} />

      {/* Mastery progress bar */}
      {PERSONAL_FEATURES_ENABLED && <div className="mb-4">
        <div className="mb-1 flex items-center justify-between text-[11px] font-extrabold uppercase tracking-[0.16em] text-tuji-ink3">
          <span>{tr("word.mastery")}</span>
          <span>{mastery !== null ? `${Math.round(mastery)}%` : tr("word.noRecord")}</span>
        </div>
        <div className="h-2 w-full overflow-hidden rounded-full bg-tuji-bg">
          {mastery !== null && tier && (
            <div
              className="h-full rounded-full transition-all"
              style={{ width: `${Math.max(2, Math.round(mastery))}%`, backgroundColor: tier.color }}
            />
          )}
        </div>
      </div>}

      {/* Breadcrumb + actions */}
      <div className="mb-4 flex flex-wrap items-center gap-2 text-xs font-bold text-tuji-ink3">
        <Link href="/cards" className="hover:text-tuji-ink">
          {tr("nav.cards")}
        </Link>
        <span>›</span>
        {cat && (
          <>
            <Link href={`/category/${cat.id}`} className="hover:text-tuji-ink">
              {cat.nameZh}
            </Link>
            <span>›</span>
          </>
        )}
        <span className="font-extrabold text-tuji-ink">{w.word}</span>
        <div className="ml-auto flex items-center gap-2">
          <FavoriteButton id={w.id} size="md" />
        </div>
      </div>

      <div className="grid gap-5 lg:grid-cols-[1.4fr_1fr]">
        {/* Left column */}
        <div className="flex flex-col gap-4">
          <div className="relative rounded-[28px] bg-white p-4 shadow-cardHover">
            {cat && (
              <span className="absolute right-6 top-6 z-10 rounded-full bg-tuji-tealS px-3 py-1.5 text-[11px] font-extrabold tracking-[0.08em] text-tuji-teal">
                {cat.name.toUpperCase()} · {cat.nameZh}
              </span>
            )}
            <WordTile imageUrl={w.imageUrl} word={w.word} height={300} rounded={20} />
            <div className="flex items-end justify-between px-1.5 pt-4">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h1 className="font-display text-4xl font-extrabold leading-none tracking-tight text-tuji-ink sm:text-5xl">
                    {w.word}
                  </h1>
                  {w.cefrLevel && (
                    <span className="rounded-md border border-tuji-ink/10 bg-tuji-bg px-1.5 py-0.5 text-xs font-bold text-tuji-ink2">
                      {w.cefrLevel}
                    </span>
                  )}
                </div>
                <div className="mt-2 flex items-center gap-3.5">
                  <span className="font-mono text-base text-tuji-ink2">{w.pronunciation}</span>
                  <span className="text-[13px] italic text-tuji-ink3">{w.partOfSpeech}</span>
                </div>
                <div className="mt-2 text-lg font-bold text-tuji-ink">{headlineZh}</div>
                {w.alsoKnownAs && w.alsoKnownAs.length > 0 && (
                  <div className="mt-1 text-xs text-tuji-ink3">
                    {tr("word.alsoKnownAs")}：<span className="font-semibold text-tuji-ink2">{w.alsoKnownAs.join(", ")}</span>
                  </div>
                )}
              </div>
              <PronunciationButton text={w.word} audioUrls={w.audioUrls} language={wordLanguage} size="lg" />
            </div>

            {w.collocations && w.collocations.length > 0 && (
              <div className="mt-4 flex flex-wrap gap-2 px-1.5">
                {w.collocations.map((c) => (
                  <span key={c} className="rounded-full bg-tuji-tealS px-3 py-1 text-sm font-semibold text-tuji-teal">
                    {c}
                  </span>
                ))}
              </div>
            )}
            {w.tags.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5 px-1.5">
                {w.tags.map((t) => (
                  <span key={t} className="rounded-full bg-tuji-bg px-2 py-0.5 text-xs text-tuji-ink3">
                    #{t}
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Examples */}
          {w.examples.length > 0 && (
            <div>
              <div className="mb-3 text-base font-extrabold tracking-tight text-tuji-ink">
                {tr("word.examplesTitle")}
              </div>
              <div className="flex flex-col gap-2.5">
                {w.examples.map((ex, i) => {
                  const sentence = learningSentence(ex, wordLanguage);
                  return (
                  <div key={i} className="flex items-center gap-3.5 rounded-[18px] bg-white px-4 py-3.5 shadow-soft">
                    <span className="shrink-0">
                      <PronunciationButton text={sentence} audioUrls={ex.audioUrls} language={wordLanguage} size="sm" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="text-[15px] font-semibold leading-relaxed text-tuji-ink">
                        {highlight(sentence, w.word)}
                      </div>
                      {ex.zh && <div className="mt-0.5 text-[13px] text-tuji-ink3">{ex.zh}</div>}
                    </div>
                  </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Right column: tabbed 譯義 / 詞形變化 / 來源故事 */}
        <div className="flex flex-col gap-4">
          {counterpart && (
            <section className="rounded-[22px] bg-white p-5 shadow-soft">
              <h2 className="text-[11px] font-extrabold uppercase tracking-[0.12em] text-tuji-ink3">
                {tr(counterpart.targetLanguage === "ja" ? "word.counterpartJa" : "word.counterpartEn")}
              </h2>
              <div className="mt-2 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div
                    lang={counterpart.targetLanguage}
                    className="font-display text-2xl font-extrabold tracking-tight text-tuji-ink"
                  >
                    {counterpart.word}
                  </div>
                  {counterpart.pronunciation && counterpart.pronunciation !== counterpart.word && (
                    <div lang={counterpart.targetLanguage} className="mt-1 font-mono text-sm text-tuji-ink2">
                      {counterpart.pronunciation}
                    </div>
                  )}
                </div>
                <PronunciationButton
                  text={counterpart.word}
                  audioUrls={counterpart.audioUrls}
                  language={counterpart.targetLanguage}
                  size="md"
                />
              </div>
              {counterpartExamples.length > 0 && (
                <ul className="mt-4 flex flex-col gap-2 border-t border-black/5 pt-3">
                  {counterpartExamples.map((ex, i) => (
                    <li key={i}>
                      <div lang={counterpart.targetLanguage} className="text-[14px] font-semibold leading-relaxed text-tuji-ink">
                        {ex.sentence}
                      </div>
                      {ex.zh && <div className="mt-0.5 text-[13px] text-tuji-ink3">{ex.zh}</div>}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
          <DefinitionTabs tabs={tabs} />
        </div>
      </div>

      {/* Other-language definitions */}
      {otherDefs.length > 0 && (
        <section className="mt-8">
          <h2 className="mb-3 text-base font-extrabold tracking-tight text-tuji-ink">{tr("word.otherDefs")}</h2>
          <ul className="flex flex-col gap-2">
            {otherDefs.map((d, i) => (
              <li key={`${d.language}-${i}`} className="flex items-baseline gap-3 rounded-[14px] bg-white px-4 py-3 shadow-soft">
                <span className="w-10 shrink-0 text-xs font-extrabold uppercase tracking-wider text-tuji-ink3">
                  {d.language}
                </span>
                <span className="text-tuji-ink">{d.definition}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
