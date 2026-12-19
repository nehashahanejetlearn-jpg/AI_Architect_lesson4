import { useEffect, useMemo, useState } from 'react';
import { fetchRssArticles, requestSimplifyArticle } from '../services/newsService.ts';
import type { NewsArticle, NewsArticlesPayload, ReadingLevel } from '../types/news.ts';
import { validateHttpUrl } from '../utils/rssParser.ts';

const INITIAL_VISIBLE_COUNT = 9;
const LOAD_MORE_STEP = 9;

const READING_LEVEL_OPTIONS: Array<{ id: ReadingLevel; label: string; caption: string }> = [
  { id: 'simple', label: 'Simple', caption: 'Level 1 · Easy words & short sentences' },
  { id: 'intermediate', label: 'Intermediate', caption: 'Level 2 · Key scientific terms explained' },
  { id: 'advanced', label: 'Advanced', caption: 'Level 3 · Detailed scientific explanation' },
];

function formatShortDate(raw: string): string {
  if (!raw) return '';
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  return parsed.toLocaleDateString('en-US', {
    month: 'numeric',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  });
}

function formatBotTimestamp(raw: string): string {
  if (!raw) return '';
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  return parsed.toLocaleString('en-US', {
    month: 'numeric',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
    timeZone: 'Asia/Kolkata',
  });
}

function resolveArticleSource(article: NewsArticle, safeArticleUrl?: string): string {
  if (article.source && article.source.trim().length > 0) {
    return article.source.trim();
  }
  if (safeArticleUrl) {
    try {
      return new URL(safeArticleUrl).hostname.replace(/^www\./i, '');
    } catch {
      return '';
    }
  }
  return '';
}

function hasReadingLevels(article: NewsArticle): boolean {
  const rl = article.readingLevels;
  return Boolean(
    rl &&
      typeof rl.simple === 'string' &&
      rl.simple.trim().length > 0 &&
      typeof rl.intermediate === 'string' &&
      rl.intermediate.trim().length > 0 &&
      typeof rl.advanced === 'string' &&
      rl.advanced.trim().length > 0
  );
}

export function NewsBotSection() {
  const [payload, setPayload] = useState<NewsArticlesPayload | null>(null);
  const [isDisabled, setIsDisabled] = useState<boolean>(false);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [hasError, setHasError] = useState<boolean>(false);

  const [selectedTopic, setSelectedTopic] = useState<string>('All');
  const [visibleCount, setVisibleCount] = useState<number>(INITIAL_VISIBLE_COUNT);

  const [expandedCards, setExpandedCards] = useState<Record<string, boolean>>({});
  const [selectedLevels, setSelectedLevels] = useState<Record<string, ReadingLevel>>({});
  const [simplifyingIds, setSimplifyingIds] = useState<Record<string, boolean>>({});
  const [simplifyErrors, setSimplifyErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    const controller = new AbortController();

    async function loadNews() {
      setIsLoading(true);
      setHasError(false);
      try {
        const result = await fetchRssArticles(controller.signal);
        if (controller.signal.aborted) return;
        setIsDisabled(Boolean(result.disabled));
        setPayload(result.payload);
      } catch {
        if (!controller.signal.aborted) {
          setHasError(true);
        }
      } finally {
        if (!controller.signal.aborted) {
          setIsLoading(false);
        }
      }
    }

    void loadNews();
    return () => controller.abort();
  }, []);

  const topics = useMemo(() => {
    if (!payload?.articles) return [];
    const seen = new Set<string>();
    for (const article of payload.articles) {
      if (article.topic && article.topic.trim()) {
        seen.add(article.topic.trim());
      }
    }
    return seen.size > 1 ? ['All', ...Array.from(seen)] : [];
  }, [payload]);

  const filteredArticles = useMemo(() => {
    if (!payload?.articles) return [];
    if (selectedTopic === 'All') return payload.articles;
    return payload.articles.filter((a) => (a.topic || '').trim() === selectedTopic);
  }, [payload, selectedTopic]);

  const displayedArticles = filteredArticles.slice(0, visibleCount);
  const hasMoreArticles = filteredArticles.length > displayedArticles.length;

  function getArticleKey(article: NewsArticle, index: number): string {
    return article.id || `${index}-${article.link}`;
  }

  async function handleToggleSimplify(article: NewsArticle, cardKey: string) {
    const currentlyExpanded = Boolean(expandedCards[cardKey]);
    if (currentlyExpanded) {
      setExpandedCards((prev) => ({ ...prev, [cardKey]: false }));
      return;
    }

    setExpandedCards((prev) => ({ ...prev, [cardKey]: true }));
    if (!selectedLevels[cardKey]) {
      setSelectedLevels((prev) => ({ ...prev, [cardKey]: 'simple' }));
    }

    if (hasReadingLevels(article)) {
      return;
    }

    const articleId = article.id || article.link;
    if (!articleId || simplifyingIds[cardKey]) return;

    setSimplifyErrors((prev) => {
      const next = { ...prev };
      delete next[cardKey];
      return next;
    });
    setSimplifyingIds((prev) => ({ ...prev, [cardKey]: true }));

    try {
      const updated = await requestSimplifyArticle(articleId);
      setPayload((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          articles: prev.articles.map((item) =>
            (item.id || item.link) === articleId ? { ...item, ...updated } : item
          ),
        };
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Unable to generate reading levels right now.';
      setSimplifyErrors((prev) => ({ ...prev, [cardKey]: message }));
    } finally {
      setSimplifyingIds((prev) => ({ ...prev, [cardKey]: false }));
    }
  }

  function handleSelectLevel(cardKey: string, level: ReadingLevel) {
    setSelectedLevels((prev) => ({ ...prev, [cardKey]: level }));
    setExpandedCards((prev) => ({ ...prev, [cardKey]: true }));
  }

  const totalSaved = payload?.historyCount ?? payload?.articles.length ?? 0;

  return (
    <section id="news" aria-labelledby="news-heading" className="scroll-mt-24">
      <div className="mb-7 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1
            id="news-heading"
            className="text-3xl sm:text-4xl font-bold tracking-tight text-slate-900 dark:text-white"
          >
            Air Quality News
          </h1>
          {payload?.fetchedAtIso && !isDisabled && (
            <p className="mt-2 text-sm text-slate-600 dark:text-slate-400 tabular-nums">
              Updated by my news bot: {formatBotTimestamp(payload.fetchedAtIso)}
              {totalSaved > 0 ? ` · ${totalSaved} articles saved` : ''}
            </p>
          )}
        </div>

        {topics.length > 0 && !isLoading && !hasError && !isDisabled && (
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter news by topic">
            {topics.map((topic) => {
              const active = selectedTopic === topic;
              return (
                <button
                  key={topic}
                  type="button"
                  onClick={() => {
                    setSelectedTopic(topic);
                    setVisibleCount(INITIAL_VISIBLE_COUNT);
                  }}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
                    active
                      ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/40'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white border border-slate-200 dark:border-slate-700/60 hover:border-slate-300 dark:hover:border-slate-600'
                  }`}
                >
                  {topic}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {isLoading && (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5" aria-busy="true" aria-label="Loading news">
          {[0, 1, 2, 3, 4, 5].map((idx) => (
            <div
              key={idx}
              className="h-56 rounded-xl bg-white dark:bg-[#1E293B] border border-slate-200 dark:border-slate-700/50 p-6 animate-pulse"
            >
              <div className="h-4 w-5/6 bg-slate-200 dark:bg-slate-700 rounded" />
              <div className="mt-2 h-4 w-2/3 bg-slate-200 dark:bg-slate-700 rounded" />
              <div className="mt-4 h-3 w-28 bg-slate-200 dark:bg-slate-700 rounded" />
              <div className="mt-4 h-3 w-full bg-slate-200 dark:bg-slate-700 rounded" />
              <div className="mt-2 h-3 w-4/5 bg-slate-200 dark:bg-slate-700 rounded" />
              <div className="mt-6 h-8 w-full bg-slate-200 dark:bg-slate-700 rounded-lg" />
            </div>
          ))}
        </div>
      )}

      {!isLoading && (hasError || isDisabled || !payload || filteredArticles.length === 0) && (
        <div className="p-8 rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-[#1E293B] text-center">
          <p className="text-sm text-slate-600 dark:text-slate-300">
            {isDisabled
              ? 'News updates are currently paused.'
              : 'No news stories are available right now.'}
          </p>
        </div>
      )}

      {!isLoading && !hasError && !isDisabled && payload && displayedArticles.length > 0 && (
        <>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
            {displayedArticles.map((article, index) => {
              const cardKey = getArticleKey(article, index);
              const safeArticleUrl = validateHttpUrl(article.link)?.toString();
              const shortDate = formatShortDate(article.pubDate);
              const sourceLabel = resolveArticleSource(article, safeArticleUrl);
              const isGeminiSummary =
                article.summarySource === 'gemini' && Boolean(article.summary && article.summary.trim());
              const bodyText = isGeminiSummary ? article.summary!.trim() : article.description;

              const isExpanded = Boolean(expandedCards[cardKey]);
              const activeLevel: ReadingLevel = selectedLevels[cardKey] || 'simple';
              const levelsReady = hasReadingLevels(article);
              const activeLevelMeta = READING_LEVEL_OPTIONS.find((opt) => opt.id === activeLevel)!;
              const levelText = levelsReady ? article.readingLevels![activeLevel] : '';
              const isSimplifying = Boolean(simplifyingIds[cardKey]);
              const simplifyError = simplifyErrors[cardKey];

              return (
                <article
                  key={cardKey}
                  className="bg-white dark:bg-[#1E293B] border border-slate-200 dark:border-slate-700/50 hover:border-sky-400/60 dark:hover:border-sky-400/50 rounded-xl p-6 flex flex-col transition-colors duration-150 shadow-sm dark:shadow-lg dark:shadow-slate-950/25"
                >
                  <h2 className="text-[17px] font-bold leading-snug text-sky-700 dark:text-sky-400">
                    {safeArticleUrl ? (
                      <a
                        href={safeArticleUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="hover:text-sky-600 dark:hover:text-sky-300 hover:underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-sky-400 rounded"
                      >
                        {article.title}
                      </a>
                    ) : (
                      article.title
                    )}
                  </h2>

                  {(shortDate || sourceLabel) && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400">
                      {shortDate && <time className="tabular-nums">{shortDate}</time>}
                      {shortDate && sourceLabel && <span aria-hidden="true">·</span>}
                      {sourceLabel && <span>{sourceLabel}</span>}
                    </div>
                  )}

                  {isGeminiSummary && (
                    <p className="mt-3 text-[11px] font-semibold tracking-wide text-sky-700 dark:text-sky-400/90">
                      Gemini AI Summary
                    </p>
                  )}

                  <p className={`${isGeminiSummary ? 'mt-1.5' : 'mt-3'} text-sm leading-relaxed text-slate-700 dark:text-slate-200/90`}>
                    {bodyText}
                  </p>

                  {isGeminiSummary && article.needsVerification && (
                    <p
                      className="mt-3 text-xs text-amber-700 dark:text-amber-400"
                      title={
                        article.verificationNotes && article.verificationNotes.length > 0
                          ? article.verificationNotes.join(' ')
                          : 'Automated checks could not confirm every detail; please review the original article.'
                      }
                    >
                      Please verify this AI-generated summary against the original article.
                    </p>
                  )}

                  {/* Reading-level selector */}
                  <div className="mt-4 pt-3.5 border-t border-slate-200/80 dark:border-slate-700/60">
                    <div
                      className="grid grid-cols-3 gap-1 p-1 rounded-lg bg-slate-100 dark:bg-[#0F172A]/70 border border-slate-200/80 dark:border-slate-700/50"
                      role="group"
                      aria-label={`Reading level for ${article.title}`}
                    >
                      {READING_LEVEL_OPTIONS.map((option) => {
                        const isSelected = isExpanded && activeLevel === option.id;
                        return (
                          <button
                            key={option.id}
                            type="button"
                            onClick={() => {
                              if (!levelsReady && !isExpanded) {
                                setSelectedLevels((prev) => ({ ...prev, [cardKey]: option.id }));
                                void handleToggleSimplify(article, cardKey);
                              } else {
                                handleSelectLevel(cardKey, option.id);
                              }
                            }}
                            className={`px-2 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                              isSelected
                                ? 'bg-white dark:bg-[#1E293B] text-sky-700 dark:text-sky-300 shadow-xs'
                                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                            }`}
                          >
                            {option.label}
                          </button>
                        );
                      })}
                    </div>

                    {isExpanded && (
                      <div className="mt-3 rounded-lg bg-slate-50 dark:bg-[#0F172A]/60 border border-slate-200/70 dark:border-slate-700/50 p-3">
                        <p className="text-[11px] font-medium text-sky-700 dark:text-sky-400">
                          {activeLevelMeta.caption}
                        </p>
                        {isSimplifying && (
                          <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
                            Adapting explanation with Gemini AI…
                          </p>
                        )}
                        {!isSimplifying && simplifyError && (
                          <p className="mt-1.5 text-xs text-amber-700 dark:text-amber-400">
                            {simplifyError}
                          </p>
                        )}
                        {!isSimplifying && !simplifyError && levelText && (
                          <p className="mt-1.5 text-xs leading-relaxed text-slate-700 dark:text-slate-200">
                            {levelText}
                          </p>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Card Actions */}
                  <div className="mt-auto pt-4 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleToggleSimplify(article, cardKey)}
                      className="flex-1 min-w-[140px] px-3 py-2 rounded-lg text-xs font-semibold text-sky-700 dark:text-sky-300 bg-sky-500/10 hover:bg-sky-500/20 border border-sky-500/30 transition-colors cursor-pointer"
                    >
                      {isExpanded ? 'Hide Simplified View' : 'Simplify Science News'}
                    </button>

                    {safeArticleUrl && (
                      <a
                        href={safeArticleUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-3 py-2 rounded-lg text-xs font-semibold text-slate-700 dark:text-slate-200 hover:text-slate-900 dark:hover:text-white border border-slate-200 dark:border-slate-700/70 hover:border-slate-300 dark:hover:border-slate-500 transition-colors whitespace-nowrap"
                      >
                        Read Original Article
                      </a>
                    )}
                  </div>
                </article>
              );
            })}
          </div>

          {hasMoreArticles && (
            <div className="mt-8 flex justify-center">
              <button
                type="button"
                onClick={() => setVisibleCount((prev) => prev + LOAD_MORE_STEP)}
                className="px-5 py-2.5 rounded-lg text-sm font-medium text-sky-700 dark:text-sky-300 bg-white dark:bg-[#1E293B] border border-slate-200 dark:border-slate-700/60 hover:border-sky-400/60 transition-colors cursor-pointer"
              >
                Show more stories ({filteredArticles.length - displayedArticles.length} remaining)
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
