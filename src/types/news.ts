export interface LiveDataSource {
  id: string;
  name: string;
  category: string;
  websiteUrl: string;
  endpointUrl: string;
  description: string;
}

export interface FeedSourceConfig {
  id: string;
  name: string;
  format: 'rss' | 'atom';
  topic: string;
  websiteUrl: string;
  url: string;
  maxItemsPerFeed: number;
  requireRelevanceFilter?: boolean;
}

export interface NewsBotConfig {
  newsBotEnabled: boolean;
  rssFeedUrl: string;
  feedName: string;
  feedWebsiteUrl: string;
  maxArticles: number;
  maxHistoryArticles?: number;
  maxGeminiCallsPerRun?: number;
  dataFilePath: string;
  relevanceKeywords?: string[];
  feeds?: FeedSourceConfig[];
  liveDataSources: LiveDataSource[];
}

export type ReadingLevel = 'simple' | 'intermediate' | 'advanced';

export interface ReadingLevelAdaptations {
  simple: string;
  intermediate: string;
  advanced: string;
}

export type SummaryVerificationStatus = 'supported' | 'needs_review' | 'not_checked';

export interface NewsArticle {
  id?: string;
  contentHash?: string;
  title: string;
  link: string;
  pubDate: string;
  source?: string;
  feedId?: string;
  feedFormat?: 'rss' | 'atom';
  topic?: string;
  description: string;
  fullContent?: string;
  summary?: string;
  summarySource?: 'gemini' | 'original';
  readingLevels?: ReadingLevelAdaptations;
  readingLevelsSource?: 'gemini' | 'unavailable';
  verificationStatus?: SummaryVerificationStatus;
  needsVerification?: boolean;
  verificationNotes?: string[];
  summarizedAtIso?: string;
  collectedAtIso?: string;
  lastSeenAtIso?: string;
}

export interface FeedRunStat {
  feedId: string;
  name: string;
  format: 'rss' | 'atom';
  fetched: number;
  added: number;
  duplicatesSkipped: number;
  status: 'ok' | 'error';
  error?: string;
}

export interface NewsArticlesPayload {
  feedUrl: string;
  feedName: string;
  feedWebsiteUrl: string;
  fetchedAtIso: string;
  articleCount: number;
  historyCount?: number;
  sourceMode: 'live-rss' | 'static-json';
  feedStats?: FeedRunStat[];
  articles: NewsArticle[];
}

export interface RssFetchLogEntry {
  id: string;
  timestampIso: string;
  level: 'info' | 'success' | 'warning' | 'error';
  message: string;
}
