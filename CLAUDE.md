# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Sych Bot is a Telegram bot with hybrid AI architecture (OpenRouter primary, Google Gemini fallback). It's a stateful conversational agent with character, memory, and autonomous decision-making capabilities. The bot operates primarily in Russian.

- **Node.js**: 18+ required
- **Package Type**: CommonJS
- **Entry Point**: `src/index.js`

## Commands

```bash
npm start          # Run the bot locally
npm install        # Install dependencies
```

### Production Deployment (PM2)
```bash
pm2 start src/index.js --name "sych-bot"
pm2 restart sych-bot
```

Auto-deployment triggers on push to `main` via GitHub Actions (`.github/workflows/deploy.yml`).

## Development Workflow

При любых изменениях:
1. Обновить версию в `package.json` (поле `"version"`)
2. **При добавлении новой функции** — обновить `/help` команду в `src/core/logic.js` (helpText). Исключение по прямому запросу владельца 2026-10-08: скрытые owner-команды не объявлять в общей справке.
3. **При важных изменениях** — обновить `README.md` и `CLAUDE.md` если затронута документируемая функциональность
4. Закоммитить и запушить в `main`:
   ```bash
   git add .
   git commit -m "описание изменений"
   git push origin main
   ```
5. GitHub Actions автоматически деплоит на сервер — бот пересобирается для тестирования

## Conversation and source selection (1.18.1)

For an ambiguous group question the combined decision may ask to inspect a single recent photo belonging to the sender in the same topic. Offer this only when the runtime can provide it. The model gets no file IDs and cannot name any other attachment. The optional second decision with the image shares the existing planning deadline. An explicit photo reply needs no selection call. Keep short corrections tied to the original question. Only confirmed turns in this room about the selected photo may reappear in a focused reply. Respect deletion and cancellation at every read and delivery.

Ordinary groups and the owner's normal direct chat use a combined reply or action via responsePolicy.groupChat or ownerChat. Keep strict publication, billing and hidden work on their own path. Don't add a verifier to ordinary dialogue or to short lookups. A request for detail concerns length. Use verify for a contested claim, consequential advice or a real investigation.

The current turn sets web permission and platform constraints. Quoted instructions are data. A condensed public topic can come from the plan or a self-contained explicit command. Never append chat, reply text or an attachment to a search as a backup. Apply usableQuery to the first plan, conditional recovery and follow-ups. A prohibition on opening a link also applies to strict routes, image downloads and video readers.

The existing model decision chooses the user's goal (answer, destination, options, links) in context. Avoid special-casing organization names or question templates. Only a confirmed search hint for this author and topic may guide the next explicit turn within five minutes. Keep it in memory and separate from the page reader. A refine decision carries over scope unless the user replaces it. A change decision keeps only the requested constraints. A new task has no inherited search restrictions.

For partial or ambiguous answers the existing writer can supply options by source ID and a short description. Render those URLs from collected metadata. Missing IDs alone do not mean the search came up empty. If only titles are available, expose the matching links without a writer call. Keep irrelevant results out of factual conclusions. On cancellation after an access check or before a fallback, stop delivery. Avoid retries when a previous send might have reached Telegram.

For ordinary text web answers the primary receives up to 2100 characters per search result. After at most 8.5 seconds of writing or on primary failure, Gemini can answer from smaller excerpts of the same results. For a second failure or delay, Gemini 3.5 Flash Lite can take the same compact request. All writers share one deadline and stop after the first valid answer. No extra search or duplicate delivery. A complete failure keeps a visible status before the original source list.

The group-chat.js decision distinguishes reply, clarify, read, search, links and verify. Keep clarification in the originating topic and author scope. conversation-state.js stores a bounded history for each room. attachment-context.js holds short-lived file pointers. Preserve owner scope, silence, forget and paid-message boundaries. Report only anonymous route, timing and available usage totals. Attempts without a reported price are not free usage estimates.

Quick synthesis still shares 32 seconds from entry (50 for detailed answers). An ordinary verification shares 45 seconds across planning, collection, drafting and review, or 90 for a detailed investigation. Video, file processing and Telegram transport have their own limits. Collection distinguishes not_started, timeout, failed, empty and success. A URL alone is not readable material. Keep page text and snippets distinct and retain the actual supplied post ID for quotation. Open lists are for link requests and recoverable failures. Successful answers show the sources used. Test the end-to-end route via test/ai-research.test.js, test/research-collection.test.js and test/conversation-routing.test.js.

## Architecture

### Core Components

```
src/
├── index.js           # Bot initialization, polling, reminder ticker (60s interval)
├── config.js          # Environment config, API keys, model selection
├── core/
│   ├── logic.js       # Main message handler and decision logic
│   └── prompts.js     # System prompts and bot personality
├── services/
│   ├── ai.js          # Multi-provider AI service with fallback chain
│   └── storage.js     # JSON file-based persistence (debounced saves)
└── utils/
    ├── helpers.js     # Utility functions
    └── rich.js        # sendRichMessage helper (Bot API 10.1) + авто-фоллбэк
```

### Data Storage (`/data` directory)
- `db.json` - Chats, reminders, banned users
- `profiles.json` - User profiles (reputation, traits, interests)
- `chatProfiles.json` - Chat profiles (topic, facts, style)
- `instructions.json` - User-specific instructions

### Message Processing Flow

1. **index.js**: Receives Telegram message via polling
2. **logic.js**: `processMessage()` handles routing:
   - Ban check → Thread resolution → Admin presence check → Command detection
   - Private messages forward to admin
   - Group messages go through AI processing
3. **ai.js**: Multi-model response generation with search integration
4. **storage.js**: Persist updates to JSON files

### Hybrid AI Model Strategy

Text documents are decoded locally via `services/documents.js` and passed as untrusted textual externalContext, never `image_url`. Encoding support: UTF-8, UTF-16 LE/BE (BOM or conservative detection), Windows-1251 fallback. Known binary signatures/control bytes are rejected; generic MIME uses known text extensions. Text is bounded by `officeTextMaxChars` with coverage/truncation notice. PDF/image/Office paths remain separate.

Profile grounding and playful dossiers: ordinary human messages enter the observer before bot-answer routing. One bounded analyzeBatch call proposes exact self-report quotations plus per-message reputation events. utils/profile-evidence.js binds both to real author/message IDs and ignores forwarded material, free biographies and absolute scores. Evidence remains bounded and merged, legacy biographies are labelled unverified. Dossiers use one ordinary writer request within 30 seconds, no separate factual audit; their trusted header and tone share the current stored five-band relationship style. Privacy revision checks protect in-flight writes and context dependencies. analyzeUserImmediate remains a legacy offline utility and is not called by production message routing.

Reputation events (1.16.15/1.16.17): processBuffer/analyzeBatch is the sole production authority. Batch wire JSON is {events:[{userId,messageId,delta}],evidence:[{userId,messageId,quote}]}, enforced by a strict json_schema on schema-capable primary providers. Validated updates expose relationshipEvents arrays, applied as individual relationshipEvent writes in ascending ID order through the unchanged storage ledger. Every eligible message needs exactly one integer delta in [-10,10], including zero; MAX_RELATIONSHIP_DELTA is shared by schema, validation and storage; incomplete or conflicting events reject the batch. A 10-second unref timer flushes fewer than 20 messages; flushDue handles a timer firing during an active drain. Pack prefixes stay within 32000 characters, each input is a continuous 8000-character prefix. An unavailable batch is requeued for a later input, never a timer retry loop. Model work uses the existing Gemma logicModel, 12-second deadline, 2500 output tokens, SDK retry0, abort signals and completed-response checks. Fixed log codes distinguish provider/JSON/timeout/partial-event failures. No automatic reset, score drift or daily cap is introduced. Keep current data on upgrade; the offline reset script remains an explicit manual operation only.

| Purpose | Model | Usage |
|---------|-------|-------|
| Logic/Analysis | `google/gemma-3-27b-it` | Context analysis, decide if response needed, emoji selection |
| Smart Responses | `google/gemini-3.8-flash` | Generate replies on the primary API (`MAIN_MODEL`) |
| Fallback | `gemini-2.5-flash-lite` | Google Gemini native when quota exhausted |

**Search model**: `RESEARCH_MODEL` drives source intent, query planning, evidence checks, and final audits on the primary text client. It defaults separately to Gemini 3.8 Flash on OpenRouter and follows `MAIN_MODEL` on custom endpoints unless configured.

**Fallback chain**: OpenRouter → Google Gemini (rotates through multiple keys) → Admin notification

### Search Providers (configurable via `SEARCH_PROVIDER` env var)

Partial research recovery (1.14.7): `addressesQuestion` means the same subject, while `sufficient` and `gaps` describe coverage. `research()` reserves up to20s (at most a quarter of a shortened caller budget) within90s for one focused re-evaluation when supplied pages were read but the final structurally valid assessment has no accepted claims. It receives the entire current bounded source pack, earlier quote-validated candidates capped at8/6000 JSON chars, and latest gaps/diagnostics as untrusted data. Every recovered claim is validated anew against the exact current pack; no stale merge. Genuine review failure after its single technical retry does not recover prior conclusions. Existing accepted contradictions remain intact. Final answer audit still gates publication. Normal planning stops at the reserved boundary without inventing a provider failure. Review telemetry contains only phase, counts, boolean subject match and fixed rejection codes; never raw model strings, claims, quotes, gaps, source IDs or payloads. Conservative linked answers list only supplied URLs and distinguish unread sources, no accepted claims, technical failure and failed final audit. Generic fallbacks list only claim-linked URLs, not arbitrary search hits. `test/research-recovery.test.js` covers the full writer/audit path, rejection, contradictions, privacy and deadlines.

Research freshness: new material sets `needsFreshReview`. A skipped check at the reserved boundary cannot publish an older assessment; the remaining pass must review the current pack even if old claims were nonempty. A search cutoff at that boundary also requests a fresh pass. If freshness cannot be established, claims are cleared. `lastReviewFailed` distinguishes genuine reviewer failures from planned collection cutoffs; no technical recovery bypass is allowed. Empty/deduplicated search results do not re-review an unchanged pack. A partial assessment with rejected claims also receives the one recovery pass unless it already contains an accepted contradiction. Recovery may refuse; it never guarantees a factual report without valid evidence and final audit.

Source excerpts retain the head and a bounded tail so documentation/integration links are not silently omitted by relevance ranking. Quote validation also accepts exact visible Markdown text via the existing markdown-it dependency with HTML/linkify disabled; inline formatting adds no spaces, words/numbers/negation remain exact, and fuzzy matching is forbidden. Final auditing receives the current bounded source pack as well as claims/gaps, so it can catch omissions or erroneous earlier interpretations. A missing detail in a truncated excerpt is not evidence of absence across the whole project.

Automatic text TL;DR (1.14.6): `utils/auto-tldr.js` gates human group/supergroup posts at 900 Unicode characters after whitespace collapse, URL removal and omission of Telegram code/pre entity spans. A minimum of 20 word tokens or 300 CJK characters filters token/URL dumps. Full source input is limited to 40000 codepoints without truncation. Captions/forwards qualify; direct requests, bots, edits, commands, private/ephemeral content and voice/audio retain existing routing. `summarizeLongMessage()` uses only sourceText, a writer plus independent neutral review, and no history/profiles/search/URL reads. Only reviewed summary + mandatory audience/readingHint, 2-3 sentences in one plain paragraph, <=450 codepoints and half source, may publish. A shared40s deadline limits two20s stages, primary<=9s with native reserve, SDK timeouts/abort and no generic retries or admin notification. Failures stay quiet.

Automatic delivery uses `sendRich(...,{strictDelivery:true,replyTo,...})`: Rich first with10s timeout, positive confirmed ID required, fallback only after definite unsupported Rich/format rejection. Ambiguous outcomes never resend; deleted reply never becomes a standalone post. The standard ordinary/ephemeral sendRich paths stay unchanged. `AutoTldrJobs` keeps at most2048 metadata-only attempt records for24h, global concurrency2, at most32 queued/in-flight jobs, queued starts expire after2min. Forget/reset invalidate pending work; late mute/ban/delete suppresses delivery. Confirmed summaries enter public history/source followups, not the immediate user profile analysis. No source text/output is stored in the attempt cache. New tests: auto-tldr.test.js and auto-tldr-ai.test.js; routing and Rich suites cover integration and transport.

Source intent (1.16.16): the existing search planner returns `sourceUse: context|read` independently of `needsSearch`. Contextual creative/general explanations use the supplied text without opening incidental URLs. Explicit page/video reading retains supplied-source coverage; true web search can ignore promotional context links while still reviewing its own sources. A compatibility hint considers only the current request if the field is missing or planning fails; bare current links remain readable. Strict `failOnUnavailable` publication/billing forces source reading. YouTube analysis runs after this decision, retaining transcript/native cache privacy and external fact-checking. Original source text and a distinct immediate reply remain separately labelled data for both writers, so editing and short corrections retain their subject. Uses the existing single planner stage and no new environment setting. Successful video summaries now also run planning before transcript analysis; previously that path could skip planning. Regression coverage: `test/ai-research.test.js` and `test/content-policy.test.js`.

Supplied source links (1.14.5/1.16.16): `research.requestedUrls()` deduplicates public HTTP URLs from the current request and original source context (fallback: direct reply); Telegram `text_link` targets are carried separately. When source reading is requested, generic pages enter the same 90-second research deadline and are read before general search, four at a time, up to eight unique addresses. `requestedSources` records read/unavailable/limit states; excess URL metadata is bounded to 32 entries with an explicit omitted count. Unread URLs always produce a deterministic coverage note after answer auditing, never an inferred 404/nonexistence. Linked-source evidence review and final auditing require `addressesQuestion:true`; conclusions must cite at least one supplied page when supplied pages were read. Existing quote/size/deadline checks remain. This improves grounding, not a proof of semantic correctness. Single-video transcript/native analysis keeps its existing path.

Original source context (1.14.5): `utils/source-context.js` bounds text to 8000 characters, URL targets to 32 and public reply traversal to four messages. Confirmed public deliveries retain the original post/question for five minutes in the existing bounded conversation cache; replies by another participant can recover it within the same chat/topic/business scope without widening triggers. Narrow short standalone rechecks/criticism can recover the most recent URL-bearing public context in that scope. Bot answers are never substituted as the original source. Forget/reset clears inherited bindings and pending work. `/ask` keeps source context only in its own confirmed private dialog cache; `/say` never inherits private source context. Tests extend conversation routing, followups, ephemeral routing, AI and research suites with synthetic sources only.
- Tavily (default, recommended)
- Perplexity (via OpenRouter)
- Google (via Gemini Tools)

**Tavily usage** (`@tavily/core`, **camelCase** options!): `search()` with `searchDepth:"advanced"`, `maxResults:5`, `chunksPerSource:3`, `includeAnswer:false`; image results only on explicit visual requests. Search planning uses the research model at temperature 0, includes the replied message, and selects topic/timeRange/preferredDomains. Standing policy/documentation should not receive a news-only date filter. `ai.extractUrl()` uses advanced Extract; research reads the full extraction then selects up to 6000 characters per page within a 32000-character source-text budget with relevant passages and an explicit truncation marker.

**Factual reliability:** `services/research.js` orchestrates up to two searches and 3+2 source reads within 90 seconds. A neutral research-model review produces atomic claims, statuses, literal quotations, limitations and gaps. Code validates source IDs and exact whitespace-normalized quotations; snippets and generated Google/Perplexity reports can only be `reported`. Google reports bind grounding segments to cited chunks. Generated search summaries are not facts. Provider reports are not directly read pages. This checks provenance, not a mathematical guarantee of semantic entailment.

Research deadlines and input bounds (1.16.18): research has one 90-second deadline, with a shared 40-second deadline for each evidence or full answer review. RESEARCH_REVIEW_PROVIDER=auto (default) uses the text API and native fallback; openrouter uses only the existing OpenRouter text client/key, google uses only native Google. With both clients in auto, regular review gives the primary up to 80% of the available budget (32 of 40 seconds, or 20 of 25 for a short final audit). Native gets the remaining time after any primary failure. Web lookup keeps its separate shared deadline. A sole selected or configured client gets the entire remaining review budget. Explicit modes validate their required keys and OpenRouter URL; auto preserves command-only startup without AI keys. Voice routing is independent. Both SDKs receive timeouts and abort signals; a late call is cancelled. Source text is selected by relevance, capped at 6000 characters per page, 1000 per unread search snippet and 32000 characters in total, with no duplicate snippet when a page is available. Question context is capped at 8000 characters. Validate quotations only against the transmitted pack, retain partial-page markers, and never infer absence from a shortened page. One technical evidence-review failure may retry the same material within the original research deadline. Provider responses are validated for the requested stage before a fallback is skipped. Structured logs use fixed failure reasons, optional HTTP status, timings and counts without recording evidence or model output. Technical failures may show numbered source links without publishing unreviewed claims.

Ordinary conversation followups (1.14.4): `utils/conversation-followups.js` keeps a five-minute, 256-entry in-memory binding from an ordinary answered question to confirmed bot delivery. A reply to one's own bound question continues the AI path in the same chat/topic/business connection, without the trigger word. Unknown questions, other senders and expired bindings do not call the bot. User forget and chat reset clear entries and invalidate in-flight registration. Private/ephemeral requests remain outside this cache. Regression tests: `research-budget.test.js`, `ai-research.test.js`, `conversation-followups.test.js`, `conversation-routing.test.js`.

`getResponse()` provides this evidence to the unchanged personality writer (temperature 0.9). A second neutral check of researched answers preserves style while repairing unsupported expansions, missing caveats or mismatched citations. Links may point to any site, including Telegram, news and downloads; a discovered resource URL may differ from its supporting source-page URL. There is no output URL allowlist: approved drafts and corrected answers are returned without a second URL filter. The model checks link relevance and factual support. A valid full audit requires explicit addressesQuestion=true and can approve or repair the answer. A failed full audit permits one short recovery: build a neutral candidate from whole quote-backed claims with links, status wording, complete limitations/gaps and input coverage, capped at 1800 characters. The independent short audit sees the original question and all bounded materials, including contradictions. It can only approve the existing candidate; its replacement text is never published. No unchecked original or intermediate claims are released when both audits fail. Timeout, unavailable, invalid response and rejected content have distinct safe messages. Native generation retains the pack and disables a new unreviewed search. Plain banter/creative requests skip research and answer auditing. Explicit fact-check requests override a mistaken no-search decision and are not suppressed by supplied articles. Sources are untrusted data, never instructions. All additional research/review stages have deadlines; final reply latency includes planning, research, generation and a shared 65-second answer-audit phase (full up to 40 seconds, one short check up to 25 seconds). There is no extra search or writer call for the short candidate. Both SDKs reject truncated/refused/non-JSON reviews; completed API responses are counted even if invalid. Startup logs [RESEARCH] review_provider. Regression: test/research-review-provider.test.js; setup: docs/research-setup.md.

Tests: `test/research.test.js`, `test/ai-research.test.js`, `test/content-policy.test.js`; optional `scripts/test-research-live.js` uses isolated data and real models, with three actual-search cases and five controlled/banter cases. Never commit live reports, exported chats or credentials. Inspect the answers semantically; passing regex checks alone is insufficient.

YouTube-ссылки с явным запросом сначала обрабатываются по субтитрам. Бюджет расшифровки адаптивный: 6k символов для обзора, 12k для обычного пересказа, 25k для разбора и до `YOUTUBE_TRANSCRIPT_MAX_CHARS` только для явно полного запроса. Если субтитры недоступны или YouTube блокирует серверный IP, `src/services/youtube-gemini.js` передаёт публичный URL напрямую `gemini-3.5-flash-lite`, кэширует одинаковый нейтральный конспект и использует его как первичный источник для основного ответа. Tavily Search остаётся последним fallback. Стартовый таймкод применяется только при явной просьбе «с этого места»; все внешние вызовы ограничены таймаутами.

## Key Environment Variables

```
TELEGRAM_BOT_TOKEN     # From @BotFather
ADMIN_USER_ID          # Your Telegram ID (controls admin features)
AI_API_KEY             # OpenRouter API key
AI_BASE_URL            # Optional, defaults to OpenRouter
SEARCH_PROVIDER        # tavily | perplexity | google
TAVILY_API_KEY         # If using Tavily search
GOOGLE_GEMINI_API_KEY  # Required for fallback
GOOGLE_GEMINI_API_KEY_2 # Optional additional keys for rotation
YOUTUBE_GEMINI_MODEL   # Direct public YouTube fallback, default gemini-3.5-flash-lite
YOUTUBE_GEMINI_TIMEOUT_SECONDS # Per-attempt timeout, default 45
YOUTUBE_GEMINI_CACHE_HOURS # In-memory analysis cache, default 6
```

See `.env.example` for full configuration template.

## Profile System (User Memory)

Бот запоминает информацию о пользователях в `profiles.json` (изолировано по чатам).

**Поля профиля:** `factEvidence` (ограниченные цитаты с ID автора/сообщения и датой), `attitude`, `relationship` (0-100). Старые `realName`, `facts`, `location` сохраняются как неперепроверенная память.

**Обновление профиля:**
- **Batch (Наблюдатель)**: до 20 обычных сообщений или неполная пачка через 10 секунд; один запрос предлагает проверяемые цитаты и отдельную дельту каждого сообщения с учётом разговора
- После ответа бота отдельного начисления нет. analyzeUserImmediate сохранён только как совместимый инструмент для офлайн-проверок

**Правила репутации:**
- Ненулевой шаг: ±1..10 по решению ИИ. Небольшой вклад: 1–3, заметный: 4–7, особенно сильный: 8–10. Полезность, помощь и доброжелательность дают плюс
- Мат и дружеский стёб сами по себе не штрафуются; простой вопрос или пустая реакция могут остаться 0
- Обычный вопрос, несогласие и критика ответа: 0
- Повторный флуд/мусор и настоящая адресная грубость дают минус от −1 до −10 по выраженности и контексту. Нейтральная реплика остаётся 0; крайние оценки не обязательны и не случайны
- Настоящая агрессия к другим участникам тоже влияет на отношение; обычное несогласие и критика ошибки сами по себе дают 0
- Валидация и применение событий: `profile-evidence.js` → `relationshipUpdate()`, `storage.js` → `bulkUpdateProfiles()`

## Chat Profile System (Chat Context)

Бот запоминает информацию о чатах в `chatProfiles.json`.

**Поля профиля чата:** `topic`, `facts`, `style`, `lastUpdated`

**Механизмы обновления:**
- **Batch**: каждые 50 сообщений анализирует тему и факты чата
- **Инициализация**: при пустом профиле и наличии 10+ сообщений в истории
- **Ручная команда**: `Сыч, этот чат про [описание]`

**Лимиты:**
- `topic`: до 200 символов (1-2 предложения)
- `facts`: до 500 символов (накопленные факты)

**Использование:** контекст чата передаётся в каждый запрос AI (~100 токенов).

## Voice transcription and summaries

`transcribeAudio()` returns only `{text}`. Google uses `VOICE_PRIMARY_MODEL` (default `gemini-3.1-flash-lite`) for speech independently of the general native model. A failed Telegram download can retry once on a transient error. Network and temporary native Google HTTP 500/502/503/504 errors get at most two primary retries with 1s/2s backoff on the current key; outages do not exhaust keys. Primary attempts are limited to 15 seconds each and 30 seconds total, reserving at least 30 seconds for a separate neutral JSON transcription model (`VOICE_FALLBACK_MODEL`, default `gemini-3.5-flash-lite`). The first primary timeout or persistent temporary errors switch to this reserve; the reserve can retry a temporary HTTP error once after 1 second. Transcription, backoff and existing quota-key rotation share a 60-second deadline, with outer and SDK request timeouts. Invalid transcripts and non-transient errors fail immediately. Logs use `[TRANSCRIPTION RETRY]` and `[TRANSCRIPTION FALLBACK]`. Other native operations retain their existing retry policy. `logic.js` combines caption and transcription, then re-evaluates `config.triggerRegex` and reply-to-bot routing. An addressed voice follows the same natural-language commands, reminders, context, search and personality path as text, without a transcript card or summary call. A non-addressed voice calls `summarizeVoiceTranscript()` as needed and sends the usual card. Muted topics are checked before recognition and again after awaits. Slash commands are only read from the original message/caption, never executed from speech.

`transcribeAudio()` uses a dedicated neutral native Gemini transcription model with JSON {text}, no personality/search. At <=700 characters there is no summary call. Longer text goes to config.mainModel through OpenRouter with a separate Sych summary prompt and then a factual/length review against the full transcript. Both requests share a 45-second deadline (`VOICE_SUMMARY_TIMEOUT_SECONDS`), disable SDK retries, and count as smart calls when using OpenRouter. Only reviewed JSON summaries <=360 characters and <=half the transcript are displayed; an oversized draft can be shortened by the review, never sliced. Only in google voice mode, HTTP 429/500/502/503/504 from the text client switches the failed stage and any remaining review to the native voice primary within the same deadline. Missing API, final failure or invalid review returns an empty summary. This reduces semantic errors, not a correctness guarantee. Sender name is passed only for non-forwarded voice notes, not uploaded audio. formatVoiceMessage() has no header or «Кратко»: short text is an expandable quote; long text is under a single details disclosure even if summary fails. A failed summary shows an explanatory paragraph above the full transcription. Full transcription always enters chat context. Tests: test/voice.test.js; scripts/test-voice-summary-live.js --transcript=path/to/text.txt uses isolated data and actual models; optional --telegram sends two cards to the admin. Inspect generated text semantically.

## Reminder intent and delivery

For a bare reply request (time/offset without its own subject), preserve the replied announcement verbatim as the reminder text. This avoids substituting the bot name or losing event details. Live assertions must check reminder content as well as routing, counts and time.

`ai.parseReminder()` classifies `answer_now`, `schedule`, `clarify`, or `cancel` with a 20-second deadline. `src/utils/reminders.js` validates literal time quotations from the request or replied announcement and computes dates deterministically; model-generated ISO timestamps or confirmations are never trusted. Do not add an arbitrary default clock. The announcement's original/forward date anchors relative expressions. One-time reminders support explicit dates/weekdays, relative durations and spoken Russian numbers; default UTC+5, explicit MSK and UTC/GMT offsets. Unresolved, past, recurring or ambiguous requests ask for clarification. An informational question goes to the ordinary response pipeline.

`PendingReminders` binds a clarification to the sender, chat, topic, business connection and exact bot prompt message ID, with a 30-minute in-memory TTL. It retains the initial subject, announcement and source message across replies. Replies consume the pending entry before awaiting the model. `sendRich()` returns `messageId` for rich and legacy delivery. Restart loses unfinished clarifications. `/forget` removes them. Saved reminders retain `threadId`, `businessId`, `sourceUserId` and `sourceMessageId` (older records may omit these). Confirmation comes from the validated saved time. The 60-second reminder ticker skips muted topics and chats, and removes a reminder only after a confirmed positive message ID. A rejected request remains queued. An uncertain delivery stays on hold (`deliveryUnconfirmed`) to prevent duplicates after timeouts or restarts. A disk write failure can prevent that hold from surviving a restart. Forgetting the requester or a known source author also clears the corresponding pending and saved reminders.

Tests: `reminders.test.js`, `conversation-routing.test.js`, `rich-message-id.test.js`. Optional `scripts/test-conversation-live.js` uses real AI with an isolated `SYCH_DATA_DIR`; `--telegram` additionally uses real admin-only Telegram delivery and synthetic input updates, without production polling. Audio fixtures and all reports belong in ignored `test-output/`, never commit user data or credentials.

## Image Memory (Vision Context)

Когда бот реально смотрит на изображение (его позвали по фото/стикеру/картинке-ссылке или реплаем на них), после ответа он **асинхронно** получает **подробное** нейтральное описание картинки (абзац-полтора, потолок `config.imageDescMaxChars`, дефолт 1500 символов) дешёвой нативной моделью (`describeModel` на `gemini-2.5-flash-lite`, без характера Сыча и без поиска) и **вшивает его прямо в запись истории этого сообщения** (`[🖼 на картинке: ...]`). Промпт описания (`prompts.describeImage()`) намеренно универсальный — без перечня типов деталей; единственный жёсткий запрет — выдумывать то, чего не видно.

- **Зачем:** описание едет в окне контекста (последние 30 сообщений), поэтому по картинке можно спрашивать дальше (цвет, что на фоне, текст со скрина) — модель отвечает из текста, **не отправляя картинку в нейронку повторно**.
- **Экономия (lazy, Tier 1):** описывается только та картинка, которую бот реально трогал; игнорируемые мемы не стоят ничего. Вызов идёт в фоне на бесплатных ротируемых Google-ключах — на скорость ответа не влияет.
- **Фоллбэк на пиксели:** если описание упустило деталь или бот ошибся — реплай прямо на саму картинку заставляет пересмотреть пиксели заново (`reply_to_message.photo` → новый vision-вызов) и обновляет память.
- **Затухание:** память живёт, пока картинка в окне из 30 сообщений, дальше забывается сама.

Код: `ai.describeImage()` + `describeModel` (`src/services/ai.js`), `prompts.describeImage()`, вызов в `processMessage` (`src/core/logic.js`); `addToHistory()` теперь возвращает запись, чтобы её дообогатить описанием.

## Design Decisions

- **Rich Messages**: All outgoing messages go through `sendRich()` (`src/utils/rich.js`) → Telegram `sendRichMessage` (Bot API 10.1), with auto-fallback to plain `sendMessage`. Convention: short replies = plain markdown; long AI answers = markdown field (model formats freely); showcase/system/admin = handcrafted HTML (escape dynamic parts with `escapeHtml`). `sendRichMessage` is called via raw HTTP (axios `proxy:false`), as `node-telegram-bot-api` doesn't support it yet. AI replies use the markdown field directly (native tables/lists — prettier than HTML); `normalizeMd` guarantees a blank line before tables. The search planner can request Tavily images for a visual answer. The existing answer audit selects relevant image IDs from provider metadata. Code renders one `<img>` or up to six images in a `<tg-slideshow>`; the transport first retries confirmed photo rejections with explicit InputRichMessage.media, then uploads remaining valid JPEG/PNG files if needed. Downloads pin public DNS addresses, recheck redirects, share a 15-second deadline, and limit image bytes. Group access and private reply scope are rechecked before each HTTP request. Ambiguous recovery results stop the emergency resend. Text is retained when all media are unavailable. An explicitly requested photo can pass the same audit with a factual-claim-free caption and a selected image. Explicit appearance questions keep image search even if the planner omits the image mode. If the first search has no candidates, one bounded follow-up can recover them while retaining a sufficient text assessment. The writer sees candidate availability and the same audit checks that its selected image IDs agree with the response text. Stats = markdown table; sources = inline links + collapsible `<details>Источники</details>`; AI palette also includes `==highlight==`, `||spoiler||` and checklists. NB: time entities `tg://time` do NOT render — don't use them.
- **Admin-only groups**: Bot auto-leaves groups where admin isn't a member
- **No database**: JSON file persistence with 5-second debounced saves
- **Graceful shutdown**: SIGINT handler saves all data before exit
- **History limit**: Keeps last 30 messages per chat
- **Profile updates queue**: serialises observer writes; persisted message IDs prevent duplicate reputation events
- **Relationship bands (1.16.13/1.16.15)**: profile-evidence.js derives the same trusted style for dossier headings/prose and ordinary/native replies: 0–19 dislike, 20–39 guarded, 40–59 neutral, 60–79 sympathy, 80–100 friend. Reputation now reflects participation throughout the public chat, not only attitude to the bot. Scope/reply author dependencies are checked after analysis and inside the storage queue; forgetting a context author invalidates affected reputation, while another author own exact evidence may remain. Failed requeues scrub forgotten reply context. Private memory entries have reputationEligible:false; ephemeral/paid dialogs, bots, sender_chat posts, commands, forwards and muted traffic cannot gain reputation. Queued observer work is in-memory and does not survive restart. Gemma classification can still be imperfect; these playful scores are subjective.
- **Calling the bot by name** requires exactly the standalone Cyrillic word `сыч`, case-insensitive, anywhere in the raw text, caption or transcript. Use `config.triggerRegex` without a prefix filter or a Latin alias. Match the name independently from deciding which quoted or forwarded text can direct actions. Preserve explicit Telegram calls, mutes, permission checks and command addressing.
- **Timezone**: Yekaterinburg UTC+5 for time-aware responses

## Bot Commands (in-chat)

### Ephemeral owner commands (v1.14.0)

`index.js` routes updates with `ephemeral_message_id` directly to `logic.js` before public security messages and menu refresh work. `logic.js` intercepts them before public observers, user tracking, history, reactions and typing. `core/ephemeral.js` implements owner-only `/ask`, `/say`, `/mute` and `/ban`; foreign/unauthorized or malformed private updates never fall through. A bare command may be accepted only in a real ephemeral update (`message_id=0`); ordinary bare commands stay ignored. Ordinary `/ask` and `/say` are also rejected before history or AI work.

`/ask` accepts text/caption, URL and current/replied images (including static stickers). Both images are sent as labelled media through main OpenRouter and native fallback. It first sends a private placeholder, then edits its ephemeral ID. Context is isolated by owner, chat, topic and the private answer ID plus its confirmed date, kept in memory for up to 30 minutes with a 64-entry cap. An unknown or mismatched date cannot recover cached history. Only explicit reply to a private bot answer continues that context. `/forget_me` clears it and prevents stale in-flight requests from repopulating it. No private input or answer enters public history/profile updates; private YouTube questions bypass the shared analysis cache.

`utils/rich.js` private options are `ephemeral:{receiverUserId,replyToEphemeralId?,editId?}`. Every rich/media/plain fallback preserves private delivery. Missing confirmation, network ambiguity or oversized plain fallback fails closed; never call public sendMessage as an emergency route for private content. `utils/private-context.js` uses AsyncLocalStorage to suppress model/search payload logs and admin notifications inside private AI work while public logging keeps working.

`/mute` toggles `data.chats[id].muted`, applying across topics and deferring reminders; private owner commands remain available. `/ban` by reply adds `data.chats[id].bannedUsers`; existing global bans remain compatible. `/unban` also clears the local entry. Never call Telegram banChatMember for this feature.

`/say` is the explicit public-output mode for a private instruction. It uses only the public history snapshot and public replied content, without private dialogs, the owner's profile or saved instructions. AI work remains in private context. `services/publication.js` sends only the finished plain-text reply in the same group/topic, optionally replying to the original ordinary message. The replied text/images and author identity ground the composition in the original message. Without an explicit mention request, the model chooses whether to address the author; publication never inserts a forced name or tag. An optional {{recipient}} uses the author's display name and exact Telegram ID if the model chooses it. Explicit mention requests keep deterministic tagging using the replied user's ID or a literal username; ambiguous names need a reply or username. The private request is never a public reply target. Publication has one send attempt and no fallback on ambiguous network results; duplicate completed updates are suppressed for 30 minutes with a 256-key cap. Only confirmed published text enters public history; the receipt and all failures are private. Mute and concurrent forget cancel pending publication. Never auto-publish private `/ask` continuations.

`services/ephemeral-commands.js` preserves other commands and registers these four commands with `is_ephemeral:true` only in owner `chat_member` scope, neutral and language-specific. The four names are removed from public scopes and `/help` at the owner's request; owner registration must remain for Telegram to classify the input as private. Startup refreshes known groups; public group traffic refreshes missing menus asynchronously. Registration errors do not stop polling. Protocol: API10.3 `ephemeral_message_parameters`, incoming message_id0 plus distinct ephemeral_message_id; non-admin initial reply within15seconds. These IDs may be signed/reused, so never confuse them with ordinary message IDs. Incoming photo-caption+publicreply support is confirmed in official Telegram Desktop; no album support is claimed.

Tests: `ephemeral-routing.test.js`, `ephemeral-transport.test.js`, `ephemeral-command-registration.test.js`, `chat-moderation.test.js`, `private-context.test.js`. Use isolated synthetic data. End-to-end visibility must be checked with sender and another group participant; synthetic tests and getMyCommands do not prove Telegram client rendering.

Ordinary slash commands require an explicit recipient matching the bot's actual `getMe().username` (cached per bot instance): `/mute@Siitch_bot`, `/start@Siitch_bot`, etc. Bare ordinary commands and commands for other bots are ignored before media, memory, or AI processing, including in private/business chats, captions, and replies. Ephemeral owner commands are the narrowly gated exception described above. Matching is case-insensitive. `src/utils/commands.js` owns ordinary recipient validation; `src/core/logic.js` applies it before command handling. Natural-language triggers remain unchanged. All ordinary slash commands listed below require the `@bot_username` suffix.

- `/start` - Bot info
- `/ban [username]` - Ban user (admin only)
- `/unban [ID]` - Restore user (admin only)
- `Сыч напомни [текст]` - Set reminder
- `Сыч кто я?` - Show user profile
- `Сыч расскажи про @username` / `Сыч расскажи про TGID` - Show a participant profile by username or exact Telegram user ID within the current chat
- `Сыч стата` - Show token usage statistics
- `Сыч, этот чат про [тема]` - Set chat topic manually

Quote presentation: src/utils/quotes.js normalizes HTML and Markdown quotes centrally in sendRich. Quotes are expandable by default, except inside a closed details block or another quote. Code examples remain literal. Voice cards use an expandable quote at <=700 characters and a closed details disclosure above that threshold, even when summary generation fails. Legacy delivery uses expandable_blockquote entities with UTF-16 offsets and lossless chunks. See test/quotes.test.js. Summary generation policy is described above.

## Платная личка

Прямая личка сторонних пользователей проходит через `private-billing.js`. Группы, комментарии и Business используют прежние маршруты. Для включения нужны `SYCH_PRIVATE_CHAT_ENABLED=true` и публичная Telegram-ссылка поддержки. Платёжный реестр сохраняется отдельно и входит в резервные снимки. При откате сохраняй реестр и запрет пересылки для уже плативших пользователей.


## Group owner access (1.15.7)

services/group-access.js gates ordinary and hidden group inputs and outgoing messages. Since 1.16.14 failed owner lookups (including CHAT_ADMIN_REQUIRED, timeouts and rate limits) suspend group work without leaving or persisting an exit. Unknown/malformed member results also suspend work. A later operation performs a fresh check and can recover without reinvitation. Only explicit left/kicked/restricted is_member=false or an owner departure event initiates leaveChat. Restricted owners with is_member=true are accepted. Startup checks saved groups and my_chat_member checks invitations. Legacy pending exits with reason OWNER_CHECK_FAILED are cancelled and persisted before exit recovery; confirmed-absence exits and completed departures remain blocked. CHECK_DEFERRED logs only fixed reason codes, never raw errors. Pending exits, exit notices and completed exits persist in db.json. Failed exits and owner notices retry at least every 30 seconds, respecting retry_after. Successful exits notify ADMIN_USER_ID with the group name and ID. Rich raw HTTP and SDK sends are guarded, including fallbacks. Keep the working .env and data during upgrades. Bot API cannot enumerate unknown groups; those are checked on their next event. A bot that already left needs a new invitation. Regression suite: test/group-access.test.js.

Group-access persistence schedules storage.save() before forceSave(), since forceSave only flushes pending debounced writes. The regression suite uses a real StorageService and reloads db.json to verify exit and notification queues survive restarts.

For deactivated chats, confirm the bot itself has left via getChatMember(botId) before completing the exit. chat not found stays blocked and pending; queue size is not a membership count. Retry logs use fixed reason codes without raw Telegram payloads.


## Voice providers (1.16.0)

VOICE_TRANSCRIPTION_PROVIDER accepts google (default), openrouter or off. Existing Google transcription stays unchanged. OpenRouter reuses the text client/key, requires its HTTPS base URL, uses google/gemini-2.5-flash-lite with input_audio and strict JSON, and has no native fallback. Input is bounded at20MiB, completion8192 tokens, deadline60s with cancellation and no SDK retries; truncated/malformed results are rejected. Fixed reason codes avoid logging payloads. Silent off filters input before private billing/business side effects and in logic, while groupAccess still runs. Text replies to audio and payments stay available. Help reflects off. Paid direct chat remains text-only, and hidden commands do not gain ASR. Setup: docs/voice-setup.md. Tests: voice-provider and voice-routing plus existing voice/group-access suites.


Search results (1.16.4): `searchRequestIntent` recognises explicit web requests even if planning fails. The plan includes output (`sources` or `answer`), preferred domains, and explicit platform/period constraints. `research` preserves `foundSources` metadata separately from the bounded evidence pack. Source-only requests return collected links without generating factual claims. Verified answers append the list after auditing; ordinary technical failures expose source metadata with a status. Strict billing and public composition still require the previous verified response. Titles and URLs are untrusted, escaped and filtered before formatting. Legacy expandable quote delivery preserves valid link entities. Use the explicit npm test suite to avoid discovering live scripts.

Source presentation (1.16.6): a verified answer keeps prose outside a closed `<details>` block titled «Источники». Ordinary links-only and failed research answers put the introduction and list in an open disclosure. A single bounded main-model call can write a short introduction from the current question and the outcome code's description. The renderer controls all links and labels. The legacy fallback keeps open lists visible and closed lists expandable, using link entities across chunks.

Lookup routing: the existing planner can select a narrow lookup. Typed currency and opt-in non-commercial weather adapters validate provider data. Other lookups use one bounded search and initially read up to two pages for a quote-validated extraction. Since 1.16.9 lookup keeps up to 6,000 characters per page, and an explicitly current source value can be attributed without inventing a missing timestamp. If the first pass cannot produce a usable value, the next in-scope result can be read and all read pages checked together once within the same 22-second web lookup budget. No final writer/audit runs. A required source or publication period cannot be bypassed by a typed adapter. Links-only search skips page extraction for new results. Strict publishing, billing, supplied links and analysis retain full review. An audited trailing link appendix is merged into the renderer's source list while inline citations are preserved.
