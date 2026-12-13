const { buildHelp } = require('../utils/help');
const storage = require('../services/storage');
const ai = require('../services/ai');
const config = require('../config');
const axios = require('axios');
const { createEphemeralHandler, isEphemeralMessage } = require('./ephemeral');
const { createPublication } = require('../services/publication');
const { exec } = require('child_process');
const { sendRich, escapeHtml, normalizeMd, formatVoiceMessage, quoteFallback } = require('../utils/rich');
const { isForgetMeRequest } = require('../utils/privacy');
const { shouldHandleProfileQuery } = require('../utils/profile-query');
const { resolveAddressedCommand } = require('../utils/commands');
const { PendingReminders, reminderConfirmation } = require('../utils/reminders');
const pendingReminders = new PendingReminders();
const { ConversationFollowups } = require('../utils/conversation-followups');
const conversationFollowups = new ConversationFollowups();
const { shouldAutoTldr, validTldr, AutoTldrJobs } = require('../utils/auto-tldr');
const autoTldrJobs = new AutoTldrJobs();
const {
  buildOfficePromptContext,
  extractOfficeText,
  isOfficeDocument,
  buildTextPromptContext,
  extractTextDocument,
  isTextDocument,
} = require('../services/documents');
async function downloadVoice(bot, fileId) {
  for (let attempt = 0; ; attempt++) {
    try {
      const link = await bot.getFileLink(fileId);
      const response = await axios.get(link, { responseType: 'arraybuffer', timeout: 20000 });
      return Buffer.from(response.data);
    } catch (error) {
      const status = Number(error.response?.status || error.response?.statusCode);
      const temporary = status ? status >= 500 : error.name === 'AggregateError'
        || ['ETIMEDOUT', 'ECONNABORTED', 'ECONNRESET', 'EAI_AGAIN', 'ENETUNREACH', 'EFATAL'].includes(error.code);
      if (attempt || !temporary) throw error;
      console.warn('[VOICE DOWNLOAD RETRY]');
    }
  }
}

const chatHistory = {};
const analysisBuffers = {};
const chatAnalysisBuffers = {}; // Буфер для анализа профиля чата
const activeProfileDrains = new Set();
const activeProfileMessageIds = new Map();
const profileFlushTimers = new Map();
const profileFlushDue = new Set();
const PROFILE_FLUSH_MS = 10000;
const activeChatDrains = new Set();
const chatMemoryRevisions = new Map();
const chatMemoryRevision = chatId => chatMemoryRevisions.get(String(chatId)) || 0;
const memoryRevisions = new Map();
const memoryRevision = userId => memoryRevisions.get(String(userId)) || 0;
const pendingProfileDeletions = new Map();
const profileDeletionPending = userId => pendingProfileDeletions.has(String(userId));
const BUFFER_SIZE = 20;
const CHAT_BUFFER_SIZE = 50; // Анализируем чат каждые 50 сообщений
// Храним 10 последних активных юзеров для удобного бана
const recentActiveUsers = []; 
const handleEphemeral = createEphemeralHandler({
    config, storage, ai, sendRich,
    getPublicHistory: chatId => chatHistory[chatId] || [],
    publishMessage: (bot, msg, answer, target) => createPublication(bot, msg, target).send(answer),
    onPublicMessage: (chatId, text) => addToHistory(chatId, 'Сыч', text, config.botId),
    download: async url => axios.get(url, { responseType: 'arraybuffer', timeout: 15000, maxContentLength: 20 * 1024 * 1024 }),
});

// === ГЕНЕРАТОР ОТМАЗОК СЫЧА ===
function getSychErrorReply(errText) {
    const error = errText.toLowerCase();

    // 1. ЦЕНЗУРА (Safety / Blocked)
    if (error.includes('prohibited') || error.includes('safety') || error.includes('blocked') || error.includes('policy')) {
        const phrases = [
            "🤬 Гугл опять включил моралиста и зацензурил мой ответ. Сказал, что мы тут слишком токсичные. Сорян.",
            "🔞 Не, ну это бан. Нейронка отказалась это генерить, говорит \"Violation of Safety Policy\". Слишком грязно даже для меня.",
            "👮‍♂️ Опа, цензура подъехала. Гугл считает, что этот контент оскорбляет чьи-то нежные чувства. Попробуй помягче спросить."
        ];
        return phrases[Math.floor(Math.random() * phrases.length)];
    }

    // 2. ПЕРЕГРУЗКА (503 / Overloaded)
    if (error.includes('503') || error.includes('overloaded') || error.includes('unavailable') || error.includes('timeout')) {
        const phrases = [
            "🔥 Там у Гугла сервера плавятся. Говорят \"Model is overloaded\". Подожди минуту, пусть остынут.",
            "🐌 Гугл тупит страшно, 503-я ошибка. Я запрос кинул, а там тишина. Походу, китайцы опять все видеокарты заняли.",
            "💤 Чёт нейронка устала. Пишет \"Service Unavailable\". Дай ей перекур пару секунд."
        ];
        return phrases[Math.floor(Math.random() * phrases.length)];
    }

    // 3. ЛИМИТЫ (429 / Quota)
    if (error.includes('429') || error.includes('quota') || error.includes('exhausted') || error.includes('лимит')) {
        const phrases = [
            "💸 Всё, пацаны, лимиты всё. Мы слишком много болтаем, Гугл перекрыл краник. Ждем отката квоты.",
            "🛑 Стопэ. Ошибка 429 — \"Too Many Requests\". Я слишком быстро отвечаю, меня притормозили. Ща отдышусь.",
            "📉 Квота всё. Гугл сказал «хватит болтать». Попробуй позже."
        ];
        return phrases[Math.floor(Math.random() * phrases.length)];
    }

    // 4. ТЯЖЕЛЫЙ ЗАПРОС (400 / Too Large)
    if (error.includes('400') || error.includes('too large') || error.includes('invalid argument')) {
        const phrases = [
            "🐘 Ты мне библиотеку Конгресса скинул? Гугл говорит, файл слишком жирный, я это не переварю.",
            "📜 Много буков. Ошибка \"Payload size limit\". Сократи басню, братан, не лезет.",
            "💾 Файл слишком жирный, не лезет в промпт. Давай что-то полегче."
        ];
        return phrases[Math.floor(Math.random() * phrases.length)];
    }

    // 5. ДЕФОЛТНАЯ ОШИБКА (Зовем Админа)
    // Если ничего не подошло — значит, упал сам бот или сервер
    const phrases = [
        "🛠 Так, у меня шестеренки встали. Какая-то дичь в коде. Админ, просыпайся, тут всё сломалось!",
        "💥 Я упал. Критическая ошибка. Админ чини давай, я работать не могу.",
        "🚑 Хьюстон, у нас проблемы. Я поймал баг и не знаю, что делать. Админ, выручай."
    ];
    return phrases[Math.floor(Math.random() * phrases.length)];
}

function addToHistory(chatId, sender, text, userId = null, relatedUserId = null) {
  if (!chatHistory[chatId]) chatHistory[chatId] = [];
  const entry = {
    role: sender,
    text: text,
    userId: userId === null ? null : String(userId),
    relatedUserId: relatedUserId === null ? null : String(relatedUserId),
  };
  chatHistory[chatId].push(entry);
  if (chatHistory[chatId].length > config.contextSize) {
    chatHistory[chatId].shift();
  }
  return entry; // возвращаем запись, чтобы её можно было дообогатить (напр. описанием картинки)
}

function forgetUserFromRuntime(userId) {
  memoryRevisions.set(String(userId), memoryRevision(userId) + 1);
  handleEphemeral.forgetUser(userId);
  pendingReminders.forgetUser(userId);
  conversationFollowups.forgetUser(userId);
  autoTldrJobs.forgetUser(userId);
  const targetId = String(userId);

  for (const chatId of Object.keys(chatHistory)) {
    chatHistory[chatId] = chatHistory[chatId].filter(entry =>
      String(entry.userId) !== targetId && String(entry.relatedUserId) !== targetId
    );
  }

  for (const chatId of Object.keys(analysisBuffers)) {
    analysisBuffers[chatId] = analysisBuffers[chatId]
      .filter(entry => String(entry.userId) !== targetId)
      .map(entry => String(entry.replyTo?.userId) === targetId ? { ...entry, replyTo: undefined } : entry);
    if (!analysisBuffers[chatId].length) clearProfileFlush(chatId);
  }

  for (const chatId of Object.keys(chatAnalysisBuffers)) {
    chatAnalysisBuffers[chatId] = chatAnalysisBuffers[chatId]
      .filter(entry => String(entry.userId) !== targetId);
  }

  for (let i = recentActiveUsers.length - 1; i >= 0; i--) {
    if (String(recentActiveUsers[i].id) === targetId) recentActiveUsers.splice(i, 1);
  }
}

async function forgetPersistentUser(userId, username) {
  const key = String(userId);
  pendingProfileDeletions.set(key, (pendingProfileDeletions.get(key) || 0) + 1);
  forgetUserFromRuntime(userId);
  try { return await storage.forgetUser(userId, username); }
  finally {
    // Clear requests/history which arrived while the persistent queue was busy.
    forgetUserFromRuntime(userId);
    const remaining = pendingProfileDeletions.get(key) - 1;
    if (remaining) pendingProfileDeletions.set(key, remaining);
    else pendingProfileDeletions.delete(key);
  }
}

function replyOpts(msg, threadId) {
    return { replyTo: msg.message_id, threadId: threadId || null, businessId: msg.business_connection_id || null };
}

function baseOpts(msg, threadId) {
    return { threadId: threadId || null, businessId: (msg && msg.business_connection_id) || null };
}

function getActionOptions(threadId) {
    // [FIX] Если топика нет, возвращаем undefined.
    // Это важно: библиотека node-telegram-bot-api не любит пустой объект {} в обычных группах.
    if (!threadId) return undefined;
    return { message_thread_id: threadId };
}

// escapeHtml импортируется из ../utils/rich (фоллбэк/парсинг разметки теперь внутри sendRich)

function bufferRevisionGuard(chatId, buffer) {
    const chatRevision = chatMemoryRevision(chatId);
    const revisions = new Map(buffer.map(message => [String(message.userId), memoryRevision(message.userId)]));
    return userId => chatMemoryRevision(chatId) === chatRevision && !profileDeletionPending(userId)
      && revisions.has(String(userId)) && revisions.get(String(userId)) === memoryRevision(userId);
}

function clearProfileFlush(chatId) {
    const key = String(chatId);
    clearTimeout(profileFlushTimers.get(key));
    profileFlushTimers.delete(key);
    profileFlushDue.delete(key);
}

function scheduleProfileFlush(chatId, bot) {
    const key = String(chatId);
    if (!analysisBuffers[chatId]?.length || profileFlushTimers.has(key)) return;
    const timer = setTimeout(() => {
        profileFlushTimers.delete(key);
        processBuffer(chatId, true, bot);
    }, PROFILE_FLUSH_MS);
    timer.unref?.();
    profileFlushTimers.set(key, timer);
}

async function processBuffer(chatId, flush = false, bot = null) {
    const key = String(chatId);
    if (activeProfileDrains.has(chatId)) {
        if (flush) profileFlushDue.add(key);
        return;
    }
    activeProfileDrains.add(chatId);
    clearProfileFlush(chatId);
    let failed = false;
    try {
      while (analysisBuffers[chatId]?.length >= BUFFER_SIZE || (flush && analysisBuffers[chatId]?.length)) {
        let chars = 0, take = 0;
        for (const message of analysisBuffers[chatId].slice(0, BUFFER_SIZE)) {
            if (chars + message.text.length > 32000) break;
            chars += message.text.length; take++;
        }
        const batch = analysisBuffers[chatId].splice(0, take || 1).sort((a, b) => Number(a.messageId) - Number(b.messageId));
        activeProfileMessageIds.set(chatId, new Set(batch.map(message => message.messageId)));
        const revisionCurrent = bufferRevisionGuard(chatId, batch);
        const isCurrent = userId => revisionCurrent(userId) && !storage.isBanned(userId, chatId)
          && !storage.isChatMuted?.(chatId);
        const dependencies = new Map();
        for (const message of batch) {
            const scope = message.scope || 'chat';
            if (!dependencies.has(scope)) dependencies.set(scope, new Set());
            dependencies.get(scope).add(String(message.userId));
            if (message.replyTo?.userId) dependencies.get(scope).add(String(message.replyTo.userId));
        }
        const contextCurrent = bufferRevisionGuard(chatId, [...dependencies.values()]
            .flatMap(ids => [...ids].map(userId => ({ userId }))));
        try {
          if (batch.some(message => message.reputationEligible)) await bot?.requireGroupAccess?.(chatId);
          const messages = batch.filter(message => isCurrent(message.userId) && !storage.isTopicMuted(chatId, message.threadId || null))
            .map(message => message.replyTo && !contextCurrent(message.replyTo.userId) ? { ...message, replyTo: undefined } : message);
          if (!messages.length) continue;
          const userIds = [...new Set(messages.map(message => message.userId))];
          const updates = await ai.analyzeBatch(messages, storage.getProfilesForUsers(chatId, userIds), storage.getChatProfile(chatId));
          if (updates == null) throw new Error('Batch unavailable');
          if (messages.some(message => message.reputationEligible)) await bot?.requireGroupAccess?.(chatId);
          const facts = Object.fromEntries(Object.entries(updates)
            .filter(([userId, update]) => isCurrent(userId) && Array.isArray(update?.factEvidence))
            .map(([userId, update]) => [userId, { factEvidence: update.factEvidence }]));
          if (Object.keys(facts).length) await storage.bulkUpdateProfiles(chatId, facts, { isCurrent });
          const byId = new Map(messages.map(message => [Number(message.messageId), message]));
          const events = Object.entries(updates).flatMap(([userId, update]) =>
              (Array.isArray(update?.relationshipEvents) ? update.relationshipEvents : []).map(event => ({ userId, event })));
          events.sort((a, b) => a.event.messageId - b.event.messageId);
          for (const { userId, event } of events) {
              const source = byId.get(event.messageId);
              if (!source || String(source.userId) !== userId || source.isForwarded || !source.reputationEligible) continue;
              const eventCurrent = () => isCurrent(userId) && !storage.isTopicMuted(chatId, source.threadId || null)
                && [...dependencies.get(source.scope || 'chat')].every(contextCurrent);
              if (eventCurrent()) await storage.bulkUpdateProfiles(chatId, { [userId]: { relationshipEvent: event } }, { isCurrent: eventCurrent });
          }
        } catch (error) {
          if (error?.code !== 'GROUP_ACCESS_DENIED') {
            const retry = batch.filter(message => isCurrent(message.userId)).map(message =>
                message.replyTo && !contextCurrent(message.replyTo.userId) ? { ...message, replyTo: undefined } : message);
            analysisBuffers[chatId] = [...retry, ...(analysisBuffers[chatId] || [])];
          }
          failed = true;
          console.warn('[OBSERVER] BATCH_UNAVAILABLE');
          break; // Retry only on a later input, never spin on an unavailable API.
        }
        if (profileFlushDue.delete(key)) flush = true;
      }
    } finally {
      activeProfileDrains.delete(chatId);
      activeProfileMessageIds.delete(chatId);
      if (failed) clearProfileFlush(chatId);
      else if (profileFlushDue.delete(key) && analysisBuffers[chatId]?.length) processBuffer(chatId, true, bot);
      else scheduleProfileFlush(chatId, bot);
    }
}

// Анализ профиля чата (каждые 50 сообщений)
async function processChatBuffer(chatId) {
    if (activeChatDrains.has(chatId)) return;
    activeChatDrains.add(chatId);
    try {
      while (chatAnalysisBuffers[chatId]?.length >= CHAT_BUFFER_SIZE) {
        const batch = chatAnalysisBuffers[chatId].splice(0, CHAT_BUFFER_SIZE);
        const isCurrent = bufferRevisionGuard(chatId, batch);
        const messages = batch.filter(message => isCurrent(message.userId));
        if (!messages.length) continue;
        try {
          const updates = await ai.analyzeChatProfile(messages, storage.getChatProfile(chatId));
          if (updates == null) throw new Error('Chat batch unavailable');
          // Aggregated chat prose cannot be separated by author after a forget.
          if (messages.every(message => isCurrent(message.userId))) storage.updateChatProfile(chatId, updates);
        } catch {
          chatAnalysisBuffers[chatId] = [...batch.filter(message => isCurrent(message.userId)), ...(chatAnalysisBuffers[chatId] || [])];
          console.warn('[CHAT PROFILE] BATCH_UNAVAILABLE');
          break;
        }
      }
    } finally { activeChatDrains.delete(chatId); }
}

// Инициализация профиля чата (для новых чатов или при пустом профиле)
async function initChatProfile(bot, chatId) {
    if (activeChatDrains.has(chatId)) return;
    activeChatDrains.add(chatId);
    try {
        // Пытаемся получить последние 50 сообщений из истории
        // (используем chatHistory если есть, или начинаем с нуля)
        const history = chatHistory[chatId] || [];

        if (history.length >= 10) {
            // Если есть хотя бы 10 сообщений — анализируем
            const sources = history.slice(-50);
            const chatRevision = chatMemoryRevision(chatId);
            const authors = [...new Set(sources.flatMap(entry => [entry.userId, entry.relatedUserId])
                .filter(userId => userId !== null && userId !== undefined))];
            const isCurrent = bufferRevisionGuard(chatId, authors.map(userId => ({ userId })));
            if (!authors.every(isCurrent)) return;
            const messages = sources.map(m => ({ name: m.role, text: m.text }));
            const currentProfile = storage.getChatProfile(chatId);
            const updates = await ai.analyzeChatProfile(messages, currentProfile);

            if (updates && chatMemoryRevision(chatId) === chatRevision && authors.every(isCurrent)) {
                storage.updateChatProfile(chatId, updates);
                console.log('[CHAT PROFILE INIT] UPDATED');
            }
        } else {
            console.log(`[CHAT PROFILE INIT] Недостаточно сообщений для анализа чата ${chatId}, ждём накопления`);
        }
    } catch (_) {
        console.warn('[CHAT PROFILE INIT] UNAVAILABLE');
    } finally {
        activeChatDrains.delete(chatId);
        if (chatAnalysisBuffers[chatId]?.length >= CHAT_BUFFER_SIZE) processChatBuffer(chatId);
    }
}

async function processMessage(bot, msg, { directChat = false } = {}) {
    if (config.voiceTranscriptionProvider === 'off' && (msg.voice || msg.audio)) return;
    if (isEphemeralMessage(msg)) {
        await handleEphemeral(bot, msg);
        return;
    }
    // An ordinary update must not expose a private replied answer through
    // public media, replyText, source bindings, observers or delivery.
    if (msg.reply_to_message?.ephemeral_message_id !== undefined) return;
    const chatId = msg.chat.id;
    const historyKey = directChat ? 'direct:' + chatId : chatId;
    const userId = msg.from?.id;
    if (!userId) return;
    const userMemoryRevision = memoryRevision(userId);
    const userChatMemoryRevision = chatMemoryRevision(chatId);
    const repliedAuthorId = msg.reply_to_message?.from?.id;
    const repliedAuthorRevision = repliedAuthorId ? memoryRevision(repliedAuthorId) : null;
    // Revisions are captured before any await, including voice/file decoding.
    let threadId = msg.is_topic_message ? msg.message_thread_id : (msg.message_thread_id || msg.reply_to_message?.message_thread_id);
    if (typeof threadId !== 'number') threadId = null;
    const profileScope = JSON.stringify([threadId || null, msg.business_connection_id || null]);
    if (directChat && (!msg.text || msg.voice || msg.audio || msg.photo || msg.video || msg.document || msg.sticker)) {
        await bot.sendMessage(chatId, 'В пилоте личного чата я отвечаю на текстовые сообщения.');
        return false;
    }

    let text = msg.text || msg.caption || "";
    let addressedCommand = null;
    if (text.trimStart().startsWith('/')) {
        try {
            addressedCommand = await resolveAddressedCommand(bot, text);
        } catch (error) {
            console.error(`[COMMAND] Не удалось определить адресата команды: ${error.message}`);
            return;
        }
        // Ignore unaddressed/foreign commands before media, memory, or AI work,
        // even when they contain a trigger word or reply to this bot.
        if (!addressedCommand) return;
    }
    const command = addressedCommand?.name || '';
    if (command === '/ask' || command === '/say') return;
    const commandSuffix = addressedCommand ? `@${addressedCommand.username}` : '';
    if (profileDeletionPending(userId) || memoryRevision(userId) !== userMemoryRevision
      || chatMemoryRevision(chatId) !== userChatMemoryRevision) return;

    const isBusinessMessage = Boolean(msg.business_connection_id);

    // === ⛔ ГЛОБАЛЬНЫЙ БАН ===
    if (storage.isBanned(userId, chatId) && userId !== config.adminId) {
        return; // Полный игнор
    }
    if (storage.isChatMuted?.(chatId)) {
        // Data deletion remains available while the public chat is silent.
        if (command === '/forget_me' || isForgetMeRequest(text, config.triggerRegex)) {
            await forgetPersistentUser(userId, msg.from.username || '');
        }
        return;
    }
    
    const isSilenced = () => storage.isTopicMuted(chatId, threadId)
        || (userId !== config.adminId && storage.isBanned(userId, chatId));
    
    let cleanText = text.toLowerCase();
    const replyUserId = msg.reply_to_message?.from?.id;
    const isReplyToBot = replyUserId && String(replyUserId) === String(config.botId);
    const ownQuestionFollowup = conversationFollowups.get(msg, threadId);
    const sourceFollowup = ownQuestionFollowup || (isReplyToBot ? conversationFollowups.getSource(msg, threadId) : null)
        || conversationFollowups.getRecentSource(msg, threadId);
    let hasTriggerWord = config.triggerRegex.test(cleanText);
    let isDirectlyCalled = directChat || hasTriggerWord || isReplyToBot || Boolean(ownQuestionFollowup);
    const followupToken = conversationFollowups.begin(msg, threadId, { botId: config.botId, inherited: sourceFollowup });
    const isStaleProfileReply = () => profileDeletionPending(userId)
        || memoryRevision(userId) !== userMemoryRevision || chatMemoryRevision(chatId) !== userChatMemoryRevision || Boolean(followupToken?.cancelled);

    // === ЕДИНЫЙ КОНТРОЛЛЕР СТАТУСА "ПЕЧАТАЕТ" ===
    let typingTimer = null;
    let safetyTimeout = null; // Предохранитель

    const stopTyping = () => {
        if (typingTimer) {
            clearInterval(typingTimer);
            typingTimer = null;
        }
        if (safetyTimeout) {
            clearTimeout(safetyTimeout);
            safetyTimeout = null;
        }
    };

    const startTyping = () => {
        if (typingTimer) return; // Уже печатает

        const sendAction = () => {
            if (isSilenced()) { stopTyping(); return; }
            // Шлем action с учетом треда
            if (threadId) {
                bot.sendChatAction(chatId, 'typing', { message_thread_id: threadId }).catch(() => {});
            } else {
                bot.sendChatAction(chatId, 'typing').catch(() => {});
            }
        };

        sendAction(); // Шлем первый раз сразу
        typingTimer = setInterval(sendAction, 4000); // Повторяем каждые 4 сек

        // !!! ЗАЩИТА ОТ ВЕЧНОГО ПЕЧАТАНИЯ !!!
        // Длинный прямой анализ видео может занять до минуты с небольшим.
        // Если через 90 секунд мы всё ещё печатаем — вырубаем принудительно.
        safetyTimeout = setTimeout(() => {
            console.log(`[TYPING SAFETY] Принудительная остановка тайпинга в ${chatId}`);
            stopTyping();
        }, 90000);
    };

  
    try {
    // Определяем красивое имя чата (Название группы или Имя юзера в личке)
    const chatTitle = msg.chat.title || msg.chat.username || msg.chat.first_name || "Unknown";
    // Запоминаем активность для команды /ban (кроме Админа)
    if (!directChat && userId !== config.adminId) {
        const senderInfo = msg.from.username ? `@${msg.from.username}` : msg.from.first_name;
        // Убираем дубли, если юзер уже есть в начале списка
        const existingIndex = recentActiveUsers.findIndex(u => u.id === userId);
        if (existingIndex !== -1) recentActiveUsers.splice(existingIndex, 1);
        
        recentActiveUsers.unshift({
            id: userId,
            name: senderInfo,
            text: text.slice(0, 30), // Сохраняем начало сообщения
            chat: chatTitle
        });
        if (recentActiveUsers.length > 10) recentActiveUsers.pop();
    }
      // === УВЕДОМЛЕНИЕ О НОВОМ ЧАТЕ ===
  // Если чата нет в базе И это не сам админ пишет себе в личку
  if (!directChat && !storage.hasChat(chatId) && chatId !== config.adminId) {
    let alertText = `<h4>🔔 Новый контакт</h4><p>📂 Чат: <b>${escapeHtml(chatTitle)}</b><br/>🆔 <code>${chatId}</code></p>`;
    
    const inviter = `@${escapeHtml(msg.from.username || "нет")} (${escapeHtml(msg.from.first_name || "")})`;

    if (msg.chat.type === 'private') {
        alertText += `<p>👤 Написал: ${inviter}</p><blockquote>${escapeHtml(text)}</blockquote>`;
    } else {
        // Если добавили в группу
        if (msg.new_chat_members && msg.new_chat_members.some(u => u.id === config.botId)) {
           alertText += `<p>👋 Меня добавил: ${inviter}<br/>👥 Тип: Группа/Канал</p>`;
        } else {
           // Просто первое сообщение из новой группы, где я уже был (или админ чистил базу)
           alertText += `<p>👤 Активация: ${inviter}</p><blockquote>${escapeHtml(text)}</blockquote>`;
        }
    }
    
        // Шлем админу тихонько
        sendRich(bot, config.adminId, { html: alertText }).catch(() => {});
        }

        // Сохраняем в базу, чтобы в файлах было видно
        if (!directChat) storage.updateChatName(chatId, chatTitle);

    if (!directChat && !isBusinessMessage && msg.chat.type === 'private' && userId !== config.adminId) {
        // 1. Стучим админу о КАЖДОМ сообщении
        const senderInfo = `@${escapeHtml(msg.from.username || "нет")} (${escapeHtml(msg.from.first_name || "")})`;

        // Формируем отчет: текст или пометка о файле
        let contentReport = text ? `<blockquote>${escapeHtml(text)}</blockquote>` : "<p>📎 [Прислал файл или стикер]</p>";

        // Шлем тебе
        sendRich(bot, config.adminId, { html: `<p>📩 <b>ЛС от ${senderInfo}</b></p>${contentReport}` }).catch(e => console.error("Ошибка пересылки ЛС:", e.message));

        // 2. Если это не команда /start — отшиваем вежливо, но с инфой
        if (command !== '/start') {
            bot.sendChatAction(chatId, 'typing', getActionOptions(threadId)).catch(() => {});
            await new Promise(r => setTimeout(r, 1500)); // Пауза для реализма

            const infoText = `<p>В личке я общаюсь только с Админом.</p>
<b>Почему так?</b>
<p>Бот работает на моих API-ключах Google, и я отвечаю за всё, что он генерирует. Поэтому он работает только там, где есть я (в чатах) или в моей личке.</p>
<b>Где меня потестить?</b>
<p>Залетай в комментарии к <a href="https://t.me/VETA14/13">этому посту</a> или любому другому в канале — там я отвечаю всем.<br/><i>(Просто напиши «Сыч» или ответь реплаем на любое моё сообщение)</i></p>
<b>Хочешь себе такого же бота?</b>
<p>Весь мой код открыт! Скачай, вставь свои ключи и запусти у себя: <a href="https://github.com/Veta-one/sych-bot">GitHub</a></p>
<b>Инструкция по установке</b>
<p>Подробный гайд (10 минут): <a href="https://t.me/VETA14/13">читать</a></p>`;

            await sendRich(bot, chatId, { html: infoText }, baseOpts(msg, threadId));
            
            return; // Дальше не пускаем
        }
    }

  
  if (msg.left_chat_member && msg.left_chat_member.id === config.adminId) {
    await sendRich(bot, chatId, { markdown: "Батя ушел, и я сваливаю." });
    await bot.leaveChat(chatId);
    return;
  }

   // === ОБРАБОТКА ГОЛОСОВЫХ (Voice to Text) ===
   if (msg.voice || msg.audio) {
    if (storage.isTopicMuted(chatId, threadId)) return;
    startTyping();
    let stage = 'download';
    try {
        const media = msg.voice || msg.audio;
        const fileId = media.file_id;
        const mimeType = msg.voice ? 'audio/ogg' : (media.mime_type || 'audio/mpeg');
        const buffer = await downloadVoice(bot, fileId);
        if (isSilenced() || isStaleProfileReply()) return;
        stage = 'transcription';
        const userName = msg.from.first_name || "Анон";

        const transcription = await ai.transcribeAudio(buffer, userName, mimeType);
        if (isSilenced() || isStaleProfileReply()) return;
        
        if (transcription) {
            text = [text.trim(), transcription.text].filter(Boolean).join('\n');
            msg.text = text;
            cleanText = text.toLowerCase();
            hasTriggerWord = config.triggerRegex.test(cleanText);
            isDirectlyCalled = directChat || hasTriggerWord || isReplyToBot || Boolean(ownQuestionFollowup);
            // The mute may have changed while speech recognition was running.
            if (isSilenced()) return;
            if (!isDirectlyCalled) {
                // A forwarded voice or uploaded audio need not belong to its sender.
                const speaker = msg.voice && !msg.forward_origin && !msg.forward_from && !msg.forward_sender_name
                    ? userName : '';
                stage = 'summary';
                transcription.summary = await ai.summarizeVoiceTranscript(transcription.text, speaker);
                if (isSilenced()) return;
                stage = 'delivery';
                const voiceMessage = formatVoiceMessage(transcription);
                await sendRich(bot, chatId, voiceMessage, replyOpts(msg, threadId));
            }
        } else {
            stage = 'delivery';
            await sendRich(bot, chatId, { markdown: 'Не удалось расшифровать голосовое. Попробуй ещё раз или напиши текстом.' }, replyOpts(msg, threadId));
            return;
        }
    } catch (e) {
        // Telegram download errors can include the token-bearing URL.
        const code = /^[A-Z_]{2,30}$/.test(e.code) ? e.code : Number(e.response?.status || e.response?.statusCode) || 'unknown';
        console.error(`[VOICE FAIL] stage=${stage} code=${code}`);
        if (stage === 'download' && !isSilenced() && !isStaleProfileReply()) {
            await sendRich(bot, chatId, { markdown: 'Не удалось скачать аудио из Telegram. Попробуй отправить ещё раз.' }, replyOpts(msg, threadId));
        }
        return;
    } finally {
        stopTyping();
    }
}

  
    conversationFollowups.update(followupToken, msg, text);
    if (!text && !msg.photo && !msg.sticker && !msg.voice && !msg.audio
      && !(directChat && (msg.document || msg.video))) {
      if (directChat) await bot.sendMessage(chatId, 'Могу ответить на текст, голосовое, фото или файл.');
      return;
  }

  if (msg.chat.type === 'private' && !isBusinessMessage) {
    if (userId !== config.adminId && !directChat) return;
  } else {
    storage.trackUser(chatId, msg.from);
  }

  const forgetMeRequested = command === '/forget_me'
    || isForgetMeRequest(text, config.triggerRegex);

  if (forgetMeRequested) {
      const result = await forgetPersistentUser(userId, msg.from.username || '');
      stopTyping();

      const removed = result.profilesRemoved
        + result.chatReferencesRemoved
        + result.remindersRemoved
        + result.instructionsRemoved
        + result.chatProfilesReset
        + result.backupsScrubbed;
      const detail = removed > 0
        ? `Удалил профиль, упоминания, инструкции, связанные напоминания и данные из резервных снимков.`
        : `Постоянных данных о тебе и так не было.`;

      return sendRich(bot, chatId, {
        markdown: `🦉 Готово. ${detail} Текущий контекст разговора тоже очищен — начинаем с чистого листа.`
      }, replyOpts(msg, threadId));
  }

  // === НАБЛЮДАТЕЛЬ ===
  if (isStaleProfileReply()) return;
  if (!analysisBuffers[chatId]) analysisBuffers[chatId] = [];
  
  // Собираем полную инфу о юзере для лога
  const senderName = msg.from.first_name || "User";
  const senderUsername = msg.from.username ? `@${msg.from.username}` : "";
  const displayName = senderUsername ? `${senderName} (${senderUsername})` : senderName;

  if (!directChat && !text.trimStart().startsWith('/') && !msg.from.is_bot && !msg.sender_chat && !isSilenced()) {
      // Пишем в буфер для анализа профилей юзеров
      const replyText = msg.reply_to_message?.text || msg.reply_to_message?.caption;
      const replyTo = repliedAuthorId && replyText && !profileDeletionPending(repliedAuthorId)
        && memoryRevision(repliedAuthorId) === repliedAuthorRevision
        ? { userId: repliedAuthorId, text: replyText.slice(0, 800) } : undefined;
      if (!activeProfileMessageIds.get(chatId)?.has(msg.message_id)
        && !analysisBuffers[chatId].some(entry => entry.messageId === msg.message_id)) analysisBuffers[chatId].push({ userId, name: displayName, text: text.slice(0, 8000),
        messageId: msg.message_id, date: msg.date,
        scope: profileScope, threadId, replyTo,
        reputationEligible: ['group', 'supergroup'].includes(msg.chat.type),
        isForwarded: Boolean(msg.forward_origin || msg.forward_from || msg.forward_from_chat || msg.forward_sender_name) });
      scheduleProfileFlush(chatId, bot);

      // Пишем в буфер для анализа профиля чата
      if (!chatAnalysisBuffers[chatId]) chatAnalysisBuffers[chatId] = [];
      chatAnalysisBuffers[chatId].push({ userId, name: displayName, text, messageId: msg.message_id });
  }
  if (analysisBuffers[chatId].length >= BUFFER_SIZE) {
      processBuffer(chatId, false, bot);
  }
  // Анализ профиля чата каждые 50 сообщений
  if (chatAnalysisBuffers[chatId] && chatAnalysisBuffers[chatId].length >= CHAT_BUFFER_SIZE) {
      processChatBuffer(chatId);
  }

  const isMuted = storage.isTopicMuted(chatId, threadId);

  // === КОМАНДЫ ===
  if (command === '/version') {
    return sendRich(bot, chatId, { html: `<h4>🦉 Sych Bot</h4><p>Версия: <code>v${config.version}</code></p>` }, baseOpts(msg, threadId));
}

  // === АДМИН-ПАНЕЛЬ (БАНЫ) ===
  if (userId === config.adminId) {
      
    // 1. СПИСОК ЗАБАНЕННЫХ
    if (command === '/banlist') {
        const banned = storage.getBannedList();
        const items = Object.entries(banned).map(([uid, name]) => `<li><code>${uid}</code> — ${escapeHtml(String(name))}</li>`).join('');
        const html = items.length ? `<h4>⛔ Чёрный список</h4><ul>${items}</ul>` : "<p>Список пуст.</p>";
        return sendRich(bot, chatId, { html }, baseOpts(msg, threadId));
    }

    // 2. РАЗБАН
    if (command === '/unban') {
        const targetId = text.trim().split(/\s+/)[1];
        if (!/^\d+$/.test(targetId || '') || !Number.isSafeInteger(Number(targetId)) || Number(targetId) <= 0) {
            return sendRich(bot, chatId, { html: `⚠️ Введи положительный ID: <code>/unban${commandSuffix} 123456</code>` }, baseOpts(msg, threadId));
        }
        
        storage.unbanUser(targetId);
        storage.unbanUserInChat?.(chatId, targetId);
        return sendRich(bot, chatId, { html: `✅ Юзер <code>${escapeHtml(targetId)}</code> разбанен.` }, baseOpts(msg, threadId));
    }

    // 3. БАН (С интерфейсом)
    if (command === '/ban') {
        const args = text.split(/\s+/);
        const target = args[1]; // Может быть ID или @username

        // Вариант А: Просто /ban (показываем последних активных)
        if (!target) {
            if (recentActiveUsers.length === 0) return sendRich(bot, chatId, { markdown: "Список активности пуст." }, baseOpts(msg, threadId));

            const list = recentActiveUsers.map((u) => {
                return `<li><b>${escapeHtml(u.name)}</b> — <code>${u.id}</code><br/>💬 "${escapeHtml(u.text)}..."<br/>📂 ${escapeHtml(String(u.chat))}</li>`;
            }).join('');

            return sendRich(bot, chatId, { html: `<h4>Последние активные</h4><ol>${list}</ol><p>Забанить: <code>/ban${commandSuffix} ID</code></p>` }, baseOpts(msg, threadId));
        }

        // Вариант Б: /ban @username или /ban 123456
        let targetId = target;
        let targetName = target;

        // Если ввели username (начинается с @ или буквы)
        if (isNaN(target)) {
           const foundId = storage.findUserIdByUsername(target);
           if (!foundId) return sendRich(bot, chatId, { html: `❌ Не нашёл юзера с ником ${escapeHtml(target)} в базе. Нужен точный ID.` }, baseOpts(msg, threadId));
           targetId = foundId;
        }

        if (parseInt(targetId) === config.adminId) return sendRich(bot, chatId, { markdown: "🤡 Себя банить плохая примета." }, baseOpts(msg, threadId));

        storage.banUser(targetId, targetName);
        return sendRich(bot, chatId, { html: `<h4>🚫 BANNED</h4><p>Пользователь: <b>${escapeHtml(String(targetName))}</b><br/>ID: <code>${escapeHtml(String(targetId))}</code></p><p>Теперь игнорю его везде.</p>` }, baseOpts(msg, threadId));
    }
}

  if (command === '/help' || command === '/start') {
    const helpText = buildHelp({
      version: config.version, autoTldrThreshold: config.autoTldrThreshold || 900, commandSuffix,
      voiceTranscriptionProvider: config.voiceTranscriptionProvider
    });
    try { return await sendRich(bot, chatId, { html: helpText }, baseOpts(msg, threadId)); } catch (e) {}
}

  if (command === '/mute') {
    const nowMuted = storage.toggleMute(chatId, threadId);
    return sendRich(bot, chatId, { markdown: nowMuted ? "🦉 Окей молчу" : "🦉 Я тут" }, baseOpts(msg, threadId));
  }
  if (command === '/reset') {
    chatMemoryRevisions.set(String(chatId), chatMemoryRevision(chatId) + 1);
    chatHistory[historyKey] = [];
    analysisBuffers[chatId] = [];
    clearProfileFlush(chatId);
    chatAnalysisBuffers[chatId] = [];
    conversationFollowups.forgetChat(chatId);
    autoTldrJobs.forgetChat(chatId);
    handleEphemeral.forgetChat(chatId);
    return sendRich(bot, chatId, { markdown: "🦉 Окей, всё забыл, ну было и было" }, baseOpts(msg, threadId));
  }

  if (command === '/restart' && userId === config.adminId) {
    await sendRich(bot, chatId, { markdown: "🔄 Перезагружаюсь..." }, baseOpts(msg, threadId));
    exec('pm2 restart sych-bot', (err) => {
        if (err) sendRich(bot, config.adminId, { html: `❌ Ошибка рестарта: <code>${escapeHtml(err.message)}</code>` });
    });
    return;
  }

  // === СТРОГАЯ ПРОВЕРКА МУТА ===
  // Если топик в муте, мы игнорируем ЛЮБОЙ текст (триггеры, реплаи, имя),
  // кроме команд выше (/mute, /reset, /start).
  if (storage.isTopicMuted(chatId, threadId)) {
    return; // Полный игнор
  }

  // === ТЕПЕРЬ, КОГДА МЫ ТОЧНО НЕ В МУТЕ ===
  if (isDirectlyCalled) {
    startTyping(); 
  }

  if (isStaleProfileReply()) return;
  const currentMsgEntry = addToHistory(historyKey, senderName, text, userId);

  // === СТАТИСТИКА ===
  if (!directChat && (cleanText === 'сыч стата' || cleanText === 'сыч статистика')) {
    const report = ai.getStatsReport();
    return sendRich(bot, chatId, { markdown: report }, replyOpts(msg, threadId));
  }

  // === НАПОМИНАЛКИ ===
  const pendingReminder = isReplyToBot ? pendingReminders.get(msg, threadId) : null;
  if (!directChat && isDirectlyCalled && (pendingReminder || /напомни|напоминай/.test(cleanText))) {
    // Consume before awaiting so concurrent replies cannot complete the same request twice.
    if (pendingReminder) pendingReminders.clear(msg, threadId);
    const request = pendingReminder ? {
      ...pendingReminder, userText: `${pendingReminder.userText}\nУточнение пользователя: ${text}`,
    } : {
      userText: text,
      contextText: msg.reply_to_message?.text || msg.reply_to_message?.caption || '',
      contextDate: (msg.reply_to_message?.forward_origin?.date || msg.reply_to_message?.date) * 1000 || null,
      sourceMessageId: msg.reply_to_message?.message_id || msg.message_id,
    };
    let parsed;
    try {
      parsed = await ai.parseReminder(request.userText, request.contextText, { contextDate: request.contextDate });
    } catch (error) {
      console.error(`[REMINDER PARSE ERROR] ${error.message}`);
      parsed = { kind: 'error' };
    } finally {
      stopTyping();
    }
    if (isSilenced()) return;
    if (parsed?.kind === 'schedule') {
      const username = msg.from.username ? `@${msg.from.username}` : msg.from.first_name;
      storage.addReminder(chatId, userId, username, parsed.targetTime, parsed.reminderText, {
        threadId, businessId: msg.business_connection_id || null, sourceMessageId: request.sourceMessageId,
      });
      pendingReminders.clear(msg, threadId);
      console.log(`[REMINDER SET] ${parsed.targetTime} chat=${chatId} thread=${threadId}`);
      return sendRich(bot, chatId, { markdown: reminderConfirmation(parsed) }, replyOpts(msg, threadId));
    }
    if (parsed?.kind === 'clarify') {
      const sent = await sendRich(bot, chatId, {
        markdown: `⏰ ${parsed.question}\nОтветь реплаем на это сообщение. Для отмены — «отмена».`,
      }, replyOpts(msg, threadId));
      pendingReminders.set(msg, threadId, sent.messageId, request);
      return;
    }
    if (parsed?.kind === 'cancel') {
      pendingReminders.clear(msg, threadId);
      return sendRich(bot, chatId, { markdown: 'Хорошо, новое напоминание не создаю.' }, replyOpts(msg, threadId));
    }
    if (parsed?.kind !== 'answer') {
      if (pendingReminder) pendingReminders.set(msg, threadId, pendingReminder.promptId, pendingReminder);
      return sendRich(bot, chatId, { markdown: 'Не удалось разобрать просьбу. Напоминание не создано. Попробуй ещё раз.' }, replyOpts(msg, threadId));
    }
    // Information requested now continues through the usual search/personality pipeline.
  }


  // === ФИЧИ ===
  if (!directChat && isDirectlyCalled) {
      const selfProfileQuery = /(?:кто я|расскажи (?:про меня|обо мне)|что ты знаешь обо мне|мо[её] досье|мой профиль)\s*[?!.]*\s*$/i.test(text);
      if (selfProfileQuery) {
          if (profileDeletionPending(userId)) { stopTyping(); return; }
          startTyping();
          try {
              const profile = { ...storage.getProfile(chatId, userId), userId };
              const revision = memoryRevision(userId);
              const description = await ai.generateProfileDescription(profile, senderName);
              if (isSilenced() || profileDeletionPending(userId) || memoryRevision(userId) !== revision) return;
              return await sendRich(bot, chatId, { markdown: normalizeMd(description) }, replyOpts(msg, threadId));
          } finally { stopTyping(); }
      }
  }
  if (!directChat && hasTriggerWord) {
      // Команда "Сыч, этот чат про..." — используем оригинальный текст (не lowercase)
      const chatTopicMatch = text.match(/(?:этот чат про|чат про|мы тут|здесь мы)\s+([\s\S]+)/i);
      if (chatTopicMatch) {
          const description = chatTopicMatch[1].trim();
          if (description.length > 10) {
              startTyping();
              const currentProfile = storage.getChatProfile(chatId);
              const updates = await ai.processManualChatDescription(description, currentProfile);
              stopTyping();
              if (isSilenced()) return;

              if (updates && updates.topic) {
                  storage.updateChatProfile(chatId, updates);
                  const factsInfo = updates.facts ? `<br/>📝 Факты: ${escapeHtml(updates.facts.substring(0, 100))}${updates.facts.length > 100 ? '...' : ''}` : '';
                  try { return await sendRich(bot, chatId, { html: `<p>Понял, запомнил.<br/>🎯 <b>Тема:</b> ${escapeHtml(updates.topic)}${factsInfo}</p>` }, replyOpts(msg, threadId)); } catch(e){}
              } else {
                  // Fallback если AI не ответил
                  storage.setChatTopic(chatId, description.substring(0, 200));
                  try { return await sendRich(bot, chatId, { html: `<p>Понял, запомнил. Тема: "${escapeHtml(description.substring(0, 100))}..."</p>` }, replyOpts(msg, threadId)); } catch(e){}
              }
          }
      }

      const aboutMatch = cleanText.match(/(?:расскажи про|кто так(?:ой|ая)|мнение о|поясни за)\s+(.+)/);
      if (aboutMatch) {
        const targetName = aboutMatch[1].replace(/\?+$/, '').trim();
        const targetProfile = storage.findProfileByQuery(chatId, targetName);
        if (targetProfile) {
            if (profileDeletionPending(targetProfile.userId)) { stopTyping(); return; }
            startTyping();
            const isTgIdQuery = /^\d+$/.test(targetName);
            const targetLabel = isTgIdQuery
                ? (targetProfile.username
                    ? `${targetProfile.username} (TGID ${targetProfile.userId})`
                    : `TGID ${targetProfile.userId}`)
                : targetName;
            const revision = memoryRevision(targetProfile.userId);
            const description = await ai.generateProfileDescription({ ...targetProfile }, targetLabel);
            stopTyping();
            if (isSilenced() || profileDeletionPending(targetProfile.userId) || memoryRevision(targetProfile.userId) !== revision) return;
            try { return await sendRich(bot, chatId, { markdown: normalizeMd(description) }, replyOpts(msg, threadId)); } catch(e){}
        }
        if (shouldHandleProfileQuery(targetName, targetProfile)) {
            stopTyping();
            return sendRich(bot, chatId, {
                markdown: `Не нашёл такого участника в памяти этого чата. Укажи @username или точный TGID.`
            }, replyOpts(msg, threadId));
        }
    }
      
      if (cleanText.match(/(монетк|кинь|брось|подбрось|подкинь)/)) {
          try { await bot.sendChatAction(chatId, 'typing', getActionOptions(threadId)); } catch(e){}
          const result = Math.random() > 0.5 ? "ОРЁЛ" : "РЕШКА";
          const flavor = await ai.generateFlavorText("подбросить монетку", result);
          if (isSilenced()) { stopTyping(); return; }
          try { return await sendRich(bot, chatId, { markdown: flavor }, replyOpts(msg, threadId)); } catch(e){}
      }

      const rangeMatch = cleanText.match(/(\d+)-(\d+)/);
      if ((cleanText.includes("число") || cleanText.includes("рандом")) && rangeMatch) {
          try { await bot.sendChatAction(chatId, 'typing', getActionOptions(threadId)); } catch(e){}
          const min = parseInt(rangeMatch[1]);
          const max = parseInt(rangeMatch[2]);
          const rand = Math.floor(Math.random() * (max - min + 1)) + min;
          const flavor = await ai.generateFlavorText(`выбрать число ${min}-${max}`, String(rand));
          if (isSilenced()) { stopTyping(); return; }
          try { return await sendRich(bot, chatId, { markdown: flavor }, replyOpts(msg, threadId)); } catch(e){}
      }
      
      const isWhoGame = cleanText.match(/(?:кто|кого)\s+(?:из нас|тут|здесь|в чате|сегодня)/) || cleanText.match(/сыч\W+кто\??$/) || cleanText.trim() === "сыч кто";
      if (isWhoGame) {
          try { await bot.sendChatAction(chatId, 'typing', getActionOptions(threadId)); } catch(e){}
          const randomUser = storage.getRandomUser(chatId);
          if (!randomUser) return sendRich(bot, chatId, { markdown: "Никого не знаю пока." }, baseOpts(msg, threadId));
          const flavor = await ai.generateFlavorText(`выбрать случайного человека из чата на вопрос "${text}"`, randomUser);
          if (isSilenced()) { stopTyping(); return; }
          try { return await sendRich(bot, chatId, { markdown: flavor }, replyOpts(msg, threadId)); } catch(e){}
      }
  }

  // === РЕШЕНИЕ ОБ ОТВЕТЕ ===
  // Прямой вызов, ответ боту или ограниченное продолжение своего подтверждённого вопроса.
  const shouldAnswer = isDirectlyCalled;

  if (typeof ai.summarizeLongMessage === 'function' && shouldAutoTldr(msg, {
    enabled: config.autoTldrEnabled !== false, threshold: config.autoTldrThreshold,
    directlyCalled: shouldAnswer, botId: config.botId,
  })) {
    const current = job => !job.cancelled && !isStaleProfileReply() && !isSilenced()
      && !storage.isChatMuted?.(chatId);
    const status = await autoTldrJobs.run(msg, threadId, async job => {
      if (!current(job)) return false;
      startTyping();
      const summary = validTldr(await ai.summarizeLongMessage(text), text);
      if (!summary || !current(job)) return false;
      const sent = await sendRich(bot, chatId, {
        html: `<p><b>🦉 TL;DR:</b> ${escapeHtml(summary)}</p>`,
      }, { ...replyOpts(msg, threadId), strictDelivery: true, shouldSend: () => current(job) });
      if (sent?.ok === false || !Number.isSafeInteger(sent?.messageId) || sent.messageId <= 0) return false;
      if (current(job)) {
        addToHistory(historyKey, 'Сыч', `TL;DR: ${summary}`, config.botId, userId);
        conversationFollowups.confirm(followupToken, sent.messageId);
      }
      return true;
    });
    if (status === 'failed' || status === 'capacity') console.warn(`[AUTO TLDR] status=${status}`);
    return;
  }

  // === ЛОГИКА РЕАКЦИЙ (15%) ===
  if (!shouldAnswer && text.length > 10 && !isReplyToBot && Math.random() < 0.015) {
      
    // Берем контекст (последние 10 сообщений), чтобы реакция была в тему
    const historyBlock = chatHistory[historyKey].slice(-15).map(m => `${m.role}: ${m.text}`).join('\n');
    
    // Передаем истории вместе с текущим текстом
    ai.determineReaction(historyBlock + `\nСообщение для реакции: ${text}`).then(async (emoji) => {
        if (emoji && !isSilenced()) {
            try { await bot.setMessageReaction(chatId, msg.message_id, { reaction: [{ type: 'emoji', emoji: emoji }] }); } catch (e) {}
        }
    });
}

  // === ОТПРАВКА ОТВЕТА ===
  if (shouldAnswer) {
    startTyping();

    let imageBuffer = null;
    let mimeType = "image/jpeg"; // По умолчанию для фото
    let externalContext = "";

    // === ОБРАБОТКА МЕДИА (ФОТО, ВИДЕО, ДОКИ, СТИКЕРЫ) ===
    
    // 1. СТИКЕР
    if (msg.sticker) {
        const stickerEmoji = msg.sticker.emoji || "";
        if (stickerEmoji) text += ` [Отправлен стикер: ${stickerEmoji}]`;

        if (!msg.sticker.is_animated && !msg.sticker.is_video) {
            try {
                const link = await bot.getFileLink(msg.sticker.file_id);
                const resp = await axios.get(link, { responseType: 'arraybuffer' });
                imageBuffer = Buffer.from(resp.data);
                mimeType = "image/webp";
            } catch (e) { console.error("Ошибка стикера:", e.message); }
        }
    }

    // 2. ФОТО (обычное или реплай)
    else if (!directChat && (msg.photo || (msg.reply_to_message && msg.reply_to_message.photo))) {
       try {
         const photoObj = msg.photo ? msg.photo[msg.photo.length-1] : msg.reply_to_message.photo[msg.reply_to_message.photo.length-1];
         const link = await bot.getFileLink(photoObj.file_id);
         const resp = await axios.get(link, { responseType: 'arraybuffer' });
         imageBuffer = Buffer.from(resp.data);
         mimeType = "image/jpeg";
         console.log(`[MEDIA] Фото скачано`);
       } catch(e) { console.error("Ошибка фото:", e.message); }
    }

    // 3. ВИДЕО
    else if (!directChat && (msg.video || (msg.reply_to_message && msg.reply_to_message.video))) {
        const vid = msg.video || msg.reply_to_message.video;
        // Лимит 20 МБ (Telegram API limit for getFile)
        if (vid.file_size > 20 * 1024 * 1024) {
            return sendRich(bot, chatId, { markdown: "🐢 Братан, видос жирный пиздец (больше 20мб). Я не грузчик, таскать такое. Сожми или обрежь." }, replyOpts(msg, threadId));
        }
        try {
            await bot.sendChatAction(chatId, 'upload_video', getActionOptions(threadId));
            const link = await bot.getFileLink(vid.file_id);
            const resp = await axios.get(link, { responseType: 'arraybuffer' });
            imageBuffer = Buffer.from(resp.data);
            mimeType = vid.mime_type || "video/mp4";
            console.log(`[MEDIA] Видео скачано (${mimeType})`);
        } catch(e) { console.error("Ошибка видео:", e.message); }
    }

    // 4. ДОКУМЕНТЫ (PDF, TXT, CSV...)
    else if (!directChat && (msg.document || (msg.reply_to_message && msg.reply_to_message.document))) {
        const doc = msg.document || msg.reply_to_message.document;
        const documentMime = String(doc.mime_type || 'application/octet-stream').toLowerCase();
        const documentName = doc.file_name || 'document';
        
        // Список того, что Gemini точно ест
        const allowedMimes = [
            'application/pdf', 'application/x-javascript', 'text/javascript', 
            'application/x-python', 'text/x-python', 'text/plain', 'text/html', 
            'text/css', 'text/md', 'text/csv', 'text/xml', 'text/rtf'
        ];

        if (doc.file_size > 20 * 1024 * 1024) {
            stopTyping();
            return sendRich(bot, chatId, { markdown: "🐘 Не, файл тяжелый (больше 20мб). Я пас." }, replyOpts(msg, threadId));
        }

        const officeDocument = isOfficeDocument(documentName, documentMime);
        const textDocument = isTextDocument(documentName, documentMime);
        if (!allowedMimes.includes(documentMime) && !documentMime.startsWith('image/') && !officeDocument && !textDocument) {
             stopTyping();
             return sendRich(bot, chatId, {
                 markdown: "🗿 Этот формат пока не читаю. Давай PDF, DOCX, PPTX, XLSX или обычный текст."
             }, replyOpts(msg, threadId));
        }

        try {
            await bot.sendChatAction(chatId, 'upload_document', getActionOptions(threadId));
            const link = await bot.getFileLink(doc.file_id);
            const resp = await axios.get(link, { responseType: 'arraybuffer' });
            const documentBuffer = Buffer.from(resp.data);

            if (officeDocument) {
                const extracted = extractOfficeText(documentBuffer, {
                    fileName: documentName,
                    mimeType: documentMime,
                    maxChars: config.officeTextMaxChars,
                    maxExpandedBytes: config.officeExpandedMaxBytes,
                });
                externalContext = buildOfficePromptContext(extracted, documentName);
                console.log(`[DOCUMENT] ${documentName}: ${extracted.kind}, ${extracted.text.length} симв.${extracted.truncated ? ' (сокращено)' : ''}`);
            } else if (textDocument) {
                const extracted = extractTextDocument(documentBuffer, {
                    fileName: documentName, mimeType: documentMime,
                    maxChars: config.officeTextMaxChars,
                });
                externalContext = buildTextPromptContext(extracted, documentName);
                console.log(`[DOCUMENT] Text decoded (${extracted.encoding}, ${extracted.text.length} chars${extracted.truncated ? ', truncated' : ''})`);
            } else {
                // PDF и изображения оставляем мультимодальному пути:
                // модель видит их исходную структуру и визуальный контекст.
                imageBuffer = documentBuffer;
                mimeType = documentMime;
                console.log(`[MEDIA] Док скачан (${mimeType})`);
            }
        } catch(e) {
            stopTyping();
            console.error("Ошибка дока:", e.message);
            return sendRich(bot, chatId, {
                markdown: `Не смог разобрать файл: ${e.message}`
            }, replyOpts(msg, threadId));
        }
    }

    // 5. ССЫЛКА (если ничего другого нет)
    // 5. ССЫЛКА (ищем в текущем тексте ИЛИ в реплае)
    else if (!directChat && !imageBuffer) {
        // Сначала ищем в том, что ты написал
        let urlMatch = text.match(/https?:\/\/[^\s]+?\.(jpg|jpeg|png|webp|gif|bmp)/i);
        
        // Если нет, и это реплай — ищем в сообщении, на которое ответили
        if (!urlMatch && msg.reply_to_message && (msg.reply_to_message.text || msg.reply_to_message.caption)) {
             const replyText = msg.reply_to_message.text || msg.reply_to_message.caption;
             urlMatch = replyText.match(/https?:\/\/[^\s]+?\.(jpg|jpeg|png|webp|gif|bmp)/i);
        }

        if (urlMatch) {
            try {
                const resp = await axios.get(urlMatch[0], { responseType: 'arraybuffer' });
                imageBuffer = Buffer.from(resp.data);
                if (urlMatch[0].endsWith('.webp')) mimeType = "image/webp";
                else mimeType = "image/jpeg"; 
                console.log(`[MEDIA] Картинка по ссылке скачана`);
            } catch(e) {}
        }
    }
    const instruction = directChat
        ? 'Ты отвечаешь в личном чате. Игры, случайные розыгрыши и напоминания здесь недоступны. Не обещай выполнить такие действия.'
        : (msg.from.username ? storage.getUserInstruction(msg.from.username) : "");
    const userProfile = directChat ? { userId } : { ...storage.getProfile(chatId, userId), userId };
    if (isStaleProfileReply()) { stopTyping(); return; }

    let aiResponse = "";
    let answerAvailable = true;
    let hasFoundSources = false;
    let answerDelivered = false;

    // Получаем профиль чата для контекста
    const chatProfile = directChat ? {} : storage.getChatProfile(chatId);

    // Если профиль чата пустой и есть достаточно истории — пробуем инициализировать
    if (!directChat && !chatProfile.topic && chatHistory[historyKey] && chatHistory[historyKey].length >= 10) {
        console.log(`[CHAT PROFILE] Профиль пуст, запускаю инициализацию для ${chatId}`);
        initChatProfile(bot, chatId); // Асинхронно, не блокируем ответ
    }

    try {
    // Вытаскиваем текст реплая для контекста
    const replyText = ownQuestionFollowup?.sourceText
        || (msg.reply_to_message ? (msg.reply_to_message.text || msg.reply_to_message.caption || "") : "");

    aiResponse = await ai.getResponse(
        chatHistory[historyKey],
        { sender: senderName, text: text, replyText: replyText, sourceContext: followupToken?.sourceContext },
        imageBuffer,
        mimeType,
        instruction,
        userProfile,
        !isDirectlyCalled,
        chatProfile, // <--- Передаём профиль чата
        externalContext,
        directChat ? { failOnUnavailable: true } : { groupChat: ['group', 'supergroup'].includes(msg.chat.type), onFoundSources: () => { hasFoundSources = true; } }
    );

    console.log(`[DEBUG] 2. Ответ от AI получен! Длина: ${aiResponse ? aiResponse.length : "PUSTO"}`);
    
    if (!aiResponse) {
        console.log(`[DEBUG] 🚨 ОШИБКА: AI вернул пустоту!`);
        if (!directChat) sendRich(bot, config.adminId, { html: `<p>⚠️ <b>ALARM:</b> Gemini вернула пустую строку!</p><p>📂 Чат: <b>${escapeHtml(chatTitle)}</b></p>` }).catch(() => {});
        answerAvailable = false;
        aiResponse = getSychErrorReply("503 overloaded");

    }
    
    } catch (err) {
        console.error("[CRITICAL AI ERROR]:", err.message);
        
        // 1. ШЛЕМ ТЕХНИЧЕСКИЙ РЕПОРТ АДМИНУ (В личку)
        if (!directChat) sendRich(bot, config.adminId, { html: `<h4>🔥 Gemini упала!</h4><p>Чат: <b>${escapeHtml(chatTitle)}</b></p><pre><code>${escapeHtml(err.message)}</code></pre>` }).catch(() => {});

        // 2. ГЕНЕРИРУЕМ СМЕШНОЙ ОТВЕТ ДЛЯ ЧАТА
        // Передаем текст ошибки в нашу новую функцию
        answerAvailable = false;
        aiResponse = directChat
            ? 'Сейчас не могу ответить. Ответ не списан. Попробуй чуть позже.'
            : getSychErrorReply(err.message);
    }

    
    // === ОТПРАВКА (rich markdown + авто-фоллбэк) ===
    if (isSilenced() || isStaleProfileReply()) { stopTyping(); return; }
    // Раньше тут "упрощали" разметку под legacy Markdown. Теперь наоборот — отдаём
    // богатый Markdown как есть, Telegram сам красиво его рисует (sendRichMessage).
    let formattedResponse = aiResponse;


    try {
        // Ordinary prose is capped. Source lists need intact destinations, so
        // sendRich handles oversized lists through its chunked legacy delivery.
        if (!hasFoundSources && formattedResponse.length > 30000) {
            formattedResponse = formattedResponse.substring(0, 30000) + "\n\n...[обсуждение слишком длинное, я устал]...";
        }

        // Шлём markdown ИИ напрямую — Telegram rich рисует его красивее (в т.ч. таблицы).
        // normalizeMd чинит пустую строку перед таблицей; sendRich сам ретраит без картинок
        // при битом медиа и падает в plain при ошибке парсинга.
        const sent = await sendRich(bot, chatId, { markdown: normalizeMd(formattedResponse) }, {
            ...replyOpts(msg, threadId), ...(directChat ? { strictDelivery: true, shouldSend: () => !isSilenced() && !isStaleProfileReply() } : {})
        });

        answerDelivered = Number.isSafeInteger(sent?.messageId) && sent.messageId > 0;
        stopTyping(); // <-- Всё, сообщение ушло, выключаем статус
        if (isSilenced() || isStaleProfileReply()) return directChat ? answerAvailable && answerDelivered : undefined;
        if (!directChat || answerAvailable) addToHistory(historyKey, "Сыч", aiResponse, config.botId, userId);
        if (sent?.ok !== false) conversationFollowups.confirm(followupToken, sent?.messageId);

    } catch (error) {
        if (isSilenced() || isStaleProfileReply()) { stopTyping(); return; }
        stopTyping(); // <-- Если ошибка, ОБЯЗАТЕЛЬНО выключаем
        console.error(`[SEND ERROR]: ${error.message}`);
        // Telegram may have accepted an uploaded gallery before the connection
        // failed. Sending the original answer again can duplicate the message.
        if (error.code === 'RICH_DELIVERY_UNCONFIRMED') return false;

        if (isBusinessMessage && /BUSINESS[_ ]?PEER[_ ]?INVALID|BUSINESSPEERINVALID/i.test(error.message)) {
            console.log(`[BUSINESS SEND] Telegram отклонил отправку в chat=${chatId}. Обычно это значит, что peer недоступен для business-ответа или нет входящего окна 24ч.`);
            sendRich(bot, config.adminId, { html: `<p>⚠️ <b>Business отправка отклонена Telegram</b></p><p>Чат: <b>${escapeHtml(chatTitle)}</b><br/>ID: <code>${chatId}</code></p><pre><code>${escapeHtml(error.message)}</code></pre>` }).catch(() => {});
            return;
        }

        if (directChat) return false;

        // Отчет админу
        if (!directChat) sendRich(bot, config.adminId, { html: `<p>⚠️ <b>Ошибка отправки:</b></p><pre><code>${escapeHtml(error.message)}</code></pre><p>📂 Чат: <b>${escapeHtml(chatTitle)}</b> · 🆔 <code>${chatId}</code></p>` }).catch(() => {});

        // АВАРИЙНАЯ ОТПРАВКА (Если Markdown сломался или что-то еще)
        // Сохраняем свёрнутые цитаты даже при аварийной отправке.
        try { 
             if (isSilenced() || isStaleProfileReply()) return;
             const rawChunks = quoteFallback({ markdown: aiResponse })
                 || (aiResponse.match(/[\s\S]{1,4000}/g) || [aiResponse]).map(text => ({ text }));
             let confirmedMessageId = null;
             let allChunksConfirmed = true;
             for (const chunk of rawChunks) {
                if (isSilenced() || isStaleProfileReply()) return;
                const sent = await bot.sendMessage(chatId, chunk.text, {
                    ...(chunk.entities ? { entities: chunk.entities } : {}),
                    ...(threadId ? { message_thread_id: threadId } : {}),
                    ...(msg.business_connection_id ? { business_connection_id: msg.business_connection_id } : {}),
                    reply_parameters: {
                        message_id: msg.message_id,
                        allow_sending_without_reply: true,
                    },
                });
                if (Number.isSafeInteger(sent?.message_id) && sent.message_id > 0) confirmedMessageId = sent.message_id;
                else allChunksConfirmed = false;
             }
             if (isSilenced() || isStaleProfileReply()) return;
             addToHistory(historyKey, "Сыч", aiResponse, config.botId, userId);
             if (allChunksConfirmed) conversationFollowups.confirm(followupToken, confirmedMessageId);
        } catch (e2) { console.error("FATAL SEND ERROR (Даже аварийная не ушла):", e2.message); }
    }

    if (directChat) return answerAvailable && answerDelivered;
    if (isStaleProfileReply()) return;
    // === ПАМЯТЬ О КАРТИНКЕ (variant B) ===
    // Если бот реально посмотрел на изображение — асинхронно получаем его фактическое
    // описание дешёвой нативной моделью и вшиваем прямо в запись истории этого сообщения.
    // Так по картинке можно спрашивать дальше (пока она в окне контекста), не отправляя
    // её в нейронку повторно. Точечный пересмотр пикселей — по реплаю на саму картинку.
    if (imageBuffer && typeof mimeType === 'string' && mimeType.startsWith('image/') && currentMsgEntry) {
        ai.describeImage(imageBuffer, mimeType).then(desc => {
            if (desc) {
                currentMsgEntry.text = `${currentMsgEntry.text ? currentMsgEntry.text + ' ' : ''}[🖼 на картинке: ${desc}]`;
                const preview = desc.slice(0, 200).replace(/\s+/g, ' ').trim();
                console.log(`[IMG MEMORY] Описание сохранено (${desc.length} симв.): ${preview}${desc.length > 200 ? '…' : ''}`);
            }
        }).catch(e => console.error(`[IMG MEMORY] ${e.message}`));
    }

    // Relationship events are owned by the observer for every ordinary message.
  }
    } finally {
      conversationFollowups.finish(followupToken);
      stopTyping();
    }
}

module.exports = { processMessage };
