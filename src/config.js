const packageInfo = require('../package.json');
require('dotenv').config();

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const voiceTranscriptionProvider = (process.env.VOICE_TRANSCRIPTION_PROVIDER || 'google').trim().toLowerCase();
if (!['google', 'openrouter', 'off'].includes(voiceTranscriptionProvider)) {
  throw new Error('VOICE_TRANSCRIPTION_PROVIDER: допустимы google, openrouter или off');
}
const aiBaseUrl = process.env.AI_BASE_URL || 'https://openrouter.ai/api/v1';
const aiKey = process.env.OPENROUTER_API_KEY || process.env.AI_API_KEY;
let aiEndpoint;
try { aiEndpoint = new URL(aiBaseUrl); } catch {}
const usesOpenRouter = aiEndpoint?.protocol === 'https:' && aiEndpoint.hostname === 'openrouter.ai'
  && !aiEndpoint.port && !aiEndpoint.username && !aiEndpoint.password && !aiEndpoint.search && !aiEndpoint.hash
  && ['/api/v1', '/api/v1/'].includes(aiEndpoint.pathname);

const defaultModel = 'google/gemini-3.8-flash';
const mainModel = process.env.MAIN_MODEL?.trim() || defaultModel;
const researchModel = process.env.RESEARCH_MODEL?.trim() || (usesOpenRouter ? defaultModel : mainModel);
const researchReviewProvider = (process.env.RESEARCH_REVIEW_PROVIDER || 'auto').trim().toLowerCase();
if (!['auto', 'openrouter', 'google'].includes(researchReviewProvider)) {
  throw new Error('RESEARCH_REVIEW_PROVIDER: допустимы auto, openrouter или google');
}
function requireOpenRouterConfig(setting) {
  if (!aiKey?.trim()) {
    throw new Error(`${setting}=openrouter требует OPENROUTER_API_KEY или AI_API_KEY`);
  }
  if (!usesOpenRouter) {
    throw new Error(`${setting}=openrouter требует AI_BASE_URL=https://openrouter.ai/api/v1`);
  }
}
if (voiceTranscriptionProvider === 'openrouter') requireOpenRouterConfig('VOICE_TRANSCRIPTION_PROVIDER');
if (researchReviewProvider === 'openrouter') requireOpenRouterConfig('RESEARCH_REVIEW_PROVIDER');

// Собираем ключи для Native Google (Fallback или Search)
const geminiKeys = [];
if (process.env.GOOGLE_GEMINI_API_KEY) geminiKeys.push(process.env.GOOGLE_GEMINI_API_KEY);
let i = 2;
while (process.env[`GOOGLE_GEMINI_API_KEY_${i}`]) {
    geminiKeys.push(process.env[`GOOGLE_GEMINI_API_KEY_${i}`]);
    i++;
}
if (researchReviewProvider === 'google' && !geminiKeys.some(key => key.trim())) {
  throw new Error('RESEARCH_REVIEW_PROVIDER=google требует GOOGLE_GEMINI_API_KEY');
}

console.log(`[CONFIG] Загружено ключей Gemini (Native): ${geminiKeys.length}`);

module.exports = {
  // === TELEGRAM ===
  telegramToken: process.env.TELEGRAM_BOT_TOKEN,
  version: packageInfo.version,
  botId: parseInt(process.env.TELEGRAM_BOT_TOKEN.split(':')[0], 10),
  adminId: parseInt(process.env.ADMIN_USER_ID, 10),
  
  // === OPENROUTER / API (Основной канал) ===
  aiBaseUrl,
  aiKey,

  // === АКТУАЛЬНЫЕ МОДЕЛИ (АВГУСТ 2026) ===

  // 1. УМНАЯ (Ответы в чате)
  mainModel,
  
  // 2. ЛОГИКА (Анализ, реакции, проверки)
  // Free версия недоступна, используем эффективную платную
  logicModel: 'google/gemma-3-27b-it', 

  // === ПОИСК (RAG или NATIVE) ===
  // Варианты: 
  // 'tavily'     -> Использует Tavily API (RAG). Лучший вариант для сторонних моделей.
  // 'perplexity' -> Использует модель Sonar через OpenRouter (RAG).
  // 'google'     -> Переключается на нативный Google API с встроенным поиском (Tools).
  // Если в .env не задано, по умолчанию используем 'tavily'
  searchProvider: process.env.SEARCH_PROVIDER || 'tavily',  
  researchModel,
  researchReviewProvider,
  quickWeatherNoncommercial: process.env.QUICK_WEATHER_NONCOMMERCIAL === 'true',
  
  // Настройки провайдеров
  tavilyKey: process.env.TAVILY_API_KEY,
  perplexityModel: 'perplexity/sonar', // Актуальный алиас

  // === GEMINI NATIVE (FALLBACK / SEARCH) ===
  geminiKeys: geminiKeys,
  googleNativeModel: 'gemini-2.5-flash-lite', 
  voiceTranscriptionProvider,
  voicePrimaryModel: process.env.VOICE_PRIMARY_MODEL || 'gemini-3.1-flash-lite',
  voiceFallbackModel: process.env.VOICE_FALLBACK_MODEL || 'gemini-3.5-flash-lite',
  voiceSummaryTimeoutMs: positiveNumber(process.env.VOICE_SUMMARY_TIMEOUT_SECONDS, 45) * 1000,
  autoTldrEnabled: !/^(?:false|off|0)$/i.test((process.env.AUTO_TLDR_ENABLED || '').trim()),
  autoTldrThreshold: Math.floor(positiveNumber(process.env.AUTO_TLDR_THRESHOLD, 900)),
  fallbackModelName: 'gemini-2.5-flash-lite',
  contextSize: 30,

  // === ПОТОЛОК ВЫВОДА МОДЕЛИ ===
  // Раньше было 3500 — длинные ответы рвало на полуслове (особенно с блоком «Источники»).
  // Telegram rich (sendRichMessage) держит ~32k символов, а модели — до 64k токенов,
  // так что даём простор, чтобы большие сообщения доходили целиком. Это лишь ПОТОЛОК:
  // платим только за реально сгенерированные токены, модель сама останавливается раньше.
  maxOutputTokens: 16000,

  // Потолок длины описания-памяти картинки (символы). Подробное описание оседает в
  // истории чата и едет в контексте, пока картинка в окне, — поэтому потолок конечный.
  // ~1500 ≈ хороший абзац-полтора. Под скрины с большими таблицами текста можно поднять.
  imageDescMaxChars: 1500,

  // === НАДЁЖНОСТЬ ХРАНИЛИЩА ===
  backupIntervalMs: positiveNumber(process.env.BACKUP_INTERVAL_HOURS, 24) * 60 * 60 * 1000,
  backupRetention: Math.floor(positiveNumber(process.env.BACKUP_RETENTION, 14)),

  // === ВНЕШНИЙ КОНТЕНТ ===
  youtubeTranscriptMaxChars: Math.floor(positiveNumber(process.env.YOUTUBE_TRANSCRIPT_MAX_CHARS, 100000)),
  youtubeGeminiModel: process.env.YOUTUBE_GEMINI_MODEL || 'gemini-3.5-flash-lite',
  youtubeGeminiTimeoutMs: positiveNumber(process.env.YOUTUBE_GEMINI_TIMEOUT_SECONDS, 45) * 1000,
  youtubeGeminiCacheTtlMs: positiveNumber(process.env.YOUTUBE_GEMINI_CACHE_HOURS, 6) * 60 * 60 * 1000,
  officeTextMaxChars: Math.floor(positiveNumber(process.env.OFFICE_TEXT_MAX_CHARS, 100000)),
  officeExpandedMaxBytes: Math.floor(positiveNumber(process.env.OFFICE_EXPANDED_MAX_MB, 32) * 1024 * 1024),

  triggerRegex: /(?<![\p{L}\p{M}\p{N}\p{Pc}])сыч(?![\p{L}\p{M}\p{N}\p{Pc}])/iu,
};
