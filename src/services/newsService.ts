import type { NewsArticle, NewsArticlesPayload } from '../types/news.ts';
import { validateHttpUrl } from '../utils/rssParser.ts';

export interface FetchRssResult {
  payload: NewsArticlesPayload;
  disabled?: boolean;
}

function sanitizePayload(data: Partial<NewsArticlesPayload>): NewsArticlesPayload {
  const articles = Array.isArray(data.articles) ? data.articles : [];
  return {
    feedUrl: data.feedUrl || '',
    feedName: data.feedName || 'Air Quality & Science News',
    feedWebsiteUrl: validateHttpUrl(data.feedWebsiteUrl || '')?.toString() || '',
    fetchedAtIso: data.fetchedAtIso || new Date().toISOString(),
    articleCount: articles.length,
    historyCount: typeof data.historyCount === 'number' ? data.historyCount : articles.length,
    sourceMode: data.sourceMode === 'static-json' ? 'static-json' : 'live-rss',
    feedStats: Array.isArray(data.feedStats) ? data.feedStats : undefined,
    articles,
  };
}

export async function fetchRssArticles(signal?: AbortSignal): Promise<FetchRssResult> {
  let response: Response;
  try {
    response = await fetch('/api/rss', { signal });
  } catch (err) {
    if (signal?.aborted) throw err;
    return await fetchStaticFallbackJson(signal);
  }

  // Static host fallback (e.g., GitHub Pages where /api/rss backend is absent)
  const contentType = response.headers.get('content-type') || '';
  if (response.status === 404 || (response.ok && !contentType.includes('application/json'))) {
    return await fetchStaticFallbackJson(signal);
  }

  const body = (await response.json()) as Partial<NewsArticlesPayload> & {
    error?: string;
    disabled?: boolean;
  };

  if (!response.ok) {
    throw new Error(body.error || 'Unable to load news right now.');
  }

  return {
    disabled: body.disabled,
    payload: sanitizePayload(body),
  };
}

async function fetchStaticFallbackJson(signal?: AbortSignal): Promise<FetchRssResult> {
  const staticRes = await fetch('./data/news-articles.json', { signal });
  if (!staticRes.ok) {
    throw new Error('Unable to load news articles right now.');
  }
  const data = (await staticRes.json()) as Partial<NewsArticlesPayload>;
  return {
    payload: sanitizePayload({
      ...data,
      sourceMode: 'static-json',
    }),
  };
}

export async function requestSimplifyArticle(
  articleId: string,
  signal?: AbortSignal
): Promise<NewsArticle> {
  const response = await fetch('/api/news/simplify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ articleId }),
    signal,
  });

  const contentType = response.headers.get('content-type') || '';
  if (response.status === 404 || !contentType.includes('application/json')) {
    throw new Error('Reading-level explanations will be available after the next scheduled news update.');
  }

  const data = (await response.json()) as { article?: NewsArticle; error?: string };
  if (!response.ok || !data.article) {
    throw new Error(data.error || 'Unable to simplify this article right now.');
  }

  return data.article;
}
