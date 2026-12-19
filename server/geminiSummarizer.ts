import { GoogleGenAI } from '@google/genai';
import type { NewsArticle, ReadingLevelAdaptations } from '../src/types/news.ts';
import { computeContentHash, findMatchingExistingArticle } from '../src/utils/rssParser.ts';
import {
  mergeVerificationResults,
  splitSentences,
  verifyReadingLevelsAgainstSource,
  verifySummaryAgainstSource,
} from '../src/utils/summaryVerifier.ts';

const GEMINI_MODEL = 'gemini-helium';
const MAX_RETRIES = 2;
const INTER_ARTICLE_DELAY_MS = 250;

let sharedClient: GoogleGenAI | null = null;
let cachedApiKey = '';

export function isGeminiConfigured(): boolean {
  const apiKey = process.env.GEMINI_API_KEY?.trim() || '';
  return Boolean(apiKey && apiKey !== 'MY_GEMINI_API_KEY');
}

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim() || '';
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  if (!sharedClient || cachedApiKey !== apiKey) {
    sharedClient = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    cachedApiKey = apiKey;
  }
  return sharedClient;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isDailyQuotaError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  return (
    msg.includes('per day') ||
    msg.includes('daily') ||
    msg.includes('requests per day') ||
    msg.includes('quota exceeded')
  );
}

function isRetryableError(err: unknown): boolean {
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

interface GeminiBundlePayload {
  summary?: string;
  simple?: string;
  intermediate?: string;
  advanced?: string;
}

function cleanTextField(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim();
}

function extractBundle(rawText: string | undefined): GeminiBundlePayload | null {
  if (!rawText) return null;
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  try {
    const parsed = JSON.parse(trimmed) as GeminiBundlePayload;
    const summary = cleanTextField(parsed.summary);
    const simple = cleanTextField(parsed.simple);
    const intermediate = cleanTextField(parsed.intermediate);
    const advanced = cleanTextField(parsed.advanced);
    if (!summary && !simple && !intermediate && !advanced) return null;
    return { summary, simple, intermediate, advanced };
  } catch {
    return null;
  }
}

function hasValidReadingLevels(article: NewsArticle): article is NewsArticle & { readingLevels: ReadingLevelAdaptations } {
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

function formatArticleInput(article: NewsArticle): string {
  const body = article.fullContent && article.fullContent.length > (article.description?.length || 0)
    ? `${article.description}\nFull excerpt: ${article.fullContent.slice(0, 2400)}`
    : article.description || '';

  return [
    `Headline: ${article.title}`,
    article.source ? `Source: ${article.source}` : '',
    article.topic ? `Topic: ${article.topic}` : '',
    article.pubDate ? `Published: ${article.pubDate}` : '',
    `Original article content: ${body}`,
  ]
    .filter(Boolean)
    .join('\n');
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

async function callGeminiBundle(ai: GoogleGenAI, article: NewsArticle): Promise<GeminiBundlePayload> {
  let lastError: unknown = null;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const interaction = await ai.interactions.create({
        model: GEMINI_MODEL,
        input: formatArticleInput(article),
        system_instruction: BUNDLE_SYSTEM_INSTRUCTION,
        generation_config: {
          thinking_level: 'low',
        },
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
                description: 'Level 2 Intermediate explanation defining key scientific terms from the article without adding new facts.',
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

      const bundle = extractBundle(interaction.output_text);
      if (!bundle || !bundle.summary) {
        throw new Error('Gemini returned an empty or malformed JSON response.');
      }

      const sentences = splitSentences(bundle.summary);
      if (sentences.length === 0) {
        throw new Error('Gemini summary contained no valid sentences.');
      }

      return bundle;
    } catch (err) {
      lastError = err;
      if (attempt < MAX_RETRIES && isRetryableError(err)) {
        const delayMs = 600 * Math.pow(2, attempt);
        await sleep(delayMs);
        continue;
      }
      break;
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function summarizeArticleWithGemini(
  article: NewsArticle
): Promise<{ article: NewsArticle; quotaExhausted?: boolean }> {
  const ai = getGeminiClient();
  const contentHash = article.contentHash || computeContentHash(article);
  const baseArticle: NewsArticle = {
    ...article,
    contentHash,
    summary: article.summary || article.description,
    summarySource: article.summarySource === 'gemini' ? 'gemini' : 'original',
    readingLevels: article.readingLevels,
    readingLevelsSource: article.readingLevelsSource || 'unavailable',
    verificationStatus: article.verificationStatus || 'not_checked',
    needsVerification: Boolean(article.needsVerification),
    verificationNotes: Array.isArray(article.verificationNotes) ? article.verificationNotes : [],
  };

  if (!ai) {
    return { article: baseArticle };
  }

  const hasContent = Boolean((article.title && article.title.trim()) || (article.description && article.description.trim()));
  if (!hasContent) {
    return { article: baseArticle };
  }

  try {
    const bundle = await callGeminiBundle(ai, article);
    const summary = cleanTextField(bundle.summary);
    const readingLevels: ReadingLevelAdaptations | undefined =
      bundle.simple && bundle.intermediate && bundle.advanced
        ? {
            simple: bundle.simple,
            intermediate: bundle.intermediate,
            advanced: bundle.advanced,
          }
        : undefined;

    const summaryVerification = verifySummaryAgainstSource(summary, article);
    const levelNotes = verifyReadingLevelsAgainstSource(readingLevels, article);
    const verification = mergeVerificationResults(summaryVerification, levelNotes);

    return {
      article: {
        ...article,
        contentHash,
        summary,
        summarySource: 'gemini',
        readingLevels,
        readingLevelsSource: readingLevels ? 'gemini' : 'unavailable',
        verificationStatus: verification.verificationStatus,
        needsVerification: verification.needsVerification,
        verificationNotes: verification.verificationNotes,
        summarizedAtIso: new Date().toISOString(),
      },
    };
  } catch (err) {
    const quotaExhausted = isDailyQuotaError(err);
    const errMsg = err instanceof Error ? err.message : String(err);
    console.warn(`[GeminiAI] Failed for "${article.title}": ${errMsg}. Retaining fallback content.`);
    return { article: baseArticle, quotaExhausted };
  }
}

export async function simplifyArticleWithGemini(article: NewsArticle): Promise<NewsArticle> {
  if (hasValidReadingLevels(article) && article.summarySource === 'gemini') {
    return article;
  }
  const ai = getGeminiClient();
  if (!ai) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }

  const bundle = await callGeminiBundle(ai, article);
  if (!bundle.simple || !bundle.intermediate || !bundle.advanced) {
    throw new Error('Gemini did not return all three reading levels.');
  }

  const keepSummary =
    article.summarySource === 'gemini' && article.summary && article.summary.trim().length > 0
      ? article.summary
      : cleanTextField(bundle.summary);
  const readingLevels: ReadingLevelAdaptations = {
    simple: bundle.simple,
    intermediate: bundle.intermediate,
    advanced: bundle.advanced,
  };

  const summaryVerification = verifySummaryAgainstSource(keepSummary, article);
  const levelNotes = verifyReadingLevelsAgainstSource(readingLevels, article);
  const verification = mergeVerificationResults(summaryVerification, levelNotes);

  return {
    ...article,
    contentHash: article.contentHash || computeContentHash(article),
    summary: keepSummary,
    summarySource: 'gemini',
    readingLevels,
    readingLevelsSource: 'gemini',
    verificationStatus: verification.verificationStatus,
    needsVerification: verification.needsVerification,
    verificationNotes: verification.verificationNotes,
    summarizedAtIso: new Date().toISOString(),
  };
}

export async function summarizeArticlesWithCache(
  articles: NewsArticle[],
  existingArticles: NewsArticle[],
  maxCallsPerRun = 6
): Promise<{
  articles: NewsArticle[];
  newlySummarizedCount: number;
  reusedCount: number;
  fallbackCount: number;
  geminiConfigured: boolean;
  quotaExhausted: boolean;
}> {
  const ai = getGeminiClient();
  const geminiConfigured = Boolean(ai);

  const results: NewsArticle[] = [];
  let newlySummarizedCount = 0;
  let reusedCount = 0;
  let fallbackCount = 0;
  let geminiCallsMade = 0;
  let quotaExhausted = false;

  for (let i = 0; i < articles.length; i++) {
    const article = articles[i];
    const currentHash = article.contentHash || computeContentHash(article);
    const candidateWithHash: NewsArticle = { ...article, contentHash: currentHash };
    const cached = findMatchingExistingArticle(candidateWithHash, existingArticles);

    const hasSameContent =
      cached &&
      (!cached.contentHash || cached.contentHash === currentHash);
    const hasGeminiSummary = Boolean(
      cached && cached.summarySource === 'gemini' && cached.summary && cached.summary.trim().length > 0
    );
    const hasLevels = Boolean(cached && hasValidReadingLevels(cached));

    // Reuse cached Gemini summary + reading levels when article has not changed
    if (cached && hasSameContent && hasGeminiSummary && (hasLevels || !geminiConfigured)) {
      results.push({
        ...candidateWithHash,
        id: cached.id || candidateWithHash.id,
        source: candidateWithHash.source || cached.source,
        topic: candidateWithHash.topic || cached.topic,
        collectedAtIso: cached.collectedAtIso || candidateWithHash.collectedAtIso,
        lastSeenAtIso: candidateWithHash.lastSeenAtIso || new Date().toISOString(),
        summary: cached.summary,
        summarySource: 'gemini',
        readingLevels: cached.readingLevels,
        readingLevelsSource: cached.readingLevelsSource || (cached.readingLevels ? 'gemini' : 'unavailable'),
        verificationStatus: cached.verificationStatus ?? 'not_checked',
        needsVerification: Boolean(cached.needsVerification),
        verificationNotes: Array.isArray(cached.verificationNotes) ? cached.verificationNotes : [],
        summarizedAtIso: cached.summarizedAtIso,
      });
      reusedCount++;
      continue;
    }

    if (!geminiConfigured || quotaExhausted || geminiCallsMade >= maxCallsPerRun) {
      results.push({
        ...candidateWithHash,
        summary: cached?.summary || candidateWithHash.description,
        summarySource: cached?.summarySource === 'gemini' ? 'gemini' : 'original',
        readingLevels: cached?.readingLevels,
        readingLevelsSource: cached?.readingLevelsSource || 'unavailable',
        verificationStatus: cached?.verificationStatus || 'not_checked',
        needsVerification: Boolean(cached?.needsVerification),
        verificationNotes: Array.isArray(cached?.verificationNotes) ? cached.verificationNotes : [],
        collectedAtIso: cached?.collectedAtIso || candidateWithHash.collectedAtIso,
        summarizedAtIso: cached?.summarizedAtIso,
      });
      fallbackCount++;
      continue;
    }

    geminiCallsMade++;
    const outcome = await summarizeArticleWithGemini({
      ...candidateWithHash,
      collectedAtIso: cached?.collectedAtIso || candidateWithHash.collectedAtIso,
      // Preserve an existing Gemini summary if enrichment fails transiently
      summary: cached?.summarySource === 'gemini' ? cached.summary : undefined,
      summarySource: cached?.summarySource === 'gemini' ? 'gemini' : undefined,
    });

    if (outcome.quotaExhausted) {
      quotaExhausted = true;
      console.warn('[GeminiAI] Daily API quota reached. Stopping further AI calls for this run; saving all fetched articles.');
    }

    const enriched = outcome.article;
    if (enriched.summarySource === 'gemini' && hasValidReadingLevels(enriched)) {
      newlySummarizedCount++;
      if (!quotaExhausted && i < articles.length - 1) {
        await sleep(INTER_ARTICLE_DELAY_MS);
      }
    } else if (enriched.summarySource === 'gemini' && !outcome.quotaExhausted) {
      newlySummarizedCount++;
    } else {
      fallbackCount++;
    }
    results.push(enriched);
  }

  return {
    articles: results,
    newlySummarizedCount,
    reusedCount,
    fallbackCount,
    geminiConfigured,
    quotaExhausted,
  };
}
