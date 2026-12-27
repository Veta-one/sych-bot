// Process-local rolling history. Raw Telegram IDs are used only for indexing,
// never as the label the model sees. Each topic gets its own bounded window.
const dateFormat = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Asia/Yekaterinburg', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit',
});
function timestamp(seconds) {
  return Number.isSafeInteger(seconds) && seconds > 0 && seconds < 1e11
    ? ' [' + dateFormat.format(seconds * 1000) + ' Екб]' : '';
}
function forwarded(msg) {
  return Boolean(msg?.forward_origin || msg?.forward_from || msg?.forward_from_chat || msg?.forward_sender_name);
}
function displayName(name) {
  return String(name || '').replace(/[\p{Cc}\p{Cf}\[\]:]/gu, ' ').trim().slice(0, 64) || 'Собеседник';
}
function threadOf(msg) {
  const thread = msg.is_topic_message ? msg.message_thread_id : msg.message_thread_id || msg.reply_to_message?.message_thread_id;
  return Number.isSafeInteger(thread) && thread > 0 ? thread : null;
}

class ConversationHistory {
  constructor({ contextSize = 30, maxRooms = 256, botId } = {}) {
    this.contextSize = contextSize;
    this.maxRooms = maxRooms;
    this.botId = String(botId);
    this.rooms = new Map();
  }

  room(msg, directChat = false) {
    const chatId = String(msg.chat.id);
    const key = JSON.stringify([chatId, threadOf(msg), msg.business_connection_id || null, directChat]);
    const room = this.rooms.get(key) || { chatId, entries: [], labels:new Map(), nextLabel:1, sequence:0 };
    this.rooms.delete(key);
    this.rooms.set(key, room);
    while (this.rooms.size > this.maxRooms) this.rooms.delete(this.rooms.keys().next().value);
    return room;
  }

  label(room, from) {
    if (String(from?.id) === this.botId) return 'Сыч';
    const name = displayName(from?.first_name);
    if (!from?.id) return name;
    const id = String(from.id);
    if (!room.labels.has(id)) {
      if (room.labels.size >= this.contextSize * 2) {
        const active = new Set(room.entries.map(m => m.userId));
        for (const previous of room.labels.keys()) if (!active.has(previous)) room.labels.delete(previous);
      }
      room.labels.set(id,room.nextLabel++);
    }
    return name + ' [участник ' + room.labels.get(id) + ']';
  }

  replyMeta(room, msg) {
    const reply = msg.reply_to_message;
    const meta = [];
    if (forwarded(msg)) meta.push('Текущее сообщение переслано. Слова автора пересылки не приписывай отправителю.');
    if (reply) {
      const by = this.label(room,reply.from);
      meta.push((forwarded(reply) ? 'Переслал участник, автор неизвестен: ' : 'Автор исходной реплики: ')
        + by + timestamp(reply.forward_origin?.date || reply.date));
      const text = reply.text || reply.caption || '';
      const quote = msg.quote?.text;
      if (typeof quote === 'string' && quote.trim() && text.includes(quote)) {
        meta.push('Вопрос относится к выделенной части: ' + JSON.stringify(quote.slice(0, 1500)));
      }
    }
    return meta.join('\n');
  }

  add(room, { sender, text, relatedUserId, messageId, date, isForwarded, sourceUserIds, historyUserIds }) {
    const userId = String(sender.id);
    const name = this.label(room,sender);
    const entry = {
      sequence:++room.sequence,
      name, role: name + (isForwarded ? ' [пересланное сообщение, автор отдельно не установлен]' : '') + timestamp(date),
      text: String(text || ''), userId, relatedUserId: relatedUserId == null ? null : String(relatedUserId),
      messageId: messageId == null ? null : String(messageId),
      sourceUserIds: sourceUserIds || [], historyUserIds: historyUserIds || [],
    };
    room.entries.push(entry);
    if (room.entries.length > this.contextSize) room.entries.shift();
    return entry;
  }

  // People sometimes ask the room first and then repeat their question by
  // name. Only an adjacent repeat by the photo sender can bridge a missed photo.
  repeatedAfterPhoto(room, current, photo, name) {
    const prior = room.entries.findLast(e => e.userId === current.userId && e.sequence < current.sequence);
    if (!prior || Number(prior.messageId) <= Number(photo.messageId) || !prior.text.trim()) return false;
    const words = text => text.toLowerCase().replace(name,' ').replace(/[\p{P}\s]+/gu,' ').trim();
    return Boolean(words(prior.text)) && words(prior.text) === words(current.text);
  }

  // Explicit posts take precedence over a participant's unrelated earlier
  // requests. Own-question continuations still need the corresponding answer.
  context(room, { current, msg, source, token, focusPost = false, photoQuestions } = {}) {
    if (focusPost && !photoQuestions?.size) return [];
    const hidden = new Set([msg?.reply_to_message?.message_id, source?.sourceId, source?.botMessageId && source?.question
      ? source.botMessageId : null].filter(Boolean).map(String));
    const boundTexts = new Set(source?.sourceContext?.text.split('\n\n'));
    const previous = [];
    for (const entry of room.entries) {
      if (current && entry.sequence >= current.sequence) break;
      if (focusPost && (!photoQuestions.has(entry.messageId) || /https?:\/\//i.test(entry.text))) continue;
      if (entry.messageId && hidden.has(entry.messageId)) continue;
      if (boundTexts.has(entry.text) || boundTexts.has('Уточнение собеседника: ' + entry.text)) continue;
      if (source && /https?:\/\//i.test(entry.text)
        && entry.messageId !== source.botMessageId) continue;
      if (!entry.text.trim()) continue;
      previous.push(entry);
    }
    const selected = previous.slice(-20);
    if (current && previous.length > selected.length && !selected.some(entry => entry.userId === current.userId)) {
      const anchor = previous.findLast(entry => entry.userId === current.userId);
      if (anchor) selected.splice(0, 1, anchor);
    }
    // Keep direct readers separate from explicit sources. Inheriting history
    // recursively via every visible answer would link the entire room forever.
    if (token) token.historyUserIds = [...new Set([...(token.historyUserIds || []),
      ...selected.flatMap(entry => [entry.userId,entry.relatedUserId,...entry.sourceUserIds]).filter(Boolean)])];
    return selected.map(({role,text}) => ({role,text}));
  }

  forgetUser(userId) {
    const id = String(userId);
    for (const room of this.rooms.values()) {
      room.entries = room.entries.filter(e => e.userId !== id && e.relatedUserId !== id
        && !e.sourceUserIds.includes(id) && !e.historyUserIds.includes(id));
      room.labels.delete(id);
    }
  }

  forgetChat(chatId) {
    for (const [key,room] of this.rooms) if (room.chatId === String(chatId)) this.rooms.delete(key);
  }
}
module.exports = { ConversationHistory, threadOf, forwarded };
