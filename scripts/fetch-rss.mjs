import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { GoogleGenAI } from '@google/genai';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(ROOT_DIR, 'src', 'config', 'newsBotConfig.json');
const GEMINI_MODEL = 'gemini-helium';
const MAX_RETRIES = 2;
const INTER_ARTICLE_DELAY_MS = 250;
const FETCH_TIMEOUT_MS = 10_000;

const NAMED_ENTITIES = {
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

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'with',
  'by', 'from', 'as', 'is', 'was', 'are', 'were', 'be', 'been', 'being', 'this',
  'that', 'these', 'those', 'it', 'its', 'has', 'have', 'had', 'will', 'would',
  'can', 'could', 'may', 'might', 'should', 'about', 'after', 'before', 'over',
  'under', 'between', 'during', 'while', 'when', 'where', 'which', 'who', 'whom',
  'into', 'through', 'against', 'amid', 'says', 'said', 'reports', 'reported',
  'article', 'story', 'report', 'update', 'updates', 'news', 'latest', 'source',
  'original', 'details', 'provides', 'notes', 'according', 'headline', 'states',
  'mentioned', 'shared', 'published', 'covers', 'shows', 'remains', 'continue',
  'continues', 'also', 'more', 'most', 'very', 'some', 'such', 'than', 'then',
  'there', 'their', 'they', 'them', 'only', 'just', 'still', 'across', 'means',
  'meaning', 'simple', 'terms', 'words', 'helps', 'help', 'makes', 'make', 'tiny',
  'small', 'large', 'high', 'levels', 'level', 'study', 'research', 'researchers',
  'scientists', 'found', 'showed', 'because',
]);

const GENERIC_PROPER_TOKENS = new Set([
  'the', 'this', 'that', 'these', 'those', 'it', 'in', 'on', 'at', 'as', 'by',
  'for', 'from', 'with', 'while', 'when', 'after', 'before', 'amid', 'according',
  'residents', 'officials', 'authorities', 'experts', 'scientists', 'researchers',
  'air', 'quality', 'index', 'pollution', 'article', 'report', 'news', 'today',
  'yesterday', 'tomorrow', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday',
  'saturday', 'sunday', 'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december', 'aqi', 'pm',
  'pm2', 'pm10', 'india', 'indian', 'north', 'south', 'east', 'west', 'central',
  'earth', 'sun', 'nasa', 'simple', 'intermediate', 'advanced', 'english',
  'atmosphere', 'atmospheric', 'climate', 'carbon', 'ozone', 'methane', 'nitrogen',
  'sulfur', 'sulphur', 'dioxide', 'monoxide', 'aerosol', 'aerosols',
]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validateHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed;
  } catch {
    return null;
  }
}

function canonicalizeUrl(rawUrl) {
  const parsed = validateHttpUrl(rawUrl);
  if (!parsed) return String(rawUrl || '').trim().toLowerCase();
  const tracking = [
    'oc', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term',
    'utm_content', 'fbclid', 'gclid', 'ref', 'source',
  ];
  for (const param of tracking) parsed.searchParams.delete(param);
  parsed.hash = '';
  const cleanHost = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const cleanPath = parsed.pathname.replace(/\/+$/, '') || '/';
  const sortedSearch = [...parsed.searchParams.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  return `${parsed.protocol}//${cleanHost}${cleanPath}${sortedSearch ? `?${sortedSearch}` : ''}`;
}

function decodeHtmlEntities(text) {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (full, entity) => {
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

function stripCdata(value) {
  return value.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, '$1');
}

function cleanXmlText(raw) {
  const unwrapped = stripCdata(String(raw || '').trim());
  const firstDecode = decodeHtmlEntities(unwrapped);
  const withoutScripts = firstDecode
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ');
  const withoutTags = withoutScripts.replace(/<[^>]+>/g, ' ');
  const finalDecode = decodeHtmlEntities(withoutTags);
  return finalDecode.replace(/\s+/g, ' ').trim();
}

function extractTagContent(block, tagName) {
  const regex = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const match = regex.exec(block);
  return match ? match[1] : '';
}

function extractAtomLink(block) {
  const altRegex = /<link\b[^>]*\brel=["']alternate["'][^>]*\bhref=["']([^"']+)["'][^>]*\/?>/i;
  const altMatch = altRegex.exec(block);
  if (altMatch && altMatch[1]) return altMatch[1].trim();
  const hrefRegex = /<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\/?>/i;
  const match = hrefRegex.exec(block);
  if (match && match[1]) return match[1].trim();
  return extractTagContent(block, 'link');
}

function extractSourceName(rawSource, title, linkUrl, fallbackName) {
  const cleanedSource = cleanXmlText(rawSource);
  if (cleanedSource) return cleanedSource;
  const dashIdx = title.lastIndexOf(' - ');
  if (dashIdx > 10 && dashIdx < title.length - 2) {
    const tail = title.slice(dashIdx + 3).trim();
    if (tail.length >= 2 && tail.length <= 48) return tail;
  }
  if (fallbackName && fallbackName.trim()) return fallbackName.trim();
  return linkUrl.hostname.replace(/^www\./i, '');
}

function normalizeHeadline(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/\s+-\s+[^-]+$/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function normalizeArticleKey(link, title) {
  const cleanTitle = normalizeHeadline(title);
  if (cleanTitle.length >= 16) return `title:${cleanTitle}`;
  return `url:${canonicalizeUrl(link)}`;
}

function computeContentHash(article) {
  const text = `${normalizeHeadline(article.title)}|${String(article.description || '').trim().toLowerCase()}|${String(article.fullContent || '').trim().toLowerCase()}`;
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

function getHeadlineTokens(title) {
  return new Set(
    normalizeHeadline(title)
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !HEADLINE_STOP_WORDS.has(t))
  );
}

function areHeadlinesSimilar(titleA, titleB, threshold = 0.84) {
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

function isArticleRelevant(article, keywords) {
  if (!Array.isArray(keywords) || keywords.length === 0) return true;
  const corpus = `${article.title} ${article.description} ${article.fullContent || ''}`.toLowerCase();
  return keywords.some((kw) => corpus.includes(String(kw).toLowerCase()));
}

function findMatchingExistingArticle(candidate, list) {
  const candUrl = canonicalizeUrl(candidate.link);
  const candKey = candidate.id || normalizeArticleKey(candidate.link, candidate.title);
  for (const existing of list) {
    const existUrl = canonicalizeUrl(existing.link);
    if (candUrl && existUrl && candUrl === existUrl) return existing;
    const existKey = existing.id || normalizeArticleKey(existing.link, existing.title);
    if (candKey === existKey) return existing;
    if (areHeadlinesSimilar(candidate.title, existing.title)) return existing;
  }
  return null;
}

function hasValidReadingLevels(article) {
  const rl = article?.readingLevels;
  return Boolean(
    article?.readingLevelsSource === 'gemini' &&
      rl &&
      typeof rl.simple === 'string' &&
      rl.simple.trim().length > 0 &&
      typeof rl.intermediate === 'string' &&
      rl.intermediate.trim().length > 0 &&
      typeof rl.advanced === 'string' &&
      rl.advanced.trim().length > 0
  );
}

function parseRssFeed(xml, feedUrl, maxArticles = 10, meta = {}) {
  const cappedMax = Math.min(Math.max(1, Math.floor(maxArticles)), 30);
  const trimmed = String(xml || '').trim();
  const isRss = /<rss[\s>]/i.test(trimmed) || /<channel[\s>]/i.test(trimmed);
  const isAtom = /<feed[\s>]/i.test(trimmed);
  if (!trimmed || (!isRss && !isAtom)) {
    throw new Error('Response is not a valid RSS or Atom XML feed.');
  }

  const parsedFeedUrl = validateHttpUrl(feedUrl);
  const fallbackWebsite = parsedFeedUrl ? `${parsedFeedUrl.protocol}//${parsedFeedUrl.host}/` : '';
  const channelMatch = /<channel[\s>]([\s\S]*?)<\/channel>/i.exec(trimmed);
  const headerSource = channelMatch ? channelMatch[1].split(/<item[\s>]/i)[0] : trimmed.split(/<entry[\s>]/i)[0];
  const feedTitle = cleanXmlText(extractTagContent(headerSource, 'title')) || meta.name || 'News Feed';
  const rawFeedLink = cleanXmlText(stripCdata(extractAtomLink(headerSource)));
  const feedWebsiteUrl = validateHttpUrl(rawFeedLink)?.toString() || fallbackWebsite;

  const articles = [];
  const nowIso = new Date().toISOString();
  const format = /<item[\s>]/i.test(trimmed) ? 'rss' : 'atom';

  if (format === 'rss') {
    const itemRegex = /<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi;
    let match;
    while ((match = itemRegex.exec(trimmed)) !== null && articles.length < cappedMax) {
      const block = match[1];
      const title = cleanXmlText(extractTagContent(block, 'title'));
      const rawLink = decodeHtmlEntities(stripCdata(extractTagContent(block, 'link')).trim());
      const validLink = validateHttpUrl(rawLink);
      const pubDate = cleanXmlText(extractTagContent(block, 'pubDate') || extractTagContent(block, 'dc:date'));
      const rawDesc = cleanXmlText(extractTagContent(block, 'description'));
      const rawFull = cleanXmlText(extractTagContent(block, 'content:encoded'));
      const rawSource = extractTagContent(block, 'source');

      if (title && validLink) {
        const description = (rawDesc || rawFull || 'No description provided by the feed.').slice(0, 1200);
        const fullContent = rawFull ? rawFull.slice(0, 3000) : undefined;
        const candidate = {
          id: normalizeArticleKey(validLink.toString(), title),
          title,
          link: validLink.toString(),
          pubDate: pubDate || new Date().toUTCString(),
          source: extractSourceName(rawSource, title, validLink, meta.name || feedTitle),
          feedId: meta.id,
          feedFormat: 'rss',
          topic: meta.topic || 'Air Quality',
          description,
          ...(fullContent ? { fullContent } : {}),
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
    let match;
    while ((match = entryRegex.exec(trimmed)) !== null && articles.length < cappedMax) {
      const block = match[1];
      const title = cleanXmlText(extractTagContent(block, 'title'));
      const rawLink = decodeHtmlEntities(stripCdata(extractAtomLink(block)).trim());
      const validLink = validateHttpUrl(rawLink);
      const pubDate = cleanXmlText(extractTagContent(block, 'published') || extractTagContent(block, 'updated'));
      const rawSummary = cleanXmlText(extractTagContent(block, 'summary'));
      const rawContent = cleanXmlText(extractTagContent(block, 'content'));
      const rawSource = extractTagContent(block, 'source') || extractTagContent(block, 'name');

      if (title && validLink) {
        const description = (rawSummary || rawContent || 'No description provided by the feed.').slice(0, 1200);
        const fullContent = rawContent && rawContent.length > description.length ? rawContent.slice(0, 3000) : undefined;
        const candidate = {
          id: normalizeArticleKey(validLink.toString(), title),
          title,
          link: validLink.toString(),
          pubDate: pubDate || new Date().toUTCString(),
          source: extractSourceName(rawSource, title, validLink, meta.name || feedTitle),
          feedId: meta.id,
          feedFormat: 'atom',
          topic: meta.topic || 'Science Research',
          description,
          ...(fullContent ? { fullContent } : {}),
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

  return { feedTitle, feedWebsiteUrl, format, articles };
}

function splitSentences(text) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  const protectedText = cleaned
    .replace(/(\d)\.(\d)/g, '$1<DOT>$2')
    .replace(/\b(Mr|Mrs|Ms|Dr|Prof|St|vs|deg|No|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\./gi, '$1<DOT>');
  return protectedText
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"“‘'])/)
    .map((part) => part.replace(/<DOT>/g, '.').trim())
    .filter(Boolean);
}

function extractNumbers(text) {
  const matches = String(text || '').match(/\d+(?:\.\d+)?/g);
  return matches ? [...new Set(matches)] : [];
}

function extractMidSentenceCapitalizedTerms(text) {
  const sentences = splitSentences(text);
  const terms = [];
  for (const sentence of sentences) {
    const words = sentence.split(/\s+/);
    for (let i = 1; i < words.length; i++) {
      const cleaned = words[i].replace(/^[^A-Za-z]+|[^A-Za-z0-9]+$/g, '');
      if (cleaned.length >= 3 && /^[A-Z][a-z]+/.test(cleaned)) {
        if (!GENERIC_PROPER_TOKENS.has(cleaned.toLowerCase())) {
          terms.push(cleaned);
        }
      }
    }
  }
  return [...new Set(terms)];
}

function buildSourceCorpus(article) {
  return [article.title, article.description, article.fullContent || '', article.source || '', article.pubDate]
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function verifySummaryAndLevels(summary, readingLevels, article) {
  const trimmedSummary = String(summary || '').trim();
  if (!trimmedSummary) {
    return { verificationStatus: 'needs_review', needsVerification: true, verificationNotes: ['Summary text was empty.'] };
  }

  const sourceCorpus = buildSourceCorpus(article);
  const sourceLower = sourceCorpus.toLowerCase();
  const sourceNumbers = new Set(extractNumbers(sourceCorpus));
  const notes = [];

  const sentences = splitSentences(trimmedSummary);
  if (sentences.length !== 2) {
    notes.push(`Expected 2 sentences, detected ${sentences.length}.`);
  }

  const unsupportedNumbers = extractNumbers(trimmedSummary).filter((n) => !sourceNumbers.has(n));
  if (unsupportedNumbers.length > 0) {
    notes.push(`Unverified number(s) not found in original article: ${unsupportedNumbers.join(', ')}.`);
  }

  const unsupportedEntities = extractMidSentenceCapitalizedTerms(trimmedSummary).filter(
    (t) => !sourceLower.includes(t.toLowerCase())
  );
  if (unsupportedEntities.length > 0) {
    notes.push(`Unverified proper noun(s): ${unsupportedEntities.slice(0, 4).join(', ')}.`);
  }

  const sourceWords = new Set(
    sourceLower
      .split(/[^a-z0-9]+/)
      .map((w) => w.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, ''))
      .filter((w) => w.length >= 4 && !STOP_WORDS.has(w))
  );
  const summaryWords = trimmedSummary
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((w) => w.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, ''))
    .filter((w) => w.length >= 4 && !STOP_WORDS.has(w));

  if (summaryWords.length >= 6 && sourceWords.size >= 4) {
    let matched = 0;
    for (const word of summaryWords) {
      if (sourceWords.has(word)) {
        matched++;
      } else {
        const prefix = word.slice(0, 5);
        if (prefix.length >= 4 && [...sourceWords].some((sw) => sw.startsWith(prefix))) {
          matched++;
        }
      }
    }
    const overlap = matched / summaryWords.length;
    if (overlap < 0.3) {
      notes.push(`Low overlap with original article wording (${Math.round(overlap * 100)}%).`);
    }
  }

  if (readingLevels) {
    for (const [key, label] of [
      ['simple', 'Simple'],
      ['intermediate', 'Intermediate'],
      ['advanced', 'Advanced'],
    ]) {
      const text = String(readingLevels[key] || '').trim();
      if (!text) continue;
      const badNums = extractNumbers(text)
        .filter((n) => !sourceNumbers.has(n))
        .filter((n) => !(n === '2.5' && /pm\s*2\.5/i.test(sourceCorpus)));
      if (badNums.length > 0) {
        notes.push(`${label} level mentions unverified number(s): ${badNums.slice(0, 3).join(', ')}.`);
      }
      const badTerms = extractMidSentenceCapitalizedTerms(text).filter(
        (t) => !sourceLower.includes(t.toLowerCase())
      );
      if (badTerms.length > 0) {
        notes.push(`${label} level mentions unverified name(s): ${badTerms.slice(0, 3).join(', ')}.`);
      }
    }
  }

  const dedupedNotes = [...new Set(notes)];
  const needsVerification = dedupedNotes.length > 0;
  return {
    verificationStatus: needsVerification ? 'needs_review' : 'supported',
    needsVerification,
    verificationNotes: dedupedNotes,
  };
}

function isDailyQuotaError(err) {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  return (
    msg.includes('per day') ||
    msg.includes('daily') ||
    msg.includes('requests per day') ||
    msg.includes('quota exceeded')
  );
}

function isRetryableError(err) {
  if (!(err instanceof Error)) return false;
  if (isDailyQuotaError(err)) return false;
  const msg = err.message.toLowerCase();
  return (
    msg.includes('429') ||
    msg.includes('resource_exhausted') ||
    msg.includes('rate limit') ||
    msg.includes('503') ||
    msg.includes('500') ||
    msg.includes('unavailable') ||
    msg.includes('timeout') ||
    msg.includes('econnreset')
  );
}

const BUNDLE_SYSTEM_INSTRUCTION = [
  'You are a careful environmental and science news editor for VayuScope India.',
  'Read the provided article and return strictly factual JSON with four fields: summary, simple, intermediate, advanced.',
  'FIELD "summary": Write EXACTLY TWO concise sentences in clear English summarizing only facts explicitly present in the provided text.',
  'FIELD "simple" (Level 1 - Simple): Explain the exact same news in very simple English using short sentences and easy everyday words suitable for beginners and younger learners.',
  'FIELD "intermediate" (Level 2 - Intermediate): Explain the news in clear, moderately detailed English (2-4 sentences). Define any key scientific terms that appear in the article in plain language without inventing new facts.',
  'FIELD "advanced" (Level 3 - Advanced): Provide a more detailed scientific explanation (3-4 sentences) retaining the relevant terminology, reported measurements, and findings strictly from the source text.',
  'STRICT FACTUAL RULES:',
  '- Preserve exact numbers, measurements, dates, places, and conclusions from the provided article.',
  '- Do NOT invent causes, numbers, locations, quotes, recommendations, or outside facts.',
  '- If the source text only provides a short headline/summary, state only what is reported and do NOT fill gaps with assumptions.',
  '- Respond ONLY with JSON matching the schema.',
].join(' ');

async function processArticleWithGemini(ai, article) {
  const body =
    article.fullContent && article.fullContent.length > String(article.description || '').length
      ? `${article.description}\nFull excerpt: ${article.fullContent.slice(0, 2400)}`
      : article.description || '';

  const input = [
    `Headline: ${article.title}`,
    article.source ? `Source: ${article.source}` : '',
    article.topic ? `Topic: ${article.topic}` : '',
    article.pubDate ? `Published: ${article.pubDate}` : '',
    `Original article content: ${body}`,
  ]
    .filter(Boolean)
    .join('\n');

  let lastErr = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const interaction = await ai.interactions.create({
        model: GEMINI_MODEL,
        input,
        system_instruction: BUNDLE_SYSTEM_INSTRUCTION,
        generation_config: { thinking_level: 'low' },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              summary: {
                type: 'string',
                description: 'Exactly two clear, factual sentences summarizing only the provided article content.',
              },
              simple: {
                type: 'string',
                description: 'Level 1 Simple explanation in short sentences and easy vocabulary using only source facts.',
              },
              intermediate: {
                type: 'string',
                description: 'Level 2 Intermediate explanation defining key scientific terms without inventing new facts.',
              },
              advanced: {
                type: 'string',
                description: 'Level 3 Advanced scientific explanation preserving reported terminology and findings strictly from the source.',
              },
            },
            required: ['summary', 'simple', 'intermediate', 'advanced'],
          },
        },
        store: false,
      });

      const rawText = String(interaction.output_text || '').trim();
      const parsed = JSON.parse(rawText);
      const clean = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
      const summary = clean(parsed.summary);
      const simple = clean(parsed.simple);
      const intermediate = clean(parsed.intermediate);
      const advanced = clean(parsed.advanced);

      if (!summary) {
        throw new Error('Gemini returned an empty summary.');
      }

      const readingLevels = simple && intermediate && advanced ? { simple, intermediate, advanced } : undefined;
      const verification = verifySummaryAndLevels(summary, readingLevels, article);

      return {
        quotaExhausted: false,
        article: {
          ...article,
          contentHash: article.contentHash || computeContentHash(article),
          summary,
          summarySource: 'gemini',
          ...(readingLevels ? { readingLevels, readingLevelsSource: 'gemini' } : { readingLevelsSource: 'unavailable' }),
          ...verification,
          summarizedAtIso: new Date().toISOString(),
        },
      };
    } catch (err) {
      lastErr = err;
      if (attempt < MAX_RETRIES && isRetryableError(err)) {
        await sleep(600 * Math.pow(2, attempt));
        continue;
      }
      break;
    }
  }

  const quotaExhausted = isDailyQuotaError(lastErr);
  console.warn(
    `[GeminiAI] Failed for "${article.title}": ${lastErr instanceof Error ? lastErr.message : String(lastErr)}. Retaining fallback.`
  );
  return {
    quotaExhausted,
    article: {
      ...article,
      contentHash: article.contentHash || computeContentHash(article),
      summary: article.summary || article.description,
      summarySource: article.summarySource === 'gemini' ? 'gemini' : 'original',
      readingLevelsSource: article.readingLevelsSource || 'unavailable',
      verificationStatus: article.verificationStatus || 'not_checked',
      needsVerification: Boolean(article.needsVerification),
      verificationNotes: Array.isArray(article.verificationNotes) ? article.verificationNotes : [],
    },
  };
}

function loadExistingHistory(outputPath) {
  try {
    if (!fs.existsSync(outputPath)) return [];
    const data = JSON.parse(fs.readFileSync(outputPath, 'utf-8'));
    if (!Array.isArray(data.articles)) return [];
    return data.articles.map((item) => ({
      ...item,
      contentHash: item.contentHash || computeContentHash(item),
    }));
  } catch {
    return [];
  }
}

function parseTimestampMs(raw) {
  if (!raw) return 0;
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function sortNewestFirst(articles) {
  return [...articles].sort((a, b) => {
    const diff = parseTimestampMs(b.pubDate) - parseTimestampMs(a.pubDate);
    if (diff !== 0) return diff;
    return parseTimestampMs(b.collectedAtIso) - parseTimestampMs(a.collectedAtIso);
  });
}

async function fetchFeedWithTimeout(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9',
        'User-Agent': 'VayuScopeIndia-NewsBot/2.0',
      },
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} (${response.statusText || 'Error'})`);
    }
    return await response.text();
  } finally {
    clearTimeout(timeout);
  }
}

async function main() {
  console.log('[NewsBot] Reading configuration from src/config/newsBotConfig.json...');
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));

  if (!config.newsBotEnabled) {
    console.log('[NewsBot] News bot is disabled in configuration. Skipping feed retrieval.');
    return;
  }

  const feeds =
    Array.isArray(config.feeds) && config.feeds.length > 0
      ? config.feeds
      : [
          {
            id: 'default-feed',
            name: config.feedName || 'Air Quality News',
            format: 'rss',
            topic: 'Air Quality',
            websiteUrl: config.feedWebsiteUrl || '',
            url: config.rssFeedUrl,
            maxItemsPerFeed: Number(config.maxArticles) || 10,
            requireRelevanceFilter: false,
          },
        ];

  const maxHistory = Math.min(Math.max(10, Number(config.maxHistoryArticles) || 60), 120);
  const keywords = Array.isArray(config.relevanceKeywords) ? config.relevanceKeywords : [];
  const outputRelPath = typeof config.dataFilePath === 'string' ? config.dataFilePath : 'public/data/news-articles.json';
  const outputPath = path.resolve(ROOT_DIR, outputRelPath);
  if (!outputPath.startsWith(ROOT_DIR + path.sep)) {
    console.error('[NewsBot] Invalid dataFilePath outside repository root.');
    process.exitCode = 1;
    return;
  }

  const existingHistory = loadExistingHistory(outputPath);
  console.log(`[NewsBot] Loaded ${existingHistory.length} article(s) from persistent history.`);

  const rawApiKey = String(process.env.GEMINI_API_KEY || '').trim();
  const ai =
    rawApiKey && rawApiKey !== 'MY_GEMINI_API_KEY'
      ? new GoogleGenAI({
          apiKey: rawApiKey,
          httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
        })
      : null;

  if (!ai) {
    console.warn('[NewsBot] GEMINI_API_KEY not configured. Original RSS/Atom descriptions will be retained.');
  }

  const nowIso = new Date().toISOString();
  const workingHistory = [...existingHistory];
  const toProcess = [];
  const feedStats = [];
  let succeededFeeds = 0;

  for (const feed of feeds) {
    const parsedUrl = validateHttpUrl(feed.url);
    const stat = {
      feedId: feed.id,
      name: feed.name,
      format: feed.format || 'rss',
      fetched: 0,
      added: 0,
      duplicatesSkipped: 0,
      status: 'ok',
    };

    if (!parsedUrl) {
      stat.status = 'error';
      stat.error = 'Invalid feed URL';
      feedStats.push(stat);
      continue;
    }

    try {
      const xml = await fetchFeedWithTimeout(parsedUrl.toString());
      const parsed = parseRssFeed(xml, parsedUrl.toString(), feed.maxItemsPerFeed || 4, {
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
        const candidate = { ...item, contentHash: currentHash, lastSeenAtIso: nowIso };
        const match = findMatchingExistingArticle(candidate, workingHistory);

        if (match) {
          const sameContent = !match.contentHash || match.contentHash === currentHash;
          const hasFullAi = match.summarySource === 'gemini' && hasValidReadingLevels(match);
          if (sameContent && hasFullAi) {
            match.lastSeenAtIso = nowIso;
            stat.duplicatesSkipped++;
            continue;
          }
          if (!findMatchingExistingArticle(candidate, toProcess)) {
            toProcess.push({
              ...match,
              ...candidate,
              id: match.id || candidate.id,
              collectedAtIso: match.collectedAtIso || candidate.collectedAtIso,
              summary: sameContent ? match.summary : undefined,
              summarySource: sameContent ? match.summarySource : undefined,
              readingLevels: sameContent ? match.readingLevels : undefined,
              readingLevelsSource: sameContent ? match.readingLevelsSource : undefined,
            });
            stat.duplicatesSkipped++;
          }
        } else if (!findMatchingExistingArticle(candidate, toProcess)) {
          toProcess.push(candidate);
          workingHistory.push(candidate);
          stat.added++;
        } else {
          stat.duplicatesSkipped++;
        }
      }

      console.log(
        `[NewsBot] Feed "${feed.name}" (${stat.format}): fetched ${stat.fetched}, new ${stat.added}, duplicates/unchanged ${stat.duplicatesSkipped}.`
      );
    } catch (err) {
      const msg = err instanceof Error ? (err.name === 'AbortError' ? 'Request timed out.' : err.message) : String(err);
      stat.status = 'error';
      stat.error = msg;
      console.warn(`[NewsBot] Feed "${feed.name}" failed gracefully: ${msg}`);
    }

    feedStats.push(stat);
  }

  // Enrich any previously saved articles that do not yet have Gemini reading levels
  if (ai) {
    for (const existing of existingHistory) {
      const needsAi = existing.summarySource !== 'gemini' || !hasValidReadingLevels(existing);
      if (needsAi && !findMatchingExistingArticle(existing, toProcess)) {
        toProcess.push(existing);
      }
    }
  }

  if (succeededFeeds === 0 && existingHistory.length > 0 && toProcess.length === 0) {
    console.warn(`[NewsBot] All feeds temporarily unavailable. Keeping existing ${existingHistory.length} saved article(s).`);
    return;
  }

  if (succeededFeeds === 0 && existingHistory.length === 0) {
    console.error('[NewsBot] No feeds succeeded and no persistent history exists.');
    process.exitCode = 1;
    return;
  }

  const maxGeminiCallsPerRun = Math.min(Math.max(1, Number(config.maxGeminiCallsPerRun) || 6), 20);
  let newlyProcessed = 0;
  let fallbackCount = 0;
  let geminiCallsMade = 0;
  let quotaExhausted = false;
  const processedArticles = [];

  for (let i = 0; i < toProcess.length; i++) {
    const article = toProcess[i];
    if (!ai || quotaExhausted || geminiCallsMade >= maxGeminiCallsPerRun) {
      processedArticles.push({
        ...article,
        summary: article.summary || article.description,
        summarySource: article.summarySource === 'gemini' ? 'gemini' : 'original',
        readingLevelsSource: article.readingLevelsSource || 'unavailable',
        verificationStatus: article.verificationStatus || 'not_checked',
        needsVerification: Boolean(article.needsVerification),
        verificationNotes: Array.isArray(article.verificationNotes) ? article.verificationNotes : [],
      });
      fallbackCount++;
      continue;
    }

    geminiCallsMade++;
    const outcome = await processArticleWithGemini(ai, article);
    const result = outcome.article;
    if (outcome.quotaExhausted) {
      quotaExhausted = true;
      console.warn('[GeminiAI] Daily API quota reached. Skipping remaining AI calls for this run and preserving all articles.');
    }
    if (result.summarySource === 'gemini' && hasValidReadingLevels(result)) {
      newlyProcessed++;
      if (!quotaExhausted && i < toProcess.length - 1) await sleep(INTER_ARTICLE_DELAY_MS);
    } else {
      fallbackCount++;
    }
    processedArticles.push(result);
  }

  // Merge processed articles back with preserved history (no duplicates)
  const merged = [];
  for (const item of processedArticles) {
    if (!findMatchingExistingArticle(item, merged)) merged.push(item);
  }
  for (const old of existingHistory) {
    if (!findMatchingExistingArticle(old, merged)) merged.push(old);
  }

  const finalArticles = sortNewestFirst(merged).slice(0, maxHistory);
  const duplicatesReused = Math.max(0, existingHistory.length - toProcess.filter((t) => findMatchingExistingArticle(t, existingHistory)).length);

  const payload = {
    feedUrl: config.rssFeedUrl,
    feedName: config.feedName,
    feedWebsiteUrl: config.feedWebsiteUrl,
    fetchedAtIso: nowIso,
    articleCount: finalArticles.length,
    historyCount: finalArticles.length,
    sourceMode: 'static-json',
    feedStats,
    articles: finalArticles,
  };

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const tempPath = `${outputPath}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(payload, null, 2) + '\n', 'utf-8');
  fs.renameSync(tempPath, outputPath);

  console.log(
    `[NewsBot] Success: ${succeededFeeds}/${feeds.length} feeds OK. Saved ${finalArticles.length} total unique article(s) to ${outputRelPath} (Gemini new/enriched: ${newlyProcessed}, history preserved/reused: ${duplicatesReused}, fallback: ${fallbackCount}).`
  );
}

main();
