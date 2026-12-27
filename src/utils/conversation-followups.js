const FIVE_MINUTES = 5 * 60 * 1000;
const { turnSource, sourceUserIds, sourceDataText, isSourceRecheck, MAX_SOURCE_CHARS } = require('./source-context');
const { instructionText, withoutQuotes, usableQuery } = require('./content-policy');
const { publicUrl, requiredDomainList } = require('../services/source-scope');
const { ConversationHistory, threadOf, forwarded } = require('./conversation-state');
const attachments = require('./attachment-context');

function integerId(value, positive = true) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !/^-?\d+$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && (positive ? number > 0 : number !== 0) ? String(number) : null;
}

function scope(msg, threadId) {
  const chatId = integerId(msg?.chat?.id, false);
  const userId = integerId(msg?.from?.id);
  const topic = threadId == null ? null : integerId(threadId);
  const businessId = msg?.business_connection_id == null || msg.business_connection_id === ''
    ? null : String(msg.business_connection_id);
  if (!chatId || !userId || (threadId != null && !topic)) return null;
  return { chatId, userId, topic, businessId };
}

function key(identity, sourceId) {
  return JSON.stringify([identity.chatId, identity.userId, identity.topic, identity.businessId, sourceId]);
}

function sameRoom(a, b) {
  return a.chatId === b.chatId && a.topic === b.topic && a.businessId === b.businessId;
}

// This is an optional planning hint, never a request to search or open a URL.
// Only keep the public query and scope. No snippets, answers or provider objects.
function compactSearch(value, requestText) {
  if (!usableQuery(value?.query) || typeof requestText !== 'string' || !requestText.trim()) return undefined;
  const domains = Array.isArray(value.requiredDomains) ? value.requiredDomains.slice(0,16) : [];
  const urls = Array.isArray(value.urls) ? value.urls.slice(0,16) : [];
  return {
    question:requestText.trim().slice(0,800), query:value.query.trim(),
    requiredDomains:requiredDomainList(domains).slice(0,8),
    requiredTimeRange:['day','week','month','year'].includes(value.requiredTimeRange) ? value.requiredTimeRange : null,
    urls:[...new Set(urls.map(publicUrl).filter(Boolean))].slice(0,8),
    ...(Array.isArray(value.titles) ? { titles: value.titles.slice(0,8).map(title =>
      typeof title === 'string' ? title.slice(0,160) : '') } : {}),
    topic:['news','finance'].includes(value.topic) ? value.topic : 'general',
    goal:['destination','options','links'].includes(value.goal) ? value.goal : 'answer',
  };
}

function hasNewMaterial(msg) {
  if (forwarded(msg) || msg.quote?.text || msg.document || msg.photo || msg.video || msg.audio
    || msg.voice || msg.sticker || msg.animation || msg.video_note || msg.contact || msg.location || msg.poll) return true;
  const text = msg.text || msg.caption || '';
  const entities = msg.text ? msg.entities : msg.caption_entities;
  return /https?:\/\//i.test(text) || (Array.isArray(entities) && entities.some(entity =>
    ['url','text_link','blockquote','expandable_blockquote','pre','code'].includes(entity?.type)));
}

// An explicit question, greeting or unrelated upload is not a short answer.
// Prefer silence over surprising a group that has already moved on.
function possibleAnswer(msg, question, addressed) {
  if (msg.reply_to_message || forwarded(msg) || msg.sender_chat) return false;
  const text = instructionText(msg).trim();
  if (text.length > 200 || /\?|https?:\/\/|^\//iu.test(text)
    || msg.entities?.some(e => e?.type === 'text_link')) return false;
  if (msg.photo || msg.document || msg.video) {
    return /файл|документ|фото|скрин|изображени|видео|таблиц|вложени|пришли|прикрепи|покажи/iu.test(question);
  }
  const answer = addressed ? text.replace(/^(?:сыч|sych|@[a-z0-9_]+)[\s,!:]+/iu,'') : text;
  if (!answer || answer.startsWith('@') || (addressed && (answer === text || answer.split(/\s+/).length > 5))) return false;
  return !/^(?:всем привет|привет|доброе утро|добрый (?:день|вечер)|спасибо|благодарю|пока|забудь|не надо|отмена|отмени|отставить|подскажи|помоги|скажи|найди|поищи|посмотри|расскажи|объясни|напомни|переведи|проверь|как|что|зачем|кто|почему)(?:[.! ,]|$)/iu.test(answer);
}

// Only confirmed public answers create links. Pending work keeps cancellable
// tokens rather than a permanent per-user generation map.
class ConversationFollowups {
  constructor({ now = Date.now, ttlMs = FIVE_MINUTES, maxEntries = 256, contextSize, botId } = {}) {
    this.now = now;
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.entries = new Map();
    this.pending = new Set();
    this.order = 0;
    this.history = new ConversationHistory({ contextSize, botId });
    this.recentFiles = new Map();
  }

  prune() {
    const now = this.now();
    for (const [entryKey, entry] of this.entries) if (entry.expires <= now) this.entries.delete(entryKey);
    for (const [entryKey, entry] of this.recentFiles) if (entry.expires <= now) this.recentFiles.delete(entryKey);
    for (const token of this.pending) if (token.expires <= now) {
      token.cancelled = true;
      this.pending.delete(token);
    }
  }

  begin(msg, threadId, { botId, inherited, priorSearch, replaceSearch = false } = {}) {
    this.prune();
    const identity = scope(msg, threadId);
    const sourceId = integerId(msg?.message_id);
    const sourceText = sourceDataText(msg);
    if (!identity || !sourceId || msg.ephemeral_message_id !== undefined || msg.from.is_bot) return null;
    // The follow-up can depend on a quoted participant even without an
    // explicit reply. Keep the deletion lineage separate from prompt data.
    const previous = priorSearch ? this.latestOwn(identity) : null;
    const lineage = previous ? [...(previous.sourceUserIds || []), ...(previous.historyUserIds || [])] : [];
    if (replaceSearch || hasNewMaterial(msg)) {
      const last = this.latestOwn(identity);
      if (last) delete last.priorSearch;
    }
    if (String(sourceText).trimStart().startsWith('/')) return null;
    for (const prior of this.pending) {
      if (sameRoom(prior,identity) && prior.userId === identity.userId) prior.superseded = true;
    }
    while (this.pending.size >= this.maxEntries) {
      const oldest = this.pending.values().next().value;
      oldest.cancelled = true;
      this.pending.delete(oldest);
    }
    const source = turnSource(msg,botId,inherited?.sourceContext,inherited?.question);
    // Rechecks preserve the original text, so their authors do not become new
    // source authors unless they add a retained URL. This also bounds lineage
    // by the bounded source chain and URL count rather than conversation length.
    const contributesSource = source.reset || source.clarification || !inherited?.sourceContext
      || source.bound?.urls.some(url => !inherited.sourceContext.urls.includes(url));
    const token = { ...identity, sourceId, order:++this.order, sourceText: String(sourceText).slice(0, MAX_SOURCE_CHARS),
      botId: integerId(botId), inheritedContext: inherited?.sourceContext, inheritedQuestion: inherited?.question,
      sourceContext: source.bound, turnContext: source.current, resetsSource: source.reset,
      previousQuestion: priorSearch?.question,
      historyUserIds: source.reset ? [] : [...(inherited?.historyUserIds || [])],
      sourceUserIds: [...new Set([...lineage, ...(source.reset ? [] : inherited?.sourceUserIds || []),
        ...(contributesSource ? [identity.userId, ...sourceUserIds(msg, botId)] : [])])],
      expires: this.now() + this.ttlMs, cancelled: false };
    this.pending.add(token);
    return token;
  }

  confirm(token, botMessageId, { question, search, requestText } = {}) {
    this.prune();
    const confirmedId = integerId(botMessageId);
    if (!token || token.cancelled || !this.pending.has(token) || !confirmedId) return false;
    const entryKey = key(token, token.sourceId);
    this.entries.delete(entryKey);
    const entry = { ...token, botMessageId: confirmedId, expires: this.now() + this.ttlMs };
    delete entry.turnContext;
    delete entry.inheritedContext;
    delete entry.inheritedQuestion;
    delete entry.previousQuestion;
    if (!token.superseded && !token.businessId && search) {
      const initial = search.continued && token.previousQuestion;
      const hint = compactSearch(search,initial || requestText);
      if (hint) entry.priorSearch = hint;
    }
    // Forgetting a contributor invalidates both the published history copy
    // and this confirmed source, including any pending question.
    if (!token.superseded && typeof question === 'string' && question.trim()) {
      entry.question = question.trim().slice(0, 500);
      entry.askUntil = this.now() + 2 * 60 * 1000;
    }
    this.entries.set(entryKey, entry);
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value);
    return true;
  }

  get(msg, threadId) {
    this.prune();
    const identity = scope(msg, threadId);
    const sourceId = integerId(msg?.reply_to_message?.message_id);
    if (!identity || !sourceId || msg.ephemeral_message_id !== undefined || msg.reply_to_message?.ephemeral_message_id !== undefined
        || integerId(msg.reply_to_message?.from?.id) !== identity.userId) return null;
    return this.entries.get(key(identity, sourceId)) || null;
  }

  // This lookup does not trigger a response. It only restores the public source
  // for an already-addressed reply to a confirmed bot delivery, regardless of
  // which group participant asks the followup.
  getSource(msg, threadId) {
    this.prune();
    const identity = scope(msg, threadId);
    const answerId = integerId(msg?.reply_to_message?.message_id);
    const botId = integerId(msg?.reply_to_message?.from?.id);
    if (!identity || !answerId || !botId || msg.ephemeral_message_id !== undefined
      || msg.reply_to_message?.ephemeral_message_id !== undefined) return null;
    for (const entry of this.entries.values()) {
      if (entry.chatId === identity.chatId && entry.topic === identity.topic && entry.businessId === identity.businessId
        && entry.botId === botId && entry.botMessageId === answerId) return entry;
    }
    return null;
  }

  getRecentSource(msg, threadId) {
    this.prune();
    const identity = scope(msg, threadId);
    if (!identity || !isSourceRecheck(msg)) return null;
    const room = [...this.entries.values()].filter(e => sameRoom(e,identity) && e.botId)
      .sort((a,b) => b.order - a.order);
    const own = room.find(e => e.userId === identity.userId);
    // Never skip past a newer answer only because an older one had links.
    // A public critique can refer to an unambiguous single public discussion.
    if (own) return own;
    return room.length && room.every(e => e.sourceContext?.text === room[0].sourceContext?.text)
      ? room[0] : null;
  }

  latestOwn(identity) {
    let recent;
    for (const e of this.entries.values()) {
      if (sameRoom(e,identity) && e.userId === identity.userId && (!recent || e.order > recent.order)) recent = e;
    }
    return recent;
  }

  priorSearch(msg, threadId, { botId, ownerChat = false } = {}) {
    this.prune();
    const identity = scope(msg,threadId);
    if (!identity || identity.businessId || msg.from.is_bot || msg.sender_chat || msg.ephemeral_message_id !== undefined
      || msg.reply_to_message?.ephemeral_message_id !== undefined || hasNewMaterial(msg)) return undefined;
    if (ownerChat ? msg.chat.type !== 'private' || identity.userId !== identity.chatId
      : !['group','supergroup'].includes(msg.chat.type)) return undefined;
    const text = instructionText(msg).trim();
    if (!text || text.length > 200 || text.startsWith('/')) return undefined;
    const latest = this.latestOwn(identity);
    if (!latest?.priorSearch || !latest.botId || latest.botId !== integerId(botId)) return undefined;
    if (msg.reply_to_message) {
      const reply = integerId(msg.reply_to_message.message_id);
      const from = integerId(msg.reply_to_message.from?.id);
      const sameAnswer = from === latest.botId && reply === latest.botMessageId;
      const sameQuestion = from === latest.userId && reply === latest.sourceId;
      if (!sameAnswer && !sameQuestion) return undefined;
    }
    const hint = latest.priorSearch;
    return { ...hint, requiredDomains:[...hint.requiredDomains], urls:[...hint.urls],
      ...(hint.titles ? { titles:[...hint.titles] } : {}) };
  }

  clearSearch(userId, chatId) {
    const matches = entry => entry.userId === String(userId) && (chatId == null || entry.chatId === String(chatId));
    for (const entry of this.entries.values()) if (matches(entry)) delete entry.priorSearch;
    for (const token of this.pending) if (matches(token)) token.superseded = true;
  }

  takeClarification(msg, threadId, addressed) {
    this.prune();
    const identity = scope(msg, threadId);
    if (!identity || msg.from.is_bot || msg.ephemeral_message_id !== undefined) return null;
    const recent = this.latestOwn(identity);
    if (!recent?.askUntil) return null;
    const canAnswer = recent.askUntil > this.now();
    delete recent.askUntil; // A confirmed question grants one short, adjacent turn.
    return canAnswer && possibleAnswer(msg,recent.question,addressed) ? recent : null;
  }

  rememberFile(msg, threadId, attachment, previous) {
    this.prune();
    const identity = scope(msg,threadId);
    if (!identity || !attachment || msg.from.is_bot || msg.sender_chat || msg.ephemeral_message_id !== undefined) return;
    const id = key(identity,'file');
    const last = this.recentFiles.get(id);
    if (Number(last?.attachment.messageId) > Number(attachment.messageId)) return;
    const older = previous || last;
    this.recentFiles.delete(id);
    const pairable = item => ['photo','document','video'].includes(item.kind);
    const prior = older && older.attachment.id !== attachment.id
      && pairable(older.attachment) && pairable(attachment)
      ? { attachment:older.attachment, expires:older.expires } : null;
    this.recentFiles.set(id,{...identity, attachment, prior, expires:this.now() + Math.min(this.ttlMs,90000)});
    while (this.recentFiles.size > this.maxEntries) this.recentFiles.delete(this.recentFiles.keys().next().value);
  }

  recentEntry(msg, threadId) {
    this.prune();
    const identity = scope(msg,threadId);
    if (!identity || msg.reply_to_message || msg.ephemeral_message_id !== undefined || msg.from.is_bot
      || msg.sender_chat || forwarded(msg)) return null;
    return this.recentFiles.get(key(identity,'file')) || null;
  }

  recentFile(msg, threadId) {
    return this.recentEntry(msg,threadId)?.attachment || null;
  }

  getFileSource(msg, threadId) {
    if (attachments.fileOf(msg) || !attachments.fileFollowup(instructionText(msg))) return null;
    const last = this.recentEntry(msg,threadId);
    if (!last) return null;
    const source = this.latestOwn(last);
    if (!source?.attachments?.length || !source.attachments.every(file => file.owner === last.userId)) return null;
    return source.attachments.some(file => file.id === last.attachment.id
      && file.messageId === last.attachment.messageId) ? source : null;
  }

  selectFiles(token, msg, threadId, text, file, source, clarifying, offerPhoto = false) {
    const last = this.recentEntry(msg,threadId);
    const recent = last ? [last.attachment] : [];
    if (last?.prior?.expires > this.now()) recent.push(last.prior.attachment);
    if (file && token) this.recentFiles.delete(key(token,'file'));

    // A group member can grant access to one of their own pictures. A model
    // can ask to inspect it but can never choose a file ID, user or topic.
    let photoHint;
    if (offerPhoto && token && !token.businessId && !msg.sender_chat && !file && !msg.quote
      && ['group','supergroup'].includes(msg.chat.type) && text.trim() && !forwarded(msg)) {
      if (!msg.reply_to_message && !source && recent.length === 1) {
        photoHint = last.attachment;
      } else if (source?.userId === token.userId && source.botMessageId === integerId(msg.reply_to_message?.message_id)) {
        if (source.attachments?.length === 1 && source.attachments[0].owner === token.userId) {
          photoHint = source.attachments[0];
        } else if (source.offeredPhotoId) {
          const earlier = this.recentFiles.get(key(token,'file'));
          if (earlier?.attachment.messageId === source.offeredPhotoId) photoHint = earlier.attachment;
        }
      }
    }
    const selected = attachments.select({ msg, text, file, recent, source, clarifying, photoHint });
    if (selected.optional) token.offeredPhotoId = selected.optional.messageId;
    // If the author follows up on the same offered image, keep the question
    // that led to this exchange. The correction alone may not name the subject.
    if (source && photoHint && (selected.optional || selected.files?.[0] === photoHint)) {
      token.photoQuestionId = source.photoQuestionId || source.sourceId;
    }
    if (token && selected.files?.length) {
      token.attachments = selected.files;
      token.sourceUserIds = [...new Set([...token.sourceUserIds,...selected.files.map(f => f.owner).filter(Boolean)])];
    }
    return { selected, last };
  }

  claimPhoto(token, photo, source) {
    this.prune();
    if (!token || !this.pending.has(token) || token.cancelled || token.attachments
      || token.offeredPhotoId !== photo.messageId || photo.owner !== token.userId) return false;
    const confirmed = source?.userId === token.userId && sameRoom(token,source)
      && this.entries.get(key(token,source.sourceId)) === source && source.attachments?.includes(photo);
    if (!confirmed && this.recentFiles.get(key(token,'file'))?.attachment !== photo) return false;
    delete token.offeredPhotoId;
    return true;
  }

  // A reply to a photo can be from a different participant. Recover only the
  // public questions about that exact post, never unrelated conversation.
  photoDiscussion(token, photo) {
    this.prune();
    if (!token || token.businessId || !photo || !attachments.photo(photo)) return;
    const questions = [];
    for (const entry of this.entries.values()) {
      if (!sameRoom(token,entry) || entry.botId !== token.botId || entry.order >= token.order) continue;
      const opened = entry.attachments?.length === 1 && entry.attachments[0].owner === photo.owner
        && entry.attachments[0].messageId === photo.messageId && entry.attachments[0].id === photo.id;
      // An unused offer alone says nothing about the topic. A repeated public
      // question or a request for clarification can be a clue, never evidence.
      const pendingQuestion = entry.userId === photo.owner && entry.offeredPhotoId === photo.messageId
        && (entry.repeatedAfterPhoto || (entry.photoQuestionId && entry.question));
      if (opened || pendingQuestion) questions.push(entry);
    }
    return new Set(questions.sort((a,b) => a.order - b.order).slice(-3)
      .flatMap(entry => [entry.photoQuestionId,entry.sourceId]).filter(Boolean));
  }

  update(token, msg, text) {
    if (!token || token.cancelled || !this.pending.has(token)) return;
    token.sourceText = String(text || '').slice(0, MAX_SOURCE_CHARS);
    const source = turnSource({ ...msg, text },token.botId,token.inheritedContext,token.inheritedQuestion);
    token.sourceContext = source.bound;
    token.turnContext = source.current;
    token.resetsSource = source.reset;
  }

  finish(token) {
    this.pending.delete(token);
  }

  clearWhere(matches) {
    this.prune();
    for (const [entryKey, entry] of this.entries) if (matches(entry)) this.entries.delete(entryKey);
    for (const [entryKey, entry] of this.recentFiles) if (matches(entry)) this.recentFiles.delete(entryKey);
    for (const token of this.pending) if (matches(token)) {
      token.cancelled = true;
      this.pending.delete(token);
    }
  }

  forgetUser(userId) {
    const normalized = integerId(userId);
    this.history.forgetUser(userId);
    if (normalized) this.clearWhere(entry => entry.userId === normalized || entry.sourceUserIds?.includes(normalized)
      || entry.historyUserIds?.includes(normalized));
  }

  forgetChat(chatId) {
    const normalized = integerId(chatId, false);
    this.history.forgetChat(chatId);
    if (normalized) this.clearWhere(entry => entry.chatId === normalized);
  }
}

module.exports = { ConversationFollowups, threadOf, forwarded, attachments, instructionText, withoutQuotes, sourceDataText };
