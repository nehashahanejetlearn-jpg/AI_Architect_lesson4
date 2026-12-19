import type { FeedSourceConfig, NewsArticle } from '../types/news.ts';

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  hellip: '…',
};

const HEADLINE_STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'in', 'on', 'at', 'to', 'for', 'of', 'with',
  'by', 'from', 'as', 'is', 'was', 'are', 'were', 'be', 'this', 'that', 'over',
  'after', 'before', 'amid', 'says', 'said', 'report', 'news', 'update',
]);

export function validateHttpUrl(rawUrl: string): URL | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (!parsed.hostname) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function canonicalizeUrl(rawUrl: string): string {
  const parsed = validateHttpUrl(rawUrl);
  if (!parsed) return rawUrl.trim().toLowerCase();

  const trackingParams = [
    'oc',
    'utm_source',
    'utm_medium',
    'utm_campaign',
    'utm_term',
    'utm_content',
    'fbclid',
    'gclid',
    'ref',
    'source',
  ];
  for (const param of trackingParams) {
    parsed.searchParams.delete(param);
  }
  parsed.hash = '';
  const cleanHost = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const cleanPath = parsed.pathname.replace(/\/+$/, '') || '/';
  const sortedSearch = [...parsed.searchParams.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  return `${parsed.protocol}//${cleanHost}${cleanPath}${sortedSearch ? `?${sortedSearch}` : ''}`;
}

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    const lower = entity.toLowerCase();
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower) ? NAMED_ENTITIES[lower] : full;
  });
}

export function stripCdata(value: string): string {
  return value.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, '$1');
}

export function cleanXmlText(raw: string): string {
  const unwrapped = stripCdata(raw.trim());
  const firstDecode = decodeHtmlEntities(unwrapped);
  const withoutScripts = firstDecode
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ');
  const withoutTags = withoutScripts.replace(/<[^>]+>/g, ' ');
  const finalDecode = decodeHtmlEntities(withoutTags);
  return finalDecode.replace(/\s+/g, ' ').trim();
}

function extractTagContent(block: string, tagName: string): string {
  const regex = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const match = regex.exec(block);
  return match ? match[1] : '';
}

function extractAtomLink(block: string): string {
  const alternateRegex = /<link\b[^>]*\brel=["']alternate["'][^>]*\bhref=["']([^"']+)["'][^>]*\/?>/i;
  const altMatch = alternateRegex.exec(block);
  if (altMatch && altMatch[1]) return altMatch[1].trim();

  const hrefRegex = /<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\/?>/i;
  const match = hrefRegex.exec(block);
  if (match && match[1]) return match[1].trim();
  return extractTagContent(block, 'link');
}

function deriveOriginUrl(parsedUrl: URL): string {
  return `${parsedUrl.protocol}//${parsedUrl.host}/`;
}

export function extractSourceName(rawSource: string, title: string, linkUrl: URL, fallbackName?: string): string {
  const cleanedSource = cleanXmlText(rawSource);
  if (cleanedSource) return cleanedSource;

  const dashIdx = title.lastIndexOf(' - ');
  if (dashIdx > 10 && dashIdx < title.length - 2) {
    const tail = title.slice(dashIdx + 3).trim();
    if (tail.length >= 2 && tail.length <= 48) {
      return tail;
    }
  }

  if (fallbackName && fallbackName.trim().length > 0) {
    return fallbackName.trim();
  }

  return linkUrl.hostname.replace(/^www\./i, '');
}

export function normalizeHeadline(title: string): string {
  return title
    .toLowerCase()
    .replace(/\s+-\s+[^-]+$/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function normalizeArticleKey(link: string, title: string): string {
  const cleanTitle = normalizeHeadline(title);
  if (cleanTitle.length >= 16) {
    return `title:${cleanTitle}`;
  }
  return `url:${canonicalizeUrl(link)}`;
}

export function computeContentHash(article: Pick<NewsArticle, 'title' | 'description' | 'fullContent'>): string {
  // Fast deterministic FNV-1a 64-bit hex hash compatible with both browser and Node
  const text = `${normalizeHeadline(article.title)}|${(article.description || '').trim().toLowerCase()}|${(article.fullContent || '').trim().toLowerCase()}`;
  let h1 = 0xdeadbeef ^ text.length;
  let h2 = 0x41c6ce57 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}`;
}

export function getHeadlineTokens(title: string): Set<string> {
  return new Set(
    normalizeHeadline(title)
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !HEADLINE_STOP_WORDS.has(t))
  );
}

export function areHeadlinesSimilar(titleA: string, titleB: string, threshold = 0.84): boolean {
  const normA = normalizeHeadline(titleA);
  const normB = normalizeHeadline(titleB);
  if (!normA || !normB) return false;
  if (normA === normB) return true;

  const setA = getHeadlineTokens(titleA);
  const setB = getHeadlineTokens(titleB);
  if (setA.size < 4 || setB.size < 4) return false;

  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 && intersection / union >= threshold;
}

export function isArticleRelevant(
  article: Pick<NewsArticle, 'title' | 'description' | 'fullContent'>,
  keywords?: string[]
): boolean {
  if (!keywords || keywords.length === 0) return true;
  const corpus = `${article.title} ${article.description} ${article.fullContent || ''}`.toLowerCase();
  return keywords.some((kw) => corpus.includes(kw.toLowerCase()));
}

export function findMatchingExistingArticle(
  candidate: NewsArticle,
  existingList: NewsArticle[]
): NewsArticle | null {
  const candUrl = canonicalizeUrl(candidate.link);
  const candKey = candidate.id || normalizeArticleKey(candidate.link, candidate.title);

  for (const existing of existingList) {
    const existUrl = canonicalizeUrl(existing.link);
    if (candUrl && existUrl && candUrl === existUrl) {
      return existing;
    }
    const existKey = existing.id || normalizeArticleKey(existing.link, existing.title);
    if (candKey === existKey) {
      return existing;
    }
    if (areHeadlinesSimilar(candidate.title, existing.title)) {
      return existing;
    }
  }
  return null;
}

export function deduplicateArticlesBatch(articles: NewsArticle[]): NewsArticle[] {
  const unique: NewsArticle[] = [];
  for (const article of articles) {
    if (!findMatchingExistingArticle(article, unique)) {
      unique.push(article);
    }
  }
  return unique;
}

export interface ParsedRssFeed {
  feedTitle: string;
  feedWebsiteUrl: string;
  format: 'rss' | 'atom';
  articles: NewsArticle[];
}

export function parseRssFeed(
  xml: string,
  feedUrl: string,
  maxArticles = 10,
  meta?: Partial<Pick<FeedSourceConfig, 'id' | 'name' | 'topic'>>
): ParsedRssFeed {
  const cappedMax = Math.min(Math.max(1, Math.floor(maxArticles)), 30);
  const trimmedXml = xml.trim();

  const isRss = /<rss[\s>]/i.test(trimmedXml) || /<channel[\s>]/i.test(trimmedXml);
  const isAtom = /<feed[\s>]/i.test(trimmedXml);
  if (!trimmedXml || (!isRss && !isAtom)) {
    throw new Error('The URL did not return a valid RSS or Atom XML feed.');
  }

  const parsedFeedUrl = validateHttpUrl(feedUrl);
  const fallbackWebsite = parsedFeedUrl ? deriveOriginUrl(parsedFeedUrl) : '';

  const channelBlockMatch = /<channel[\s>]([\s\S]*?)<\/channel>/i.exec(trimmedXml);
  const headerSource = channelBlockMatch
    ? channelBlockMatch[1].split(/<item[\s>]/i)[0]
    : trimmedXml.split(/<entry[\s>]/i)[0];

  const feedTitle = cleanXmlText(extractTagContent(headerSource, 'title')) || meta?.name || 'News Feed';
  const rawFeedLink = cleanXmlText(stripCdata(extractAtomLink(headerSource)));
  const validFeedWebsite = validateHttpUrl(rawFeedLink)?.toString() || fallbackWebsite;

  const articles: NewsArticle[] = [];
  const nowIso = new Date().toISOString();
  const format: 'rss' | 'atom' = /<item[\s>]/i.test(trimmedXml) ? 'rss' : 'atom';

  if (format === 'rss') {
    const itemRegex = /<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi;
    let itemMatch: RegExpExecArray | null;
    while ((itemMatch = itemRegex.exec(trimmedXml)) !== null && articles.length < cappedMax) {
      const block = itemMatch[1];
      const title = cleanXmlText(extractTagContent(block, 'title'));
      const rawLink = decodeHtmlEntities(stripCdata(extractTagContent(block, 'link')).trim());
      const validLink = validateHttpUrl(rawLink);
      const rawPubDate = cleanXmlText(extractTagContent(block, 'pubDate') || extractTagContent(block, 'dc:date'));
      const rawDescription = cleanXmlText(extractTagContent(block, 'description'));
      const rawFullContent = cleanXmlText(extractTagContent(block, 'content:encoded'));
      const rawSource = extractTagContent(block, 'source');

      if (title && validLink) {
        const description = (rawDescription || rawFullContent || 'No description provided by the feed.').slice(0, 1200);
        const fullContent = rawFullContent ? rawFullContent.slice(0, 3000) : undefined;
        const candidate: NewsArticle = {
          id: normalizeArticleKey(validLink.toString(), title),
          title,
          link: validLink.toString(),
          pubDate: rawPubDate || new Date().toUTCString(),
          source: extractSourceName(rawSource, title, validLink, meta?.name || feedTitle),
          feedId: meta?.id,
          feedFormat: 'rss',
          topic: meta?.topic || 'Air Quality',
          description,
          fullContent,
          collectedAtIso: nowIso,
          lastSeenAtIso: nowIso,
        };
        candidate.contentHash = computeContentHash(candidate);
        if (!findMatchingExistingArticle(candidate, articles)) {
          articles.push(candidate);
        }
      }
    }
  } else {
    const entryRegex = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi;
    let entryMatch: RegExpExecArray | null;
    while ((entryMatch = entryRegex.exec(trimmedXml)) !== null && articles.length < cappedMax) {
      const block = entryMatch[1];
      const title = cleanXmlText(extractTagContent(block, 'title'));
      const rawLink = decodeHtmlEntities(stripCdata(extractAtomLink(block)).trim());
      const validLink = validateHttpUrl(rawLink);
      const rawPubDate = cleanXmlText(extractTagContent(block, 'published') || extractTagContent(block, 'updated'));
      const rawSummary = cleanXmlText(extractTagContent(block, 'summary'));
      const rawContent = cleanXmlText(extractTagContent(block, 'content'));
      const rawSource = extractTagContent(block, 'source') || extractTagContent(block, 'name');

      if (title && validLink) {
        const description = (rawSummary || rawContent || 'No description provided by the feed.').slice(0, 1200);
        const fullContent = rawContent && rawContent.length > description.length ? rawContent.slice(0, 3000) : undefined;
        const candidate: NewsArticle = {
          id: normalizeArticleKey(validLink.toString(), title),
          title,
          link: validLink.toString(),
          pubDate: rawPubDate || new Date().toUTCString(),
          source: extractSourceName(rawSource, title, validLink, meta?.name || feedTitle),
          feedId: meta?.id,
          feedFormat: 'atom',
          topic: meta?.topic || 'Science Research',
          description,
          fullContent,
          collectedAtIso: nowIso,
          lastSeenAtIso: nowIso,
        };
        candidate.contentHash = computeContentHash(candidate);
        if (!findMatchingExistingArticle(candidate, articles)) {
          articles.push(candidate);
        }
      }
    }
  }

  return {
    feedTitle,
    feedWebsiteUrl: validFeedWebsite,
    format,
    articles,
  };
}
