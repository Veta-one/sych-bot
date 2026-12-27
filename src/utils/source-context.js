const { instructionText, withoutQuotes } = require('./content-policy');
const MAX_SOURCE_CHARS = 8000;
const MAX_SOURCE_URLS = 32;
const MAX_REPLY_DEPTH = 4;
const MAX_SCAN_CHARS = 32000;

function publicChain(message, botId) {
  const chain = [];
  const visited = new Set();
  const chatId = message?.chat?.id;
  const topicId = message?.message_thread_id;
  const businessId = message?.business_connection_id;
  for (let current = message; current && chain.length < MAX_REPLY_DEPTH; current = current.reply_to_message) {
    if (visited.has(current) || current.ephemeral_message_id !== undefined
      || (current.chat?.id != null && chatId != null && String(current.chat.id) !== String(chatId))
      || (current.message_thread_id != null && topicId != null && String(current.message_thread_id) !== String(topicId))
      || (current.business_connection_id != null && businessId != null
        && String(current.business_connection_id) !== String(businessId))
      || current.from?.is_bot || (botId != null && String(current.from?.id) === String(botId))) break;
    visited.add(current);
    chain.push(current);
  }
  return chain.reverse();
}

// A later recheck can scan the cached post text as well as its URL list.
// Retain the quoted words as data without turning any quoted URL into a target.
function sourceDataText(message) {
  const raw = String(message?.text || message?.caption || '');
  const masked = withoutQuotes(instructionText(message));
  if (raw === masked) return raw;
  return raw.replace(/https?:\/\/[^\s<>"']+/gi, (url,offset) =>
    masked.startsWith(url,offset) ? url : '[ссылка внутри цитаты]');
}

function collectUrls(message, append) {
  const text = withoutQuotes(instructionText(message).slice(0, MAX_SCAN_CHARS));
  for (const match of text.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
    let url = match[0].replace(/[.,;!]+$/, '');
    const pairs = { ')': '(', ']': '[', '}': '{' };
    while (pairs[url.at(-1)]) {
      const closing = url.at(-1);
      const opening = pairs[closing];
      if (url.split(closing).length <= url.split(opening).length) break;
      url = url.slice(0, -1).replace(/[.,;!]+$/, '');
    }
    append(url);
  }
  const original = String(message?.text || message?.caption || '').slice(0, MAX_SCAN_CHARS);
  const entities = message?.text ? message.entities : message?.caption_entities;
  for (const entity of Array.isArray(entities) ? entities.slice(0,256) : []) {
    if (entity?.type !== 'text_link') continue;
    if (original !== text) {
      const { offset, length } = entity;
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length <= 0
        || offset + length > text.length || text.slice(offset,offset+length) !== original.slice(offset,offset+length)) continue;
    }
    append(entity.url);
  }
}

function isSourceRecheck(message) {
  if (!message || message.reply_to_message || message.ephemeral_message_id !== undefined
    || message.chat?.type === 'private' || message.photo || message.document || message.video
    || message.voice || message.audio || message.sticker) return false;
  const text = instructionText(message).trim();
  if (!text || text.length > 160 || /https?:\/\//i.test(text)) return false;
  for (const entities of [message.entities, message.caption_entities]) {
    if (Array.isArray(entities) && entities.some(entity => ['url', 'text_link'].includes(entity?.type))) return false;
  }
  const normalized = text.toLowerCase()
    .replace(/(?<![а-яёa-z])(?:сыч|sych|ч[её]т(?:о)?|что[- ]то|кажется|походу|похоже|блин|ну|опять|снова)(?![а-яёa-z])/g, ' ')
    .replace(/[.,!?;:«»"'()[\]{}—–-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return /^(?:ты\s+)?(?:ошибся|ошиблась|налажал|накосячил|неправ|не\s+прав|вр[её]шь|выдумал|галлюцинируешь)(?:\s+(?:же|тут|здесь))?$/.test(normalized)
    || /^(?:ты\s+)?уверен(?:\s+(?:в\s+этом|точно))?$/.test(normalized)
    || /^(?:пере)?проверь(?:\s+(?:вс[её]|ещ[её]\s+раз|заново|это|себя|пожалуйста)){0,3}$/.test(normalized);
}

// Original source material is data, never a bot-generated answer. Keep links
// separately because Telegram text_link targets do not appear in captions/text.
function buildSourceContext(message, { inheritedContext, botId, omitCurrent = false } = {}) {
  const urls = [];
  const append = value => {
    if (typeof value !== 'string' || value.length > 2048 || urls.length >= MAX_SOURCE_URLS) return;
    try {
      const parsed = new URL(value);
      if (!['http:', 'https:'].includes(parsed.protocol) || urls.includes(value)) return;
      urls.push(value);
    } catch (_) { /* Invalid targets are not research sources. */ }
  };
  const inheritedText = typeof inheritedContext?.text === 'string'
    ? inheritedContext.text.slice(0, MAX_SOURCE_CHARS) : '';
  for (const url of (Array.isArray(inheritedContext?.urls) ? inheritedContext.urls.slice(0, MAX_SOURCE_URLS) : [])) append(url);
  const chain = publicChain(message, botId);
  // Once bound, preserve the original question/post instead of replacing it
  // with a recheck or repeating an erroneous bot answer as source evidence.
  const texts = inheritedText ? [inheritedText] : chain.filter(item => !omitCurrent || item !== message).map(item =>
    sourceDataText(item).slice(0, MAX_SOURCE_CHARS)).filter(Boolean);
  for (const item of chain) collectUrls(item, append);
  const joined = texts.join('\n\n');
  const marker = '\n[Исходный контекст сокращён]\n';
  // Reserve room for the original request after a long replied post. Its
  // question (for example OpenClaw setup) must survive later rechecks too.
  const text = joined.length <= MAX_SOURCE_CHARS ? joined : joined.slice(0, MAX_SOURCE_CHARS - 2000 - marker.length)
    + marker + joined.slice(-2000);
  return text || urls.length ? { text, urls } : undefined;
}

function sourceUserIds(message, botId) {
  return [...new Set(publicChain(message, botId).map(item => String(item.from?.id || ''))
    .filter(id => /^[1-9]\d*$/.test(id)))];
}

// A reply supplies an anchor, not permission to reread every old URL. Keep
// the full question for future rechecks but send it only once in this turn.
function turnSource(msg, botId, previous, question) {
  const incoming = [];
  collectUrls(msg, url => incoming.push(url));
  const request = instructionText(msg).slice(0, MAX_SOURCE_CHARS);
  const combine = /сравн|сопостав|разниц|отлича|обе (?:ссылки|страницы)|оба (?:источника|сайта)|все ссылки|вместе с|compare|both/iu.test(request)
    && (new Set(incoming).size < 2 || /предыдущ|прежн|из реплая|со стар|previous/iu.test(request))
    && !/(?:не сравнивай|только (?:эту|новую)|вместо прежн)/iu.test(request);
  const newFile = msg.photo || msg.document || msg.video;
  // Supplying a missing attachment answers the pending task, even with no
  // caption. Strip the previous URL so the old document isn't fetched again.
  const supplying = Boolean(question && previous?.text && newFile && !incoming.length
    && (!request.trim() || /^(?:вот|держи|это он[ао]?)[.! ]*$/iu.test(request.trim())));
  if (supplying) {
    previous = { text:previous.text.replace(/https?:\/\/\S+/gi,'').trim(), urls:[] };
  }
  const reset = !combine && !supplying && Boolean(incoming.length || newFile);
  const source = reset ? { ...msg, reply_to_message: undefined } : msg;
  const options = { botId, inheritedContext: reset ? null : previous };
  const bound = buildSourceContext(source, options);
  // The short answer is already the current text sent to the model. Bind it
  // only for a later recheck, otherwise an agreed city/date disappears again.
  const clarification = Boolean(question && previous?.text && !incoming.length && !newFile
    && request.trim() && request.length <= 200 && !request.includes('?') && !isSourceRecheck(msg));
  if (clarification && bound) {
    const tail = '\n\nУточнение собеседника: ' + request.trim();
    bound.text = bound.text.slice(0, MAX_SOURCE_CHARS - tail.length) + tail;
  }
  return {
    reset, bound, clarification,
    current: buildSourceContext(source, { ...options, omitCurrent: true }) || { text:'', urls:[] },
  };
}

module.exports = { buildSourceContext, sourceUserIds, sourceDataText, isSourceRecheck, turnSource, MAX_SOURCE_CHARS, MAX_SOURCE_URLS, MAX_REPLY_DEPTH };
