import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express from 'express';
import type {
  FeedRunStat,
  FeedSourceConfig,
  NewsArticle,
  NewsArticlesPayload,
  NewsBotConfig,
} from './src/types/news.ts';
import {
  computeContentHash,
  findMatchingExistingArticle,
  isArticleRelevant,
  parseRssFeed,
  validateHttpUrl,
} from './src/utils/rssParser.ts';
import {
  isGeminiConfigured,
  simplifyArticleWithGemini,
  summarizeArticlesWithCache,
} from './server/geminiSummarizer.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONFIG_PATH = path.resolve(__dirname, 'src', 'config', 'newsBotConfig.json');
const STATIC_ARTICLES_PATH = path.resolve(__dirname, 'public', 'data', 'news-articles.json');
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB cap
const FETCH_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MANUAL_COOLDOWN_MS = 30 * 1000; // 30 seconds cooldown to avoid upstream 429 rate limits

interface CachedRssEntry {
  cachedAt: number;
  payload: NewsArticlesPayload;
}

const rssCache = new Map<string, CachedRssEntry>();
const inflightFetches = new Map<string, Promise<NewsArticlesPayload>>();

function readNewsBotConfig(): NewsBotConfig {
  const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
  return JSON.parse(raw) as NewsBotConfig;
}

function getConfiguredFeeds(config: NewsBotConfig): FeedSourceConfig[] {
  if (Array.isArray(config.feeds) && config.feeds.length > 0) {
    return config.feeds;
  }
  return [
    {
      id: 'default-feed',
      name: config.feedName || 'Air Quality News',
      format: 'rss',
      topic: 'Air Quality',
      websiteUrl: config.feedWebsiteUrl || '',
      url: config.rssFeedUrl,
      maxItemsPerFeed: config.maxArticles || 10,
      requireRelevanceFilter: false,
    },
  ];
}

function parseTimestampMs(raw?: string): number {
  if (!raw) return 0;
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function sortArticlesNewestFirst(articles: NewsArticle[]): NewsArticle[] {
  return [...articles].sort((a, b) => {
    const timeDiff = parseTimestampMs(b.pubDate) - parseTimestampMs(a.pubDate);
    if (timeDiff !== 0) return timeDiff;
    return parseTimestampMs(b.collectedAtIso) - parseTimestampMs(a.collectedAtIso);
  });
}

function hasCompleteReadingLevels(article: NewsArticle): boolean {
  const rl = article.readingLevels;
  return Boolean(
    article.readingLevelsSource === 'gemini' &&
      rl &&
      typeof rl.simple === 'string' &&
      rl.simple.trim().length > 0 &&
      typeof rl.intermediate === 'string' &&
      rl.intermediate.trim().length > 0 &&
      typeof rl.advanced === 'string' &&
      rl.advanced.trim().length > 0
  );
}

function readStaticSnapshot(): NewsArticlesPayload | null {
  try {
    if (!fs.existsSync(STATIC_ARTICLES_PATH)) return null;
    const raw = fs.readFileSync(STATIC_ARTICLES_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as NewsArticlesPayload;
    if (!Array.isArray(parsed.articles)) return null;
    return {
      ...parsed,
      historyCount: parsed.articles.length,
      sourceMode: 'static-json',
    };
  } catch {
    return null;
  }
}

function writeStaticSnapshot(payload: NewsArticlesPayload): void {
  try {
    fs.mkdirSync(path.dirname(STATIC_ARTICLES_PATH), { recursive: true });
    const tempPath = `${STATIC_ARTICLES_PATH}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(payload, null, 2) + '\n', 'utf-8');
    fs.renameSync(tempPath, STATIC_ARTICLES_PATH);
  } catch (err) {
    console.warn('[NewsBot] Could not persist news-articles.json snapshot:', err);
  }
}

function collectHistoryArticles(cacheKey: string): NewsArticle[] {
  const cached = rssCache.get(cacheKey);
  const snapshot = readStaticSnapshot();
  const merged: NewsArticle[] = [];

  const addIfUnique = (list?: NewsArticle[]) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item || !item.title || !item.link) continue;
      if (!findMatchingExistingArticle(item, merged)) {
        merged.push({
          ...item,
          contentHash: item.contentHash || computeContentHash(item),
        });
      }
    }
  };

  addIfUnique(cached?.payload?.articles);
  addIfUnique(snapshot?.articles);
  return merged;
}

function isPrivateIpAddress(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((p) => !Number.isFinite(p))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast/reserved
    return false;
  }
  if (version === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // unique local
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) {
      return true; // link-local
    }
    if (lower.startsWith('::ffff:')) {
      return isPrivateIpAddress(lower.slice(7));
    }
    return false;
  }
  return true;
}

async function assertSafeExternalUrl(rawUrl: string): Promise<URL> {
  const parsed = validateHttpUrl(rawUrl);
  if (!parsed) {
    throw new Error('Invalid RSS/Atom feed URL. Please provide a valid http:// or https:// URL.');
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error('Blocked unsafe host address.');
  }

  if (net.isIP(host)) {
    if (isPrivateIpAddress(host)) {
      throw new Error('Blocked private or loopback IP address.');
    }
    return parsed;
  }

  const records = await dns.lookup(host, { all: true });
  if (!records.length) {
    throw new Error(`Could not resolve feed host: ${host}`);
  }
  for (const record of records) {
    if (isPrivateIpAddress(record.address)) {
      throw new Error('Blocked feed host resolving to a private or loopback address.');
    }
  }
  return parsed;
}

async function readTextWithLimit(response: Response, maxBytes: number): Promise<string> {
  const contentLength = response.headers.get('content-length');
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new Error('Feed response exceeds maximum allowed size (2 MB).');
  }
  if (!response.body) {
    return await response.text();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error('Feed response exceeds maximum allowed size (2 MB).');
      }
      chunks.push(value);
    }
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(combined);
}

class UpstreamHttpError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function fetchRssXmlSafely(initialUrl: string): Promise<{ xml: string; finalUrl: string }> {
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const safeUrl = await assertSafeExternalUrl(currentUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    try {
      const response = await fetch(safeUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.1',
          'User-Agent': 'VayuScopeIndia-NewsBot/2.0',
        },
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) {
          throw new Error('Feed returned a redirect without a Location header.');
        }
        currentUrl = new URL(location, safeUrl).toString();
        continue;
      }

      if (!response.ok) {
        throw new UpstreamHttpError(
          `Feed returned HTTP ${response.status} (${response.statusText || 'Error'}).`,
          response.status
        );
      }

      const xml = await readTextWithLimit(response, MAX_RESPONSE_BYTES);
      return { xml, finalUrl: safeUrl.toString() };
    } finally {
      clearTimeout(timer);
    }
  }

  throw new Error('Feed exceeded maximum redirect limit.');
}

async function fetchAndMergeAllFeeds(config: NewsBotConfig): Promise<NewsArticlesPayload> {
  const cacheKey = '__multi_feed__';
  const existingInflight = inflightFetches.get(cacheKey);
  if (existingInflight) {
    return existingInflight;
  }

  const fetchPromise = (async () => {
    const feeds = getConfiguredFeeds(config);
    const maxHistory = Math.min(Math.max(10, config.maxHistoryArticles || 60), 120);
    const keywords = Array.isArray(config.relevanceKeywords) ? config.relevanceKeywords : [];
    const nowIso = new Date().toISOString();

    const existingHistory = collectHistoryArticles(cacheKey);
    const workingHistory: NewsArticle[] = [...existingHistory];
    const candidatesToProcess: NewsArticle[] = [];
    const feedStats: FeedRunStat[] = [];
    let succeededFeeds = 0;

    for (const feed of feeds) {
      const stat: FeedRunStat = {
        feedId: feed.id,
        name: feed.name,
        format: feed.format,
        fetched: 0,
        added: 0,
        duplicatesSkipped: 0,
        status: 'ok',
      };

      try {
        const { xml, finalUrl } = await fetchRssXmlSafely(feed.url);
        const parsed = parseRssFeed(xml, finalUrl, feed.maxItemsPerFeed || 4, {
          id: feed.id,
          name: feed.name,
          topic: feed.topic,
        });
        stat.format = parsed.format;
        stat.fetched = parsed.articles.length;
        succeededFeeds++;

        for (const item of parsed.articles) {
          if (feed.requireRelevanceFilter && !isArticleRelevant(item, keywords)) {
            continue;
          }

          const currentHash = item.contentHash || computeContentHash(item);
          const candidate: NewsArticle = {
            ...item,
            contentHash: currentHash,
            lastSeenAtIso: nowIso,
          };

          const existingMatch = findMatchingExistingArticle(candidate, workingHistory);
          if (existingMatch) {
            const sameContent = !existingMatch.contentHash || existingMatch.contentHash === currentHash;
            const hasFullAi = existingMatch.summarySource === 'gemini' && hasCompleteReadingLevels(existingMatch);

            if (sameContent && hasFullAi) {
              existingMatch.lastSeenAtIso = nowIso;
              stat.duplicatesSkipped++;
              continue;
            }

            // Content updated or missing Gemini summary/reading levels: queue for update without duplicating
            if (!findMatchingExistingArticle(candidate, candidatesToProcess)) {
              candidatesToProcess.push({
                ...existingMatch,
                ...candidate,
                id: existingMatch.id || candidate.id,
                collectedAtIso: existingMatch.collectedAtIso || candidate.collectedAtIso,
                summary: sameContent ? existingMatch.summary : undefined,
                summarySource: sameContent ? existingMatch.summarySource : undefined,
                readingLevels: sameContent ? existingMatch.readingLevels : undefined,
                readingLevelsSource: sameContent ? existingMatch.readingLevelsSource : undefined,
              });
              stat.duplicatesSkipped++;
            }
          } else if (!findMatchingExistingArticle(candidate, candidatesToProcess)) {
            candidatesToProcess.push(candidate);
            workingHistory.push(candidate);
            stat.added++;
          } else {
            stat.duplicatesSkipped++;
          }
        }
      } catch (err) {
        stat.status = 'error';
        stat.error =
          err instanceof Error
            ? err.name === 'AbortError'
              ? 'Request timed out.'
              : err.message
            : 'Unable to read feed.';
        console.warn(`[NewsBot] Feed "${feed.name}" failed gracefully: ${stat.error}`);
      }

      feedStats.push(stat);
    }

    // Also pick up any previously stored history entries missing Gemini summary/reading levels (bounded per run)
    if (isGeminiConfigured()) {
      let backfillBudget = 4;
      for (const existing of existingHistory) {
        if (backfillBudget <= 0) break;
        const needsAi = existing.summarySource !== 'gemini' || !hasCompleteReadingLevels(existing);
        if (needsAi && !findMatchingExistingArticle(existing, candidatesToProcess)) {
          candidatesToProcess.push(existing);
          backfillBudget--;
        }
      }
    }

    // If every single feed failed and we already have history, return snapshot gracefully
    if (succeededFeeds === 0 && existingHistory.length > 0) {
      const fallbackPayload: NewsArticlesPayload = {
        feedUrl: config.rssFeedUrl,
        feedName: config.feedName,
        feedWebsiteUrl: config.feedWebsiteUrl,
        fetchedAtIso: nowIso,
        articleCount: existingHistory.length,
        historyCount: existingHistory.length,
        sourceMode: 'static-json',
        feedStats,
        articles: sortArticlesNewestFirst(existingHistory).slice(0, maxHistory),
      };
      rssCache.set(cacheKey, { cachedAt: Date.now(), payload: fallbackPayload });
      return fallbackPayload;
    }

    const maxCallsPerRun = Math.min(Math.max(1, config.maxGeminiCallsPerRun || 6), 20);
    const summaryResult = await summarizeArticlesWithCache(candidatesToProcess, existingHistory, maxCallsPerRun);

    // Merge processed articles back into persistent history without duplicates
    const mergedHistory: NewsArticle[] = [];
    for (const updated of summaryResult.articles) {
      if (!findMatchingExistingArticle(updated, mergedHistory)) {
        mergedHistory.push(updated);
      }
    }
    for (const oldArticle of existingHistory) {
      if (!findMatchingExistingArticle(oldArticle, mergedHistory)) {
        mergedHistory.push(oldArticle);
      }
    }

    const sortedHistory = sortArticlesNewestFirst(mergedHistory).slice(0, maxHistory);
    const payload: NewsArticlesPayload = {
      feedUrl: config.rssFeedUrl,
      feedName: config.feedName,
      feedWebsiteUrl: config.feedWebsiteUrl,
      fetchedAtIso: nowIso,
      articleCount: sortedHistory.length,
      historyCount: sortedHistory.length,
      sourceMode: succeededFeeds > 0 ? 'live-rss' : 'static-json',
      feedStats,
      articles: sortedHistory,
    };

    rssCache.set(cacheKey, { cachedAt: Date.now(), payload });
    if (sortedHistory.length > 0) {
      writeStaticSnapshot(payload);
    }

    console.info(
      `[NewsBot] Multi-feed sync: ${succeededFeeds}/${feeds.length} feeds OK, ${sortedHistory.length} total saved (Gemini new: ${summaryResult.newlySummarizedCount}, cached: ${summaryResult.reusedCount}, fallback: ${summaryResult.fallbackCount}).`
    );
    return payload;
  })().finally(() => {
    inflightFetches.delete(cacheKey);
  });

  inflightFetches.set(cacheKey, fetchPromise);
  return fetchPromise;
}

async function createServer() {
  const app = express();
  const port = Number(process.env.PORT || 3000);
  const isProd = process.env.NODE_ENV === 'production';

  app.use(express.json({ limit: '64kb' }));

  app.get('/api/rss', async (req, res) => {
    let config: NewsBotConfig;
    try {
      config = readNewsBotConfig();
    } catch (err) {
      console.error('[NewsBot] Failed to read newsBotConfig.json:', err);
      res.status(500).json({ error: 'Unable to read news bot configuration file.' });
      return;
    }

    const enabledParam = typeof req.query.enabled === 'string' ? req.query.enabled.toLowerCase() : undefined;
    const isEnabled = enabledParam !== undefined ? enabledParam === 'true' : config.newsBotEnabled;

    if (!isEnabled) {
      const emptyPayload: NewsArticlesPayload = {
        feedUrl: config.rssFeedUrl,
        feedName: config.feedName,
        feedWebsiteUrl: config.feedWebsiteUrl,
        fetchedAtIso: new Date().toISOString(),
        articleCount: 0,
        historyCount: 0,
        sourceMode: 'live-rss',
        articles: [],
      };
      res.json({ disabled: true, message: 'News bot fetching is disabled.', ...emptyPayload });
      return;
    }

    const cacheKey = '__multi_feed__';
    const isManualRefresh = req.query.refresh === 'true';
    const cached = rssCache.get(cacheKey);

    if (cached) {
      const ageMs = Date.now() - cached.cachedAt;
      const ttl = isManualRefresh ? MANUAL_COOLDOWN_MS : CACHE_TTL_MS;
      const missingGemini =
        isGeminiConfigured() &&
        cached.payload.articles.slice(0, 6).some((a) => a.summarySource !== 'gemini' || !hasCompleteReadingLevels(a));

      if (ageMs < ttl && !missingGemini) {
        res.json(cached.payload);
        return;
      }
    }

    try {
      const payload = await fetchAndMergeAllFeeds(config);
      res.json(payload);
    } catch (err) {
      const snapshot = cached?.payload || readStaticSnapshot();
      if (snapshot && snapshot.articles.length > 0) {
        res.json(snapshot);
        return;
      }
      const message = err instanceof Error ? err.message : 'Unable to retrieve news articles right now.';
      console.error(`[NewsBot] Fatal multi-feed error: ${message}`);
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/news/simplify', async (req, res) => {
    const rawArticleId = typeof req.body?.articleId === 'string' ? req.body.articleId.trim() : '';
    if (!rawArticleId || rawArticleId.length > 300) {
      res.status(400).json({ error: 'A valid stored article ID is required.' });
      return;
    }

    const cacheKey = '__multi_feed__';
    const history = collectHistoryArticles(cacheKey);
    const target = history.find((item) => item.id === rawArticleId || item.link === rawArticleId);

    if (!target) {
      res.status(404).json({ error: 'Article not found in saved news history.' });
      return;
    }

    if (target.summarySource === 'gemini' && hasCompleteReadingLevels(target)) {
      res.json({ article: target, cached: true });
      return;
    }

    if (!isGeminiConfigured()) {
      res.status(503).json({
        error: 'GEMINI_API_KEY is not configured on the server. Reading-level adaptation is temporarily unavailable.',
      });
      return;
    }

    try {
      const updated = await simplifyArticleWithGemini(target);
      const updatedHistory = history.map((item) =>
        item.id === target.id || item.link === target.link ? updated : item
      );

      let config: NewsBotConfig;
      try {
        config = readNewsBotConfig();
      } catch {
        res.json({ article: updated, cached: false });
        return;
      }

      const existingSnapshot = readStaticSnapshot();
      const payload: NewsArticlesPayload = {
        feedUrl: config.rssFeedUrl,
        feedName: config.feedName,
        feedWebsiteUrl: config.feedWebsiteUrl,
        fetchedAtIso: existingSnapshot?.fetchedAtIso || new Date().toISOString(),
        articleCount: updatedHistory.length,
        historyCount: updatedHistory.length,
        sourceMode: rssCache.get(cacheKey)?.payload.sourceMode || 'static-json',
        feedStats: existingSnapshot?.feedStats,
        articles: sortArticlesNewestFirst(updatedHistory),
      };

      rssCache.set(cacheKey, { cachedAt: Date.now(), payload });
      writeStaticSnapshot(payload);
      res.json({ article: updated, cached: false });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to simplify this article right now.';
      console.warn(`[NewsBot] Simplify failed for "${target.title}": ${message}`);
      res.status(502).json({ error: 'Unable to generate reading levels right now. Please try again shortly.' });
    }
  });

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.info(`VayuScope India server listening on http://localhost:${port}`);
  });
}

createServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
