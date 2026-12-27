const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

// Load the production matcher once, without the operator's environment or credentials.
const settings = { exports: {} };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/config.js'), 'utf8'), {
  module: settings, process: { env: { TELEGRAM_BOT_TOKEN: '888:synthetic' } }, URL,
  require: name => name === 'dotenv' ? { config() {} } : require(name),
});

let chatProfileMethods;
function useRealChatProfiles(h) {
  if (!chatProfileMethods) {
    const os = require('node:os');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sych-init-regression-'));
    const original = process.env.SYCH_DATA_DIR;
    try {
      process.env.SYCH_DATA_DIR = directory;
      chatProfileMethods = require('../src/services/storage').StorageService.prototype;
    } finally {
      if (original === undefined) delete process.env.SYCH_DATA_DIR;
      else process.env.SYCH_DATA_DIR = original;
      assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep));
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
  h.storage.chatProfiles = {};
  h.storage.chatProfilesBlockedUntil = new Map();
  h.storage.saveChatProfiles = () => {};
  h.storage.getChatProfile = chatProfileMethods.getChatProfile;
  h.storage.updateChatProfile = chatProfileMethods.updateChatProfile;
}

function harness({ manualProfileTimer = true, config = {} } = {}) {
  const profileTimers = [];
  const timerSet = (fn, ms, ...args) => {
    if (manualProfileTimer && ms === 10000) {
      const timer = { fn, cancelled: false, unref() {} }; profileTimers.push(timer); return timer;
    }
    return setTimeout(fn, ms, ...args);
  };
  const timerClear = timer => profileTimers.includes(timer) ? timer.cancelled = true : clearTimeout(timer);
  const state = { sent: [], reminders: [], answers: [], summaries: [], tldrSummaries: [], parses: [], immediate: [], profileDescriptions: [], download: Buffer.from('audio'), transcript: 'Обычное сообщение.', muted: false, plan: { kind: 'answer' } };
  const storage = { isBanned: () => Boolean(state.banned), hasChat: () => true, updateChatName() {}, trackUser() {},
    isTopicMuted: () => state.muted, getProfile: () => ({}), getChatProfile: () => ({ topic: 'test' }),
    getUserInstruction: () => '', addReminder: (...args) => state.reminders.push(args),
    getProfilesForUsers: () => ({}), bulkUpdateProfiles: (...args) => (state.profileWrites ||= []).push(args),
    updateChatProfile: (...args) => (state.chatProfileWrites ||= []).push(args) };
  storage.forgetUser = async () => {
    if (state.forgetResponder) await state.forgetResponder();
    return { profilesRemoved: 1, chatReferencesRemoved: 0, remindersRemoved: 0,
      instructionsRemoved: 0, chatProfilesReset: 0, backupsScrubbed: 0 };
  };
  storage.findProfileByQuery = () => state.targetProfile || null;
  const ai = {
    summarizeLongMessage: async text => { state.tldrSummaries.push(text); return state.tldrResponder
      ? state.tldrResponder(text) : 'Автор объясняет устройство нового инструмента. Оригинал полезен тем, кто планирует его подключать.'; },
    transcribeAudio: async () => state.transcriptionResponder ? state.transcriptionResponder() : ({ text: state.transcript }),
    summarizeVoiceTranscript: async text => { state.summaries.push(text); return 'Краткий текст'; },
    getResponse: async (history, input, media, mimeType, instruction, profile, spontaneous, chatProfile, externalContext, policy) => {
      state.answers.push({ input, history: [...history], media, mimeType, externalContext, chatProfile });
      return state.answerResponder ? state.answerResponder(policy) : '4';
    },
    analyzeUserImmediate: async (input, profile, context) => { state.immediate.push(input); (state.relationshipContexts ||= []).push(context); return null; },
    analyzeBatch: async messages => { (state.batches ||= []).push(messages); return {}; }, analyzeChatProfile: async () => ({}),
    describeImage: async () => null,
    generateProfileDescription: async (profile, targetName) => {
      state.profileDescriptions.push({ profile, targetName });
      return state.profileResponder ? state.profileResponder(profile) : 'Проверенное досье';
    },
    parseReminder: async (...args) => { state.parses.push(args); return state.plan; },
  };
  let messageId = 100;
  const sendRich = async (bot, chatId, content, opts) => {
    const sent = { messageId: ++messageId, chatId, content, opts };
    if (state.sendResponder) {
      const result = await state.sendResponder(content, chatId);
      if (result !== undefined) { state.sent.push(sent); return result; }
    }
    state.sent.push(sent); return sent;
  };
  const dependencies = {
    './ephemeral': require('../src/core/ephemeral'),
    '../services/publication': require('../src/services/publication'),
    '../services/storage': storage, '../services/ai': ai,
    '../config': { adminId: 999, botId: 888, contextSize: 30, triggerRegex: settings.exports.triggerRegex, ...config },
    axios: { get: async () => ({ data: state.download }) }, child_process: {},
    '../utils/rich': { sendRich, escapeHtml: x => String(x), normalizeMd: x => x,
      quoteFallback: () => null, formatVoiceMessage: x => ({ html: `VOICE CARD: ${x.text}` }) },
    '../utils/privacy': require('../src/utils/privacy'), '../utils/profile-query': require('../src/utils/profile-query'),
    '../utils/help': require('../src/utils/help'), '../utils/commands': require('../src/utils/commands'), '../services/documents': require('../src/services/documents'), '../utils/reminders': require('../src/utils/reminders'),
    '../utils/conversation-followups': require('../src/utils/conversation-followups'),
    '../utils/auto-tldr': require('../src/utils/auto-tldr'),
  };
  const box = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/core/logic.js'), 'utf8'), {
    module: box, require: n => { assert.ok(Object.hasOwn(dependencies, n), n); return dependencies[n]; },
    Buffer, console: { log(...args) { (state.logs ||= []).push(args); }, error(...args) { (state.logs ||= []).push(args); }, warn() {} },
    setTimeout: timerSet, clearTimeout: timerClear, setInterval, clearInterval,
    Math: { floor: Math.floor, random: () => 0.75 },
  });
  const bot = { getFileLink: async id => { (state.files ||= []).push(id); return 'mock://' + id; }, sendChatAction: async () => {},
    getMe: async () => ({ username: 'Siitch_bot' }),
    sendMessage: async (...args) => {
      (state.legacySends ||= []).push(args);
      return state.legacyResponder ? state.legacyResponder(...args) : { message_id: ++messageId };
    } };
  return { state, ai, storage, bot, async flushProfiles() {
    for (const timer of profileTimers.splice(0)) if (!timer.cancelled) timer.fn();
    await new Promise(setImmediate);
  }, async message(overrides, options) {
    const msg = { message_id: ++messageId, from: { id: 999, first_name: 'Тест' },
      chat: { id: -100, type: 'supergroup' }, is_topic_message: true, message_thread_id: 184, ...overrides };
    await box.exports.processMessage(bot, msg, options); return msg;
  } };
}

test('an unconfirmed gallery recovery does not trigger a duplicate emergency message', async () => {
  const { state, message } = harness();
  let attempts = 0;
  state.sendResponder = async () => {
    attempts++;
    throw Object.assign(new Error('Gallery delivery unconfirmed'), { code: 'RICH_DELIVERY_UNCONFIRMED' });
  };
  await message({ text: 'Сыч, покажи как выглядит буханка' });
  assert.equal(attempts, 1);
  assert.equal(state.legacySends?.length || 0, 0);
});

test('ordinary unaddressed conversation gains and loses reputation through one background channel', async () => {
  const h = harness({ manualProfileTimer: true });
  h.ai.analyzeBatch = async messages => ({ 999: { relationshipEvents: messages.map(m => ({ messageId: m.messageId,
    delta: m.text.includes('полезный') ? 1 : -1 })) } });
  await h.message({ message_id: 1, text: 'Вот полезный разбор ошибки для всех.' });
  await h.message({ message_id: 2, text: 'бессмысленный повторный спам' });
  assert.equal(h.state.answers.length, 0);
  await h.flushProfiles();
  const events = h.state.profileWrites.flatMap(call => Object.values(call[1]).map(update => update.relationshipEvent).filter(Boolean));
  assert.deepEqual(JSON.parse(JSON.stringify(events)), [{ messageId: 1, delta: 1 }, { messageId: 2, delta: -1 }]);
  assert.equal(h.state.immediate.length, 0);
});

test('an answered request is scored once by the observer, never a second time after the answer', async () => {
  const h = harness({ manualProfileTimer: true });
  h.ai.analyzeBatch = async messages => ({ 999: { relationshipEvents: messages.map(m => ({ messageId: m.messageId, delta: 1 })) } });
  await h.message({ message_id: 10, text: 'Сыч, спасибо за полезный разговор' });
  await h.flushProfiles();
  assert.equal(h.state.answers.length, 1);
  assert.equal(h.state.immediate.length, 0);
  assert.equal(h.state.profileWrites.filter(call => call[1][999]?.relationshipEvent).length, 1);
});

test('a flush due during an active drain processes the small new backlog when the drain ends', async () => {
  const h = harness(), batches = [];
  h.ai.analyzeBatch = messages => new Promise(resolve => batches.push({ messages, resolve }));
  await h.message({ message_id: 1, text: 'Первая реплика' }); await h.flushProfiles();
  await h.message({ message_id: 2, text: 'Вторая реплика' }); await h.flushProfiles();
  assert.equal(batches.length, 1);
  batches[0].resolve({}); await new Promise(setImmediate);
  assert.equal(batches.length, 2);
  assert.deepEqual([...batches[1].messages.map(m => m.messageId)], [2]);
  batches[1].resolve({}); await new Promise(setImmediate);
});

test('a failed background batch waits for another input instead of retrying on a timer forever', async () => {
  const h = harness(), batches = [];
  h.ai.analyzeBatch = async messages => { batches.push(messages); return null; };
  await h.message({ message_id: 1, text: 'Реплика' }); await h.flushProfiles();
  await h.flushProfiles(); await h.flushProfiles();
  assert.equal(batches.length, 1);
  await h.message({ message_id: 2, text: 'Новая реплика' }); await h.flushProfiles();
  assert.equal(batches.length, 2);
  assert.deepEqual([...batches[1].map(m => m.messageId)], [1, 2]);
});

test('duplicate delivery during a failed active batch cannot poison the retry with ambiguous IDs', async () => {
  const h = harness(), batches = [];
  h.ai.analyzeBatch = messages => new Promise(resolve => batches.push({ messages, resolve }));
  await h.message({ message_id: 1, text: 'Реплика' }); await h.flushProfiles();
  await h.message({ message_id: 1, text: 'Реплика' });
  batches[0].resolve(null); await new Promise(setImmediate);
  await h.message({ message_id: 2, text: 'Новая реплика' }); await h.flushProfiles();
  assert.deepEqual([...batches[1].messages.map(m => m.messageId)], [1, 2]);
  batches[1].resolve({ 999: { relationshipEvents: [{ messageId: 1, delta: 1 }, { messageId: 2, delta: 1 }] } });
  await new Promise(setImmediate);
  assert.equal(h.state.profileWrites.filter(call => call[1][999]?.relationshipEvent).length, 2);
});

test('forgetting a context author invalidates nearby reputation but retains another authors own evidence', async () => {
  const h = harness(); let finish;
  h.ai.analyzeBatch = () => new Promise(resolve => { finish = resolve; });
  await h.message({ message_id: 1, from: { id: 42 }, text: 'Слова участника A' });
  await h.message({ message_id: 2, text: 'Я люблю шахматы.' }); await h.flushProfiles();
  await h.message({ from: { id: 42 }, text: 'Сыч, забудь меня' });
  finish({ 999: { factEvidence: [{ userId: '999', messageId: '2', quote: 'Я люблю шахматы.' }],
    relationshipEvents: [{ messageId: 2, delta: 1, attitude: 'Отношение из старого контекста' }] } });
  await new Promise(setImmediate);
  assert.equal(h.state.profileWrites.length, 1);
  assert.deepEqual(Object.keys(h.state.profileWrites[0][1][999]), ['factEvidence']);
});

test('context dependency is checked again inside the storage queue and stays scoped to its topic', async () => {
  const h = harness();
  h.ai.analyzeBatch = async () => ({ 999: { relationshipEvents: [{ messageId: 2, delta: 1 }, { messageId: 3, delta: 1 }] } });
  await h.message({ message_id: 1, from: { id: 42 }, text: 'Контекст' });
  await h.message({ message_id: 2, text: 'Участник B' });
  await h.message({ message_id: 3, text: 'Другой топик', message_thread_id: 185 }); await h.flushProfiles();
  const writes = h.state.profileWrites.filter(call => call[1][999]?.relationshipEvent);
  assert.equal(writes.length, 2);
  await h.message({ from: { id: 42 }, text: 'Сыч, забудь меня' });
  assert.equal(writes[0][2].isCurrent(999), false);
  assert.equal(writes[1][2].isCurrent(999), true);
});

test('a failed detached batch cannot requeue a forgotten replied authors words', async () => {
  const h = harness(), batches = [];
  h.ai.analyzeBatch = messages => new Promise(resolve => batches.push({ messages, resolve }));
  await h.message({ message_id: 2, text: 'Мой ответ', reply_to_message: {
    message_id: 1, from: { id: 42 }, text: 'FORGOTTEN_REPLY_CONTEXT',
  } }); await h.flushProfiles();
  await h.message({ from: { id: 42 }, text: 'Сыч, забудь меня' });
  batches[0].resolve(null); await new Promise(setImmediate);
  await h.message({ message_id: 3, text: 'Новая реплика' }); await h.flushProfiles();
  assert.doesNotMatch(JSON.stringify(batches[1].messages), /FORGOTTEN_REPLY_CONTEXT/);
  batches[1].resolve({}); await new Promise(setImmediate);
});

test('forgetting a reply author during group access lookup removes their context before the model request', async () => {
  const h = harness(), requests = []; let allow, checks = 0;
  h.bot.requireGroupAccess = () => ++checks === 1 ? new Promise(resolve => { allow = resolve; }) : Promise.resolve();
  h.ai.analyzeBatch = async messages => { requests.push(messages); return {}; };
  await h.message({ message_id: 2, text: 'Моя реплика', reply_to_message: {
    message_id: 1, from: { id: 42 }, text: 'FORGOTTEN_BEFORE_MODEL',
  } }); await h.flushProfiles();
  await h.message({ from: { id: 42 }, text: 'Сыч, забудь меня' });
  allow(); await new Promise(setImmediate);
  assert.equal(requests.length, 1);
  assert.doesNotMatch(JSON.stringify(requests), /FORGOTTEN_BEFORE_MODEL/);
});

test('only public human nonforwarded ordinary messages can receive background reputation', async () => {
  const h = harness();
  h.ai.analyzeBatch = async messages => Object.fromEntries(messages.map(m => [String(m.userId), {
    relationshipEvents: messages.filter(other => other.userId === m.userId).map(other => ({ messageId: other.messageId, delta: 1 })),
  }]));
  await h.message({ message_id: 1, text: 'Пересланное', forward_origin: { type: 'user' } });
  await h.message({ message_id: 2, text: 'Бот', from: { id: 77, is_bot: true } });
  await h.message({ message_id: 3, text: 'Анонимный канал', sender_chat: { id: -500 } });
  await h.message({ message_id: 4, text: ' /version@Siitch_bot' });
  h.state.muted = true;
  await h.message({ message_id: 5, text: 'Замьюченное' }); h.state.muted = false;
  await h.message({ message_id: 6, text: 'Сыч, личное', chat: { id: 999, type: 'private' } });
  await h.message({ message_id: 7, text: 'Обычный вклад' }); await h.flushProfiles();
  const events = (h.state.profileWrites || []).flatMap(call => Object.values(call[1]).map(u => u.relationshipEvent).filter(Boolean));
  assert.deepEqual(JSON.parse(JSON.stringify(events)), [{ messageId: 7, delta: 1 }]);
});

test('long messages are split into bounded batches without silently dropping the first messages', async () => {
  const h = harness(), batches = [];
  h.ai.analyzeBatch = async messages => { batches.push(messages); return {}; };
  for (let id = 1; id <= 20; id++) await h.message({ message_id: id, text: 'А'.repeat(8100) });
  await new Promise(setImmediate);
  await h.flushProfiles();
  assert.deepEqual(batches.flatMap(batch => [...batch.map(m => m.messageId)]), Array.from({ length: 20 }, (_, i) => i + 1));
  assert.ok(batches.every(batch => batch.reduce((sum, m) => sum + m.text.length, 0) <= 32000));
});

test('forgetting during voice summary cannot enqueue the old transcript after deletion', async () => {
  const h = harness({ manualProfileTimer: true });
  const batches = [];
  h.ai.analyzeBatch = async messages => { batches.push(messages); return {}; };
  let finish;
  h.ai.summarizeVoiceTranscript = () => new Promise(resolve => { finish = resolve; });
  h.state.transcript = 'OLD_TRANSCRIPT_BEFORE_FORGET';
  const pending = h.message({ message_id: 1, voice: { file_id: 'voice' } });
  await new Promise(setImmediate);
  await h.message({ text: 'Сыч, забудь меня' });
  finish('Кратко'); await pending;
  for (let id = 2; id <= 20; id++) await h.message({ message_id: id, text: 'Новая реплика' });
  await h.flushProfiles();
  assert.ok(batches.every(batch => batch.every(message => !message.text.includes('OLD_TRANSCRIPT_BEFORE_FORGET'))));
});

test('group delivery does not cut off the last link in a long collected source list', async () => {
  const { state, message } = harness();
  const { renderFoundSources } = require('../src/services/research');
  const foundSources = Array.from({ length: 24 }, (_, index) => ({ title: `Source ${index}`, url: `https://example.org/${index}?q=${'a'.repeat(1500)}` }));
  const list = renderFoundSources({ foundSources });
  assert.ok(list.length > 30000);
  state.answerResponder = policy => { policy.onFoundSources(); return list; };
  await message({ text: 'Сыч, покажи ссылки' });
  assert.ok(state.sent.at(-1).content.markdown.includes(foundSources.at(-1).url));
});

test('observer detaches twenty messages once and retains message22 for the next nonoverlapping batch', async () => {
  const { message, ai, storage } = harness();
  storage.getProfilesForUsers = () => ({});
  storage.bulkUpdateProfiles = () => {};
  const batches = [];
  ai.analyzeBatch = messages => new Promise(resolve => batches.push({ ids: messages.map(m => m.messageId), resolve }));
  for (let id = 1; id <= 21; id++) await message({ message_id: id, text: 'Обычная реплика' });
  assert.equal(batches.length, 1);
  assert.equal(batches[0].ids.length, 20);
  await message({ message_id: 22, text: 'Новая реплика' });
  batches[0].resolve({}); await new Promise(setImmediate);
  for (let id = 23; id <= 40; id++) await message({ message_id: id, text: 'Обычная реплика' });
  assert.equal(batches.length, 2);
  assert.deepEqual([...batches[1].ids], Array.from({ length: 20 }, (_, i) => i + 21));
  batches[1].resolve({}); await new Promise(setImmediate);
});

test('observer drains accumulated batches sequentially and preserves new input after technical failure', async () => {
  for (const failed of [false, true]) {
    const { message, ai } = harness();
    const batches = [];
    ai.analyzeBatch = messages => new Promise(resolve => batches.push({ ids: messages.map(m => m.messageId), resolve }));
    for (let id = 1; id <= 41; id++) await message({ message_id: id, text: 'Реплика' });
    assert.equal(batches.length, 1);
    batches[0].resolve(failed ? null : {}); await new Promise(setImmediate);
    if (failed) {
      assert.equal(batches.length, 1, 'An unavailable batch is not retried in a loop');
      await message({ message_id: 42, text: 'Новая реплика' });
      assert.equal(batches.length, 2);
      assert.deepEqual([...batches[1].ids], Array.from({ length: 20 }, (_, i) => i + 1));
      batches[1].resolve({}); await new Promise(setImmediate);
    }
    const next = batches[failed ? 2 : 1];
    assert.ok(next, 'A full backlog drains without another incoming message');
    assert.deepEqual([...next.ids], Array.from({ length: 20 }, (_, i) => i + 21));
    next.resolve({}); await new Promise(setImmediate);
    for (let id = failed ? 43 : 42; id <= 60; id++) await message({ message_id: id, text: 'Реплика' });
    assert.deepEqual([...batches.at(-1).ids], Array.from({ length: 20 }, (_, i) => i + 41));
    batches.at(-1).resolve({}); await new Promise(setImmediate);
  }
});

test('one answered message collects facts and its sole relationship event from the observer', async () => {
  const { message, ai, state } = harness();
  let finishBatch;
  ai.analyzeBatch = () => new Promise(resolve => { finishBatch = resolve; });
  ai.analyzeUserImmediate = async input => ({ relationshipEvent: { messageId: input.messageId, delta: 1 } });
  for (let id = 1; id <= 19; id++) await message({ message_id: id, text: 'Реплика' });
  let finishAnswer;
  state.answerResponder = () => new Promise(resolve => { finishAnswer = resolve; });
  const answer = message({ message_id: 20, text: 'Сыч, спасибо' }); await new Promise(setImmediate);
  finishBatch({ 999: { relationship: 53, attitude: 'Недопустимое мнение batch', relationshipEvent: { messageId: 20, delta: 3 },
    relationshipEvents: [{ messageId: 20, delta: 1 }],
    factEvidence: [{ userId: '999', messageId: '20', quote: 'Сыч, спасибо' }] } });
  await new Promise(setImmediate);
  finishAnswer('Пожалуйста'); await answer; await new Promise(setImmediate);
  const updates = state.profileWrites.map(call => call[1]['999']);
  assert.equal(updates.length, 2);
  assert.deepEqual(Object.keys(updates[0]), ['factEvidence']);
  assert.deepEqual(JSON.parse(JSON.stringify(updates[1])), { relationshipEvent: { messageId: 20, delta: 1 } });
});

test('background inputs preserve authors, topic and business scope without inserting bot answers', async () => {
  const { message, state, flushProfiles } = harness();
  state.answerResponder = () => `BOT_${state.answers.at(-1).input.text}`;
  await message({ text: 'Сыч, OWN_OLD' });
  await message({ text: 'Сыч, FOREIGN_USER', from: { id: 77, first_name: 'Чужой' } });
  await message({ text: 'Сыч, FOREIGN_TOPIC', message_thread_id: 185 });
  await message({ text: 'Сыч, FOREIGN_BUSINESS', business_connection_id: 'another' });
  await message({ text: 'FORWARDED_TEXT', forward_origin: { type: 'user' } });
  let finish;
  state.answerResponder = () => new Promise(resolve => { finish = resolve; });
  const pending = message({ text: 'Сыч, TARGET_NOW' });
  await new Promise(setImmediate);
  await message({ text: 'FUTURE_MESSAGE' });
  finish('CURRENT_BOT_REPLY'); await pending;
  await flushProfiles();
  const batch = state.batches.at(-1);
  assert.equal(batch.find(m => m.text.includes('FOREIGN_USER')).userId, 77);
  const own = batch.find(m => m.text.includes('OWN_OLD'));
  assert.notEqual(batch.find(m => m.text.includes('FOREIGN_TOPIC')).scope, own.scope);
  assert.notEqual(batch.find(m => m.text.includes('FOREIGN_BUSINESS')).scope, own.scope);
  assert.equal(batch.find(m => m.text === 'FORWARDED_TEXT').isForwarded, true);
  assert.doesNotMatch(JSON.stringify(batch), /BOT_|CURRENT_BOT_REPLY/);
});

test('relationship context never attributes a generated image description to its sender', async () => {
  const { ai, message, state, flushProfiles } = harness();
  ai.describeImage = async () => 'FOREIGN_PHOTO_DESCRIPTION';
  await message({ text: 'Сыч, посмотри', reply_to_message: {
    message_id: 10, from: { id: 77 }, photo: [{ file_id: 'foreign-photo' }],
  } });
  await new Promise(setImmediate);
  await message({ text: 'Сыч, продолжаем' });
  assert.ok(state.answers.at(-1).history.some(entry => entry.text.includes('FOREIGN_PHOTO_DESCRIPTION')),
    'The image-memory enrichment must actually have occurred');
  await flushProfiles();
  const context = state.batches.at(-1);
  assert.equal(context[0].text, 'Сыч, посмотри');
  assert.doesNotMatch(JSON.stringify(context), /FOREIGN_PHOTO_DESCRIPTION/);
});

test('background batch restores message order after late voice recognition', async () => {
  const { message, state, flushProfiles } = harness();
  await message({ message_id: 10, text: 'Сыч, OLD_MESSAGE' });
  let finish;
  state.transcriptionResponder = () => new Promise(resolve => { finish = resolve; });
  const pending = message({ message_id: 30, voice: { file_id: 'voice' } });
  await new Promise(setImmediate);
  await message({ message_id: 31, text: 'Сыч, FUTURE_MESSAGE' });
  finish({ text: 'Сыч, VOICE_MESSAGE' }); await pending;
  await flushProfiles();
  assert.deepEqual([...state.batches.at(-1).map(m => m.messageId)], [10, 30, 31]);
});

test('forgetting during command address resolution invalidates its earlier relationship context', async () => {
  const { message, state, bot, flushProfiles } = harness();
  await message({ text: 'Сыч, FORGOTTEN_MESSAGE' });
  let finish;
  bot.getMe = () => new Promise(resolve => { finish = resolve; });
  const before = state.immediate.length;
  const pending = message({ text: '/comment@Siitch_bot Сыч, спасибо' });
  await new Promise(setImmediate);
  await message({ text: 'Сыч, забудь меня' });
  finish({ username: 'Siitch_bot' }); await pending;
  assert.equal(state.immediate.length, before, 'Stale address resolution must not resurrect forgotten context');
  assert.equal(state.answers.length, 1);
  await message({ text: 'Сыч, новый разговор' });
  await flushProfiles();
  assert.doesNotMatch(JSON.stringify(state.batches.at(-1)), /FORGOTTEN_MESSAGE|\/comment/);
});

test('forgotten in-flight batch results and failed-batch requeue cannot resurrect that user', async () => {
  for (const failed of [false, true]) {
    const { message, ai, state } = harness();
    const batches = [];
    ai.analyzeBatch = messages => new Promise(resolve => batches.push({ messages, resolve }));
    for (let id = 1; id <= 20; id++) await message({ message_id: id, from: { id: id <= 10 ? 42 : 999 }, text: 'Реплика' });
    await message({ text: 'Сыч, забудь меня', from: { id: 42 } });
    batches[0].resolve(failed ? null : {
      42: { factEvidence: [{ userId: '42', messageId: '1', quote: 'Удалённые слова' }] },
      999: { factEvidence: [{ userId: '999', messageId: '11', quote: 'Реплика' }] },
    });
    await new Promise(setImmediate);
    assert.ok(!(state.profileWrites || []).some(call => call[1]['42']));
    for (let id = 21; id <= (failed ? 30 : 40); id++) await message({ message_id: id, text: 'Новая реплика' });
    assert.equal(batches.length, 2);
    assert.ok(batches[1].messages.every(message => message.userId === 999));
    batches[1].resolve({}); await new Promise(setImmediate);
  }
});

test('forget/reset invalidates late background events and queued profile writes', async () => {
  for (const command of ['Сыч, забудь меня', '/reset@Siitch_bot']) {
    const h = harness();
    let finish;
    h.ai.analyzeBatch = () => new Promise(resolve => { finish = resolve; });
    await h.message({ message_id: 10, text: 'Сыч, привет' });
    await h.flushProfiles();
    await h.message({ text: command });
    finish({ 999: { relationshipEvents: [{ messageId: 10, delta: 3 }] } }); await new Promise(setImmediate);
    assert.equal(h.state.profileWrites?.length || 0, 0);

    h.ai.analyzeBatch = async () => ({ 999: { relationshipEvents: [{ messageId: 11, delta: 1 }] } });
    await h.message({ message_id: 11, text: 'Сыч, привет' }); await new Promise(setImmediate);
    await h.flushProfiles();
    const guard = h.state.profileWrites.at(-1)[2].isCurrent;
    assert.equal(guard(999), true);
    await h.message({ text: command });
    assert.equal(guard(999), false, 'The actual storage queue must be able to reject a write after a later reset');
  }
});

test('chat profile drain also detaches its batch and preserves message51; reset cancels in-flight output', async () => {
  const h = harness(), batches = [];
  h.ai.analyzeChatProfile = messages => new Promise(resolve => batches.push({ ids: messages.map(message => message.messageId), resolve }));
  for (let id = 1; id <= 51; id++) await h.message({ message_id: id, text: 'Реплика' });
  assert.equal(batches.length, 1);
  assert.equal(batches[0].ids.length, 50);
  batches[0].resolve({ topic: 'Синтетическая тема' }); await new Promise(setImmediate);
  for (let id = 52; id <= 100; id++) await h.message({ message_id: id, text: 'Реплика' });
  assert.equal(batches.length, 2);
  assert.deepEqual([...batches[1].ids], Array.from({ length: 50 }, (_, i) => i + 51));
  await h.message({ text: '/reset@Siitch_bot' });
  batches[1].resolve({ topic: 'Удалённая тема' }); await new Promise(setImmediate);
  assert.equal(h.state.chatProfileWrites.length, 1);
});

test('chat analysis timeout releases its drain for a later input without losing the detached batch', async () => {
  const h = harness(), batches = [];
  h.ai.analyzeChatProfile = messages => new Promise(resolve => batches.push({ ids: messages.map(message => message.messageId), resolve }));
  for (let id = 1; id <= 51; id++) await h.message({ message_id: id, text: 'Реплика' });
  batches[0].resolve(null); await new Promise(setImmediate);
  assert.equal(batches.length, 1, 'No autonomous retry loop after a technical failure');
  await h.message({ message_id: 52, text: 'Новая реплика' });
  assert.equal(batches.length, 2);
  assert.deepEqual([...batches[1].ids], Array.from({ length: 50 }, (_, i) => i + 1));
  batches[1].resolve({}); await new Promise(setImmediate);
  for (let id = 53; id <= 100; id++) await h.message({ message_id: id, text: 'Реплика' });
  assert.deepEqual([...batches[2].ids], Array.from({ length: 50 }, (_, i) => i + 51));
  batches[2].resolve({}); await new Promise(setImmediate);
});

test('pending deletion excludes newly buffered user messages and stale results while preserving other users', async () => {
  const h = harness(), batches = [];
  h.ai.analyzeBatch = messages => new Promise(resolve => batches.push({ messages, resolve }));
  for (let id = 1; id <= 20; id++) await h.message({ message_id: id, from: { id: id <= 10 ? 42 : 999 }, text: 'Реплика' });
  let finishDeletion;
  h.state.forgetResponder = () => new Promise(resolve => { finishDeletion = resolve; });
  const deletion = h.message({ text: 'Сыч, забудь меня', from: { id: 42 } }); await new Promise(setImmediate);
  await h.message({ message_id: 21, from: { id: 42 }, text: 'Сообщение во время удаления' });
  batches[0].resolve(null); await new Promise(setImmediate);
  for (let id = 22; id <= 31; id++) await h.message({ message_id: id, text: 'Реплика' });
  assert.equal(batches.length, 2);
  assert.ok(batches[1].messages.every(message => message.userId === 999));
  finishDeletion(); await deletion;
  batches[1].resolve({ 42: { factEvidence: [{ userId: '42', messageId: '21', quote: 'Сообщение во время удаления' }] } });
  await new Promise(setImmediate);
  assert.ok(!(h.state.profileWrites || []).some(call => call[1]['42']));
});

test('empty chat profile initialization cannot overlap another initialization or publish after reset', async () => {
  const h = harness(), calls = [];
  useRealChatProfiles(h);
  h.ai.analyzeChatProfile = messages => new Promise(resolve => calls.push({ messages, resolve }));
  for (let id = 1; id <= 9; id++) await h.message({ message_id: id, text: 'Реплика', is_topic_message: false });
  await h.message({ message_id: 10, text: 'Сыч, привет', is_topic_message: false });
  await h.message({ message_id: 11, text: 'Сыч, привет снова', is_topic_message: false });
  const count = calls.length;
  await h.message({ message_id: 12, text: '/reset@Siitch_bot', is_topic_message: false });
  for (const call of calls) call.resolve({ topic: 'OLD_TOPIC_BEFORE_RESET' });
  await new Promise(setImmediate);
  assert.equal(h.storage.getChatProfile(-100).topic, null, 'A reset invalidates initialization before the actual storage update');
  assert.equal(count, 1, 'Only one chat analysis may run at a time');
});

test('chat profile initialization releases its shared drain and starts a full accumulated batch after failure', async () => {
  for (const throws of [false, true]) {
    const h = harness(), calls = [];
    useRealChatProfiles(h);
    h.ai.analyzeChatProfile = messages => new Promise((resolve, reject) => calls.push({ messages, resolve, reject }));
    for (let id = 1; id <= 50; id++) await h.message({ message_id: id, text: id === 10 ? 'Сыч, привет' : 'Реплика', is_topic_message: false });
    const count = calls.length;
    if (throws) calls[0].reject(new Error('synthetic failure')); else calls[0].resolve(null);
    await new Promise(setImmediate);
    assert.equal(count, 1, 'An accumulated batch must wait for the active initialization');
    assert.equal(calls.length, 2, 'The ready batch starts when initialization releases the drain');
    assert.deepEqual([...calls[1].messages.map(message => message.messageId)], Array.from({ length: 50 }, (_, i) => i + 1));
    calls[1].resolve({}); await new Promise(setImmediate);
  }
});

test('initialization guards the forgotten author referenced only by a surviving bot reply', async () => {
  const h = harness(), calls = [];
  useRealChatProfiles(h);
  h.ai.analyzeChatProfile = messages => new Promise(resolve => calls.push({ messages, resolve }));
  await h.message({ message_id: 1, text: 'Сыч, привет', from: { id: 42 }, is_topic_message: false });
  for (let id = 2; id <= 29; id++) await h.message({ message_id: id, text: 'Реплика', is_topic_message: false });
  await h.message({ message_id: 30, text: 'Сыч, привет снова', is_topic_message: false });
  assert.equal(calls.length, 1);
  await h.message({ text: 'Сыч, забудь меня', from: { id: 42 }, is_topic_message: false });
  calls[0].resolve({ topic: 'TOPIC_FROM_FORGOTTEN_REPLY' }); await new Promise(setImmediate);
  assert.equal(h.storage.getChatProfile(-100).topic, null);
});

test('spoken Sych request gets one ordinary answer without a transcript card or summary', async () => {
  const { state, message } = harness();
  state.transcript = 'Сыч, сколько будет 2+2?';
  await message({ voice: { file_id: 'v' } });
  assert.equal(state.answers.length, 1);
  assert.equal(state.answers[0].input.text, state.transcript);
  assert.equal(state.sent.length, 1);
  assert.equal(state.sent[0].content.markdown, '4');
  assert.equal(state.sent[0].opts.threadId, 184);
  assert.equal(state.summaries.length, 0);
});

test('spoken reply continues the dialog without needing the name; captions also call the bot', async () => {
  for (const overrides of [{ reply_to_message: { message_id: 2, from: { id: 888 }, text: 'Прошлый ответ' } }, { caption: 'Сыч, ответь на вопрос' }]) {
    const { state, message } = harness();
    state.transcript = 'А почему?';
    await message({ voice: { file_id: 'v' }, ...overrides });
    assert.equal(state.answers.length, 1);
    assert.equal(state.summaries.length, 0);
    assert.equal(state.sent.length, 1);
  }
});

test('voice download retries a network failure once and distinguishes permanent errors', async () => {
  const { bot, state, message } = harness();
  let attempts = 0;
  bot.getFileLink = async () => {
    if (++attempts === 1) throw Object.assign(new Error('fetch failed'), { code: 'EFATAL' });
    return 'mock://voice';
  };
  await message({ voice: { file_id: 'v' } });
  assert.equal(attempts, 2);
  assert.equal(state.sent.length, 1);
  assert.match(state.sent[0].content.html, /VOICE CARD/);
  bot.getFileLink = async () => {
    attempts++;
    throw Object.assign(new Error('private URL'), { response: { statusCode: 400 } });
  };
  await message({ voice: { file_id: 'v' } });
  assert.equal(attempts, 3);
  assert.equal(state.sent.length, 2);
  assert.match(state.sent[1].content.markdown, /скачать аудио/);
  assert.doesNotMatch(state.sent[1].content.markdown, /private URL/);
});

test('ordinary voice remains a transcript card, and muted voice produces no output', async () => {
  const { state, message } = harness();
  await message({ voice: { file_id: 'v' } });
  assert.equal(state.sent.length, 1);
  assert.match(state.sent[0].content.html, /VOICE CARD/);
  assert.equal(state.answers.length, 0);
  state.muted = true;
  state.transcript = 'Сыч, сколько будет 2+2?';
  await message({ voice: { file_id: 'v' } });
  assert.equal(state.sent.length, 1);
  assert.equal(state.answers.length, 0);
});

test('informational remind question reaches the normal answer without scheduling', async () => {
  const { state, message } = harness();
  await message({ text: 'Сыч, напомни, сколько раз Путин участвовал в дебатах?' });
  assert.equal(state.answers.length, 1);
  assert.equal(state.reminders.length, 0);
  assert.equal(state.sent.length, 1);
});

test('voice scheduling uses the same handler, preserving topic and original announcement', async () => {
  const { state, message } = harness();
  state.transcript = 'Сыч, напомни завтра в двенадцать';
  state.plan = { kind: 'schedule', targetTime: '2030-01-01T07:00:00Z', reminderText: 'Посмотреть стрим' };
  await message({ voice: { file_id: 'v' }, reply_to_message: { message_id: 12, text: 'Анонс стрима', date: 1790000000 } });
  assert.equal(state.parses[0][1], 'Анонс стрима');
  assert.equal(state.reminders.length, 1);
  assert.equal(state.reminders[0][5].threadId, 184);
  assert.equal(state.reminders[0][5].sourceMessageId, 12);
  assert.equal(state.summaries.length, 0);
  assert.equal(state.answers.length, 0);
  assert.equal(state.sent.length, 1);
});

test('clarification retains original intent and accepts only an exact reply from the same user and topic', async () => {
  const { state, message } = harness();
  state.plan = { kind: 'clarify', question: 'Во сколько завтра?' };
  await message({ text: 'Сыч, напомни завтра', reply_to_message: { message_id: 12, text: 'Анонс стрима' } });
  const question = state.sent[0];
  const reply = { message_id: question.messageId, from: { id: 888 }, text: question.content.markdown };
  const parses = state.parses.length;
  await message({ text: 'в 12', reply_to_message: reply, from: { id: 42, first_name: 'Другой' } });
  await message({ text: 'в 12', reply_to_message: reply, message_thread_id: 185 });
  assert.equal(state.parses.length, parses);
  state.plan = { kind: 'schedule', targetTime: '2030-01-01T07:00:00Z', reminderText: 'Стрим' };
  await message({ text: 'в 12', reply_to_message: reply });
  assert.equal(state.reminders.length, 1);
  assert.match(state.parses.at(-1)[0], /Сыч, напомни завтра.*\n.*в 12/);
  assert.equal(state.parses.at(-1)[1], 'Анонс стрима');
  await message({ text: 'в 12', reply_to_message: reply });
  assert.equal(state.reminders.length, 1, 'consumed clarification cannot schedule twice');
});

test('cancelling a pending clarification creates no reminder', async () => {
  const { state, message } = harness();
  state.plan = { kind: 'clarify', question: 'Когда?' };
  await message({ text: 'Сыч напомни купить молоко' });
  const prompt = state.sent[0];
  state.plan = { kind: 'cancel' };
  await message({ text: 'отмена', reply_to_message: { message_id: prompt.messageId, from: { id: 888 }, text: prompt.content.markdown } });
  assert.equal(state.reminders.length, 0);
  assert.match(state.sent.at(-1).content.markdown, /не создаю/);
});

test('TXT captions and replies supply decoded file text without image media', async () => {
  for (const byReply of [false, true]) {
    const { state, message } = harness();
    state.download = Buffer.from('Маркер документа: FILE_TEST_731. Цена 270 рублей.', 'utf8');
    const document = { file_id: 'txt', file_name: 'sample.txt', mime_type: 'text/plain', file_size: state.download.length };
    await message(byReply
      ? { text: 'Сыч, прочитай файл', reply_to_message: { message_id: 21, from: { id: 77 }, document } }
      : { caption: 'Сыч, прочитай файл', document });
    assert.equal(state.answers.length, 1);
    assert.equal(state.answers[0].media, null);
    assert.match(state.answers[0].externalContext, /FILE_TEST_731/);
    assert.match(state.answers[0].externalContext, /270 рублей/);
  }
});

test('octet-stream TXT is decoded but PNG and PDF retain native media', async () => {
  const { state, message } = harness();
  state.download = Buffer.from('Документ с обычным текстом');
  await message({ caption: 'Сыч, прочитай', document: {
    file_id: 'txt', file_name: 'sample.txt', mime_type: 'application/octet-stream', file_size: state.download.length } });
  assert.equal(state.answers.length, 1);
  assert.equal(state.answers[0].media, null);
  assert.match(state.answers[0].externalContext, /обычным текстом/);
  for (const mime of ['image/png', 'application/pdf']) {
    state.download = Buffer.from(mime === 'image/png' ? 'synthetic PNG' : '%PDF-synthetic');
    await message({ caption: 'Сыч, прочитай', document: {
      file_id: mime, file_name: mime === 'image/png' ? 'a.png' : 'a.pdf', mime_type: mime, file_size: state.download.length } });
    assert.ok(Buffer.isBuffer(state.answers.at(-1).media));
    assert.equal(state.answers.at(-1).mimeType, mime);
  }
});

test('binary TXT produces a readable error without sending bytes to the AI', async () => {
  const { state, message } = harness();
  state.download = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 1, 2, 3, 0]);
  await message({ caption: 'Сыч, прочитай файл', document: {
    file_id: 'binary', file_name: 'pretend.txt', mime_type: 'text/plain', file_size: state.download.length } });
  assert.equal(state.answers.length, 0);
  assert.equal(state.sent.length, 1);
  assert.match(state.sent[0].content.markdown, /Не смог разобрать файл/);
});

test('background profile inputs retain actual ownership and never append generated text', async () => {
  const { state, message, flushProfiles } = harness();
  await message({ from: { id: 41, first_name: 'Другой' }, text: 'Сыч, я живу в тестовом городе Alpha.' });
  await message({ from: { id: 999, first_name: 'Тест' }, date: 1790000000, text: 'Сыч, привет!' });
  await flushProfiles();
  const input = state.batches.at(-1).find(m => m.userId === 999);
  assert.equal(input.userId, 999);
  assert.equal(input.text, 'Сыч, привет!');
  assert.equal(input.date, 1790000000);
  assert.ok(Number.isInteger(input.messageId));
  assert.equal(JSON.stringify(input).includes('Alpha'), false);
  assert.equal(JSON.stringify(input).includes('Сыч: 4'), false);
});

test('self dossier requests use the same guarded description path as a participant query', async () => {
  for (const text of ['Сыч кто я?', 'Сыч, расскажи про меня', 'Сыч, что ты знаешь обо мне?']) {
    const { state, message } = harness();
    await message({ text });
    assert.equal(state.profileDescriptions.length, 1);
    assert.equal(state.profileDescriptions[0].profile.userId, 999);
    assert.equal(state.answers.length, 0);
    assert.equal(state.sent[0].content.markdown, 'Проверенное досье');
  }
  const { state, message } = harness();
  await message({ text: 'Сыч, кто я из героев книги?' });
  assert.equal(state.profileDescriptions.length, 0, 'creative queries stay in ordinary conversation');
  assert.equal(state.answers.length, 1);
});

test('reply-to-bot self dossier requests cannot bypass the audited profile path', async () => {
  const { state, message } = harness();
  await message({ text: 'Кто я?', reply_to_message: { message_id: 10, from: { id: 888 }, text: 'Привет!' } });
  assert.equal(state.profileDescriptions.length, 1);
  assert.equal(state.answers.length, 0);
});

test('forgetting while a self or third-party dossier is being generated cancels its publication', async () => {
  for (const aboutOther of [false, true]) {
    const { state, message } = harness();
    let release;
    state.profileResponder = () => new Promise(resolve => { release = resolve; });
    const targetId = aboutOther ? 42 : 999;
    if (aboutOther) state.targetProfile = { userId: 42, facts: 'Удаляемая тестовая информация.' };
    const pending = message({ text: aboutOther ? 'Сыч, расскажи про @target' : 'Сыч кто я?' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof release, 'function');
    await message({ text: 'Сыч, забудь меня', from: { id: targetId, first_name: 'Тест' } });
    release('Удаляемая тестовая информация.');
    await pending;
    assert.equal(state.sent.length, 1);
    assert.match(state.sent[0].content.markdown, /Готово/);
    assert.equal(JSON.stringify(state.sent).includes('Удаляемая тестовая информация'), false);
  }
});

test('dossier requests arriving during persistent deletion cannot read the previous profile', async () => {
  for (const aboutOther of [false, true]) {
    const { state, message } = harness();
    let finishDeletion;
    state.forgetResponder = () => new Promise(resolve => { finishDeletion = resolve; });
    const targetId = aboutOther ? 42 : 999;
    if (aboutOther) state.targetProfile = { userId: 42, facts: 'Удалённые сведения.' };
    const pending = message({ text: 'Сыч, забудь меня', from: { id: targetId, first_name: 'Тест' } });
    await new Promise(resolve => setImmediate(resolve));
    await message({ text: aboutOther ? 'Сыч, расскажи про @target' : 'Сыч кто я?' });
    assert.equal(state.profileDescriptions.length, 0);
    finishDeletion(); await pending;
    assert.equal(state.sent.length, 1);
  }
});

test('forgetting while ordinary delivery fails prevents emergency resending of stale content', async () => {
  const { state, message } = harness();
  let failSend;
  state.sendResponder = content => content.markdown === '4'
    ? new Promise((resolve, reject) => { failSend = reject; }) : Promise.resolve();
  const pending = message({ text: 'Сыч, привет' });
  await new Promise(resolve => setImmediate(resolve));
  await message({ text: 'Сыч, забудь меня' });
  failSend(new Error('Synthetic delivery failure')); await pending;
  assert.equal(state.legacySends?.length || 0, 0);
  assert.equal(state.sent.length, 1);
  assert.match(state.sent[0].content.markdown, /Готово/);
});

test('a confirmed ordinary answer permits an explicit reply to the author own question', async () => {
  const { state, message } = harness();
  const original = await message({ text: 'Сыч, как работает тестовая лицензия?' });
  const continuation = await message({ text: 'Проверь подробнее', reply_to_message: original });
  assert.equal(state.answers.length, 2);
  assert.equal(state.answers[1].input.replyText, original.text);
  assert.equal(state.answers[1].history.some(entry => entry.text === '4'), true);
  await message({ text: 'А теперь сравни', reply_to_message: continuation });
  assert.equal(state.answers.length, 3, 'confirmed followups can themselves receive a followup');
});

test('own-question followups require the same sender, chat, topic, business connection and known target', async () => {
  const { state, message } = harness();
  const original = await message({ text: 'Сыч, вопрос', business_connection_id: 'business-A' });
  for (const overrides of [
    { from: { id: 42, first_name: 'Другой' } },
    { chat: { id: -101, type: 'supergroup' } },
    { message_thread_id: 185 },
    { business_connection_id: 'business-B' },
    { business_connection_id: undefined },
    { reply_to_message: { ...original, message_id: 98765 } },
    { reply_to_message: { ...original, from: { id: 42 } } },
    { reply_to_message: undefined },
  ]) {
    await message({ text: 'Проверь подробнее', business_connection_id: 'business-A', reply_to_message: original, ...overrides });
  }
  assert.equal(state.answers.length, 1);
  await message({ text: 'Проверь подробнее', business_connection_id: 'business-A', reply_to_message: original });
  assert.equal(state.answers.length, 2);
});

test('a delivery still awaiting confirmation cannot authorize an own-question followup', async () => {
  const { state, message } = harness();
  let finishDelivery;
  state.sendResponder = (content, chatId) => chatId === -100 && content.markdown === '4'
    ? new Promise(resolve => { finishDelivery = resolve; }) : undefined;
  const original = { message_id: 220, from: { id: 999 }, text: 'Сыч, вопрос' };
  const pending = message(original);
  await new Promise(resolve => setImmediate(resolve));
  await message({ text: 'Проверь подробнее', reply_to_message: original });
  assert.equal(state.answers.length, 1);
  finishDelivery({ messageId: 221 }); await pending;
  state.sendResponder = null;
  await message({ text: 'Проверь подробнее', reply_to_message: original });
  assert.equal(state.answers.length, 2);
});

test('missing confirmation and failed or uncertain deliveries never authorize followups', async () => {
  for (const scenario of ['missing', 'reported-failed', 'failed', 'uncertain', 'partial']) {
    const { state, message } = harness();
    state.sendResponder = (content, chatId) => {
      if (chatId !== -100 || !content.markdown) return;
      if (scenario === 'missing') return { ok: true };
      if (scenario === 'reported-failed') return { ok: false, messageId: 221 };
      throw new Error(scenario === 'uncertain' ? 'ETIMEDOUT ambiguous delivery' : 'Synthetic rejected formatting');
    };
    if (scenario === 'partial') state.answerResponder = () => 'x'.repeat(4100);
    let legacyChunks = 0;
    state.legacyResponder = () => scenario === 'partial' && ++legacyChunks === 1
      ? { message_id: 221 } : Promise.reject(new Error('Unconfirmed legacy delivery'));
    const original = await message({ text: 'Сыч, вопрос' });
    await message({ text: 'Проверь подробнее', reply_to_message: original });
    assert.equal(state.answers.length, 1, scenario);
  }
});

test('a confirmed emergency plain delivery also permits an own-question followup', async () => {
  const { state, message } = harness();
  state.sendResponder = (content, chatId) => {
    if (chatId === -100 && content.markdown === '4') throw new Error('Synthetic rejected formatting');
  };
  const original = await message({ text: 'Сыч, вопрос' });
  assert.equal(state.legacySends.length, 1);
  state.sendResponder = null;
  await message({ text: 'Проверь подробнее', reply_to_message: original });
  assert.equal(state.answers.length, 2);
});

test('an approved voice followup survives direct-call recomputation and retains source question text', async () => {
  const { state, message } = harness();
  const original = await message({ text: 'Сыч, как это устроено?' });
  state.transcript = 'А почему?';
  await message({ voice: { file_id: 'v' }, reply_to_message: { ...original, text: undefined } });
  assert.equal(state.answers.length, 2);
  assert.equal(state.answers[1].input.replyText, original.text);
  assert.equal(state.summaries.length, 0);
});

test('an answered original voice question retains its recognized text for a later own-question followup', async () => {
  const { state, message } = harness();
  state.transcript = 'Сыч, как это устроено?';
  const original = await message({ voice: { file_id: 'v' } });
  await message({ text: 'Проверь подробнее', reply_to_message: { ...original, text: undefined } });
  assert.equal(state.answers.length, 2);
  assert.equal(state.answers[1].input.replyText, state.transcript);
});

test('forget user and reset chat remove followups, including late in-flight confirmations', async () => {
  for (const command of ['Сыч, забудь меня', '/reset@Siitch_bot']) {
    const { state, message } = harness();
    const original = await message({ text: 'Сыч, вопрос' });
    let finishDelivery;
    state.sendResponder = (content, chatId) => chatId === -100 && content.markdown === '4'
      ? new Promise(resolve => { finishDelivery = resolve; }) : undefined;
    const lateSource = { message_id: 230, from: { id: 999 }, text: 'Сыч, новый вопрос' };
    const pending = message(lateSource);
    await new Promise(resolve => setImmediate(resolve));
    await message({ text: command });
    finishDelivery({ messageId: 231 }); await pending;
    state.sendResponder = null;
    await message({ text: 'Проверь подробнее', reply_to_message: original });
    await message({ text: 'Проверь подробнее', reply_to_message: lateSource });
    assert.equal(state.answers.length, 2, command);
  }
});

test('slash commands, owner ephemeral commands, muted messages and banned users cannot use followups', async () => {
  const { state, message } = harness();
  const original = await message({ text: 'Сыч, вопрос' });
  for (const text of ['/help', '/help@Other_bot', '/ask@Siitch_bot Сыч секрет', '/say@Siitch_bot Сыч секрет']) {
    await message({ text, reply_to_message: original });
  }
  await message({ message_id: 0, ephemeral_message_id: 'private', from: { id: 42 }, text: 'Проверь подробнее', reply_to_message: original });
  state.muted = true;
  await message({ text: 'Проверь подробнее', reply_to_message: original });
  assert.equal(state.answers.length, 1);
  const bannedCase = harness();
  const bannedSource = await bannedCase.message({ from: { id: 42 }, text: 'Сыч, вопрос' });
  bannedCase.state.banned = true;
  await bannedCase.message({ from: { id: 42 }, text: 'Проверь подробнее', reply_to_message: bannedSource });
  assert.equal(bannedCase.state.answers.length, 1);
});

test('forgetting or resetting during followup voice recognition cancels stale continuations', async () => {
  for (const command of ['Сыч, забудь меня', '/reset@Siitch_bot']) {
    const { state, message } = harness();
    const original = await message({ text: 'Сыч, как это устроено?' });
    let finishTranscription;
    state.transcriptionResponder = () => new Promise(resolve => { finishTranscription = resolve; });
    const pending = message({ voice: { file_id: 'v' }, reply_to_message: original });
    await new Promise(resolve => setImmediate(resolve));
    await message({ text: command });
    finishTranscription({ text: 'А почему?' }); await pending;
    assert.equal(state.answers.length, 1, command);
    assert.equal(state.summaries.length, 0);
  }
});

test('ordinary slash command and profile responses cannot authorize own-question followups', async () => {
  for (const text of ['/help@Siitch_bot', 'Сыч кто я?']) {
    const { state, message } = harness();
    const original = await message({ text });
    assert.equal(state.sent.length, 1);
    await message({ text: 'Проверь подробнее', reply_to_message: original });
    assert.equal(state.answers.length, 0, text);
  }
});

test('photo-post links and original request survive a different participant rechecking the public bot answer', async () => {
  const { state, message } = harness();
  const urls = ['https://github.com/example/SyntheticMemory', 'https://github.com/example/SyntheticMemory/shared-memory',
    'https://huggingface.co/example/SyntheticMemory'];
  const post = { message_id: 10, from: { id: 42 }, caption: 'SyntheticMemory: движок памяти, SharedMemory, модель.',
    photo: [{ file_id: 'post-image' }], caption_entities: urls.map(url => ({ type: 'text_link', offset: 0, length: 9, url })) };
  const original = await message({ text: 'Сыч, проверь все ссылки и запуск с OpenClaw', reply_to_message: post });
  const answer = { message_id: state.sent.at(-1).messageId, from: { id: 888, is_bot: true }, text: 'Ответ о другом продукте' };
  assert.match(state.answers[0].input.text, /OpenClaw/);
  assert.doesNotMatch(state.answers[0].input.sourceContext.text, /OpenClaw/, 'a new question is not a second copy of the post');
  assert.deepEqual(Array.from(state.answers[0].input.sourceContext.urls), urls);
  await message({ from: { id: 43 }, text: 'Перепроверь, ты уверен?', reply_to_message: answer });
  assert.equal(state.answers.length, 2);
  assert.match(state.answers[1].input.sourceContext.text, /SyntheticMemory/);
  assert.match(state.answers[1].input.sourceContext.text, /OpenClaw/);
  assert.equal(state.answers[1].input.sourceContext.text.includes(answer.text), false);
  assert.deepEqual(Array.from(state.answers[1].input.sourceContext.urls), urls);
  await message({ text: 'Проверь ещё раз', reply_to_message: original });
  assert.deepEqual(Array.from(state.answers[2].input.sourceContext.urls), urls);
  assert.match(state.answers[2].input.sourceContext.text, /SyntheticMemory/);
});

test('an unknown bot reply cannot recover another answer origin and ordinary replies to another user stay untriggered', async () => {
  const { state, message } = harness();
  const original = await message({ text: 'Сыч, проверь https://source.example/origin' });
  await message({ from: { id: 43 }, text: 'Перепроверь', reply_to_message: original });
  assert.equal(state.answers.length, 1);
  await message({ from: { id: 43 }, text: 'Перепроверь', reply_to_message: { message_id: 987,
    from: { id: 888 }, text: 'Иной ответ' } });
  assert.equal(state.answers.length, 2);
  assert.equal(JSON.stringify(state.answers[1].input.sourceContext).includes('source.example'), false);
});

test('ordinary replies to private bot messages never expose their contents or authorize public processing', async () => {
  const { state, message } = harness();
  await message({ text: 'Сыч, перепроверь', reply_to_message: { message_id: 0, ephemeral_message_id: 32,
    from: { id: 888 }, text: 'private original https://private.example/source', photo: [{ file_id: 'private-image' }] } });
  assert.equal(state.answers.length, 0);
  assert.equal(state.sent.length, 0);
});

test('standalone short criticism restores the recent public source before another participant rechecks that reply', async () => {
  const { state, message } = harness();
  const urls = ['https://github.com/example/memory', 'https://models.example/memory'];
  await message({ text: 'Сыч, проверь все ссылки и запуск с OpenClaw', reply_to_message: {
    message_id: 10, from: { id: 42 }, caption: 'SyntheticMemory и SharedMemory',
    caption_entities: urls.map(url => ({ type: 'text_link', url })) } });
  await message({ from: { id: 43 }, text: 'Чет сыч налажал' });
  assert.deepEqual(Array.from(state.answers[1].input.sourceContext.urls), urls);
  assert.match(state.answers[1].input.sourceContext.text, /OpenClaw/);
  const defensiveReply = { message_id: state.sent.at(-1).messageId, from: { id: 888 }, text: 'Ошибочная защита ответа' };
  await message({ from: { id: 44 }, text: 'Перепроверь, ты уверен?', reply_to_message: defensiveReply });
  assert.deepEqual(Array.from(state.answers[2].input.sourceContext.urls), urls);
  assert.match(state.answers[2].input.sourceContext.text, /SyntheticMemory/);
  await message({ text: 'Сыч, расскажи про погоду' });
  assert.equal(JSON.stringify(state.answers.at(-1).input.sourceContext).includes(urls[0]), false);
});

const longPost = 'В новом инструменте сохраняется исходный контекст задачи. Автор подробно описывает подключение и ограничения работы. '.repeat(12);
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('long human posts receive exactly one short TLDR reply without an explicit call or ordinary answer', async () => {
  const { state, message } = harness();
  const original = await message({ text: longPost, from: { id: 42, first_name: 'Участник' } });
  assert.equal(state.tldrSummaries.length, 1);
  assert.equal(state.tldrSummaries[0], longPost);
  assert.equal(state.answers.length, 0);
  assert.equal(state.sent.length, 1);
  assert.match(state.sent[0].content.html, /TL;DR:/);
  assert.equal(state.sent[0].opts.replyTo, original.message_id);
  assert.equal(state.sent[0].opts.threadId, 184);
  assert.equal(state.sent[0].opts.strictDelivery, true);
  await message({ text: 'Сыч, проверь источники', reply_to_message: {
    message_id: state.sent[0].messageId, from: { id: 888, is_bot: true }, text: 'TL;DR: краткий пересказ' } });
  assert.equal(state.answers.length, 1);
  assert.equal(state.answers[0].input.sourceContext.text, longPost);
});

test('forwarded photo captions qualify while short, bot, edited and directly called texts do not auto-summarize', async () => {
  const photo = harness();
  await photo.message({ caption: longPost, photo: [{ file_id: 'public-image' }], forward_origin: { type: 'channel' } });
  assert.equal(photo.state.tldrSummaries.length, 1);
  for (const overrides of [{ text: 'Короткая реплика.' }, { text: longPost, from: { id: 888, is_bot: true } },
    { text: longPost, from: { id: 43, is_bot: true } }, { text: longPost, edit_date: 100 }]) {
    const h = harness(); await h.message(overrides);
    assert.equal(h.state.tldrSummaries.length, 0);
    assert.equal(h.state.sent.length, 0);
  }
  const called = harness(); await called.message({ text: 'Сыч, объясни этот текст. ' + longPost });
  assert.equal(called.state.tldrSummaries.length, 0);
  assert.equal(called.state.answers.length, 1);
});

test('concurrent redelivery, failed generation and unconfirmed delivery do not duplicate TLDR', async () => {
  const h = harness();
  const gate = deferred(); h.state.tldrResponder = () => gate.promise;
  const input = { message_id: 600, text: longPost };
  const first = h.message(input);
  await new Promise(setImmediate);
  await h.message(input);
  assert.equal(h.state.tldrSummaries.length, 1);
  gate.resolve('Автор описывает новый инструмент. Полезно тем, кто планирует подключение.');
  await first;
  assert.equal(h.state.sent.length, 1);
  await h.message(input); assert.equal(h.state.sent.length, 1);
  for (const invalid of ['', 'x'.repeat(451)]) {
    const failed = harness(); failed.state.tldrResponder = () => invalid;
    await failed.message({ text: longPost });
    assert.equal(failed.state.sent.length, 0);
  }
  const ambiguous = harness(); ambiguous.state.sendResponder = () => { throw Error('unknown delivery'); };
  await ambiguous.message(input); await ambiguous.message(input);
  assert.equal(ambiguous.state.tldrSummaries.length, 1);
  assert.equal(ambiguous.state.legacySends, undefined);
});

test('mute, ban, forget and reset stop late automatic summaries', async () => {
  for (const change of ['mute', 'ban', 'forget', 'reset']) {
    const h = harness(); const gate = deferred(); h.state.tldrResponder = () => gate.promise;
    const work = h.message({ text: longPost, from: { id: 42, first_name: 'Участник' } });
    await new Promise(setImmediate);
    if (change === 'mute') h.state.muted = true;
    if (change === 'ban') h.state.banned = true;
    if (change === 'forget') await h.message({ text: '/forget_me@Siitch_bot', from: { id: 42 } });
    if (change === 'reset') await h.message({ text: '/reset@Siitch_bot' });
    gate.resolve('Автор описывает новый инструмент. Полезно тем, кто планирует подключение.');
    await work;
    assert.equal(h.state.sent.some(sent => sent.content.html?.includes('TL;DR:')), false, change);
  }
});

test('group requests and owner DMs select their own conversational policy flags', async () => {
  const { state, message } = harness();
  const routes = [];
  state.answerResponder = policy => { routes.push([policy.groupChat,policy.ownerChat]); return 'Ответ'; };
  await message({ text: 'Сыч, привет!' });
  await message({ text: 'Сыч, привет!', chat: { id: 999, type: 'private' } });
  assert.deepEqual(routes, [[true,false],[false,true]]);
});


function featureHarness() {
  const h = harness();
  h.state.games = [];
  h.storage.getRandomUser = () => 'Игрок';
  h.ai.generateFlavorText = async (action, result) => {
    h.state.games.push({ action, result });
    return result;
  };
  h.ai.processManualChatDescription = async topic => ({ topic });
  h.storage.setChatTopic = (chat,topic) => { h.state.topic = topic; };
  return h;
}

test('games, topic changes and dossiers require a direct intent, not a quotation or familiar substring', async () => {
  for (const text of [
    'Сыч, скинь адрес Аничкова моста', 'Сыч, прикинь стоимость двух поездок',
    'Сыч, пожалуйста, подкинь идею ужина', 'Сыч, брось это, найди другой маршрут',
    'Сыч, найди фото старинной монетки', 'Сыч, подкинь мне аргумент',
    'Сыч, кто сегодня играет в чемпионате?', 'Сыч, кто тут раньше жил из птиц?',
    'Сыч, кто из нас вчера предлагал встречу?', 'Сыч, кто из нас говорил про огород? Напомни фразу.',
    'Сыч, кто из нас живёт в Омске?', 'Сыч, кто из нас помнит тот разговор?',
    'Сыч, мы тут спорим, 15% от 800 это 120?', 'Сыч, здесь мы поставим диван, что думаешь?',
    'Сыч, этот чат про археологические раскопки?', 'Сыч, этот чат про рыбалку. Что купить?',
    'Сыч, этот чат про походы, подкинь идеи', 'Сыч, этот чат про спорт и посоветуй упражнение',
    'Сыч, переведи фразу «мы тут все свои»', 'Сыч, переведи на английский кто я?',
    'Сыч, не бросай монетку, реши по критериям', 'Сыч, что означает выражение «мой профиль»?',
    'Сыч, на какое число выпадает праздник в 2026-2027 годах?',
    'Сыч, число 15-20 это нормальный диапазон?', 'Сыч, поясни, что значит «расскажи про меня»',
    'Сыч, почему не открывается мой профиль?',
  ]) {
    const h = featureHarness();
    await h.message({text});
    assert.equal(h.state.answers[0]?.input.text, text, text);
    assert.deepEqual(h.state.games, [], text);
    assert.equal(h.state.topic, undefined, text);
    assert.equal(h.state.chatProfileWrites, undefined, text);
    assert.equal(h.state.profileDescriptions.length, 0, text);
  }
});

test('explicit short games, topic and dossier commands keep working in polite variants', async () => {
  for (const [text, pattern] of [
    ['Сыч, подбрось монетку, пожалуйста!', /подбросить/],
    ['Сыч, пожалуйста, кинь монетку', /подбросить/],
    ['Сыч, выбери число от 1 до 10', /число 1-10/],
    ['Сыч, число 5–20', /число 5-20/],
    ['Сыч, кто из нас покупает пиццу?', /случайного человека/],
    ['Сыч, кто?', /случайного человека/],
  ]) {
    const h = featureHarness();
    await h.message({text});
    assert.match(h.state.games[0]?.action || '', pattern, text);
    assert.equal(h.state.answers.length, 0, text);
  }
  const h = featureHarness();
  await h.message({ text: 'Сыч, кинь монетку два раза' });
  assert.equal(h.state.games[0].result.match(/ОРЁЛ|РЕШКА/g).length, 2);
  await h.message({ text: 'Сыч, расскажи обо мне в двух словах' });
  assert.equal(h.state.profileDescriptions.length, 1);
  await h.message({ text: 'Сыч, этот чат про морскую рыбалку' });
  assert.equal(h.state.chatProfileWrites[0][1].topic,'морскую рыбалку');
  assert.equal(h.state.answers.length, 0);
});

test('the exact Cyrillic name calls once anywhere in a sentence, regardless of case or punctuation', async () => {
  for (const text of ['сыч', 'Привет, Сыч, ты тут?', 'Слыш, сыч!', 'Здесь сЫч подскажи',
    'В саду сидел сыч на ветке.', 'Сказали «Сыч, напиши» и ушли.',
    'Слышал, что сыч охотится ночью.', 'Пора звать СЫЧ', '🍀сыч!\nсыч']) {
    const h = harness();
    await h.message({ text });
    assert.equal(h.state.answers.length, 1, text);
    assert.equal(h.state.sent.length, 1, text);
    assert.equal(h.state.answers[0].input.text, text);
  }
});

test('near spellings, longer words and names belonging to another bot do not call by name', async () => {
  for (const text of ['сычь', 'Сычинный', 'сычевальная', 'Видел сычей?', 'косыч',
    'с ы ч', 'сова', 'sych', 'SYCH', 'сыч4', '3сыч', 'сыч_тест', '_сыч', 'сыч漢', 'βсыч',
    'сыч\u0301', '@Other_bot, подскажи']) {
    const h = harness();
    await h.message({ text });
    assert.equal(h.state.answers.length, 0, text);
    assert.equal(h.state.sent.length, 0, text);
  }
});

test('a pasted request calls by name without executing the quoted reminder or forwarded stats command', async () => {
  for (const msg of [
    { text:'В инструкции есть пример «Сыч, напомни через минуту встать»' },
    { text:'Сыч стата', forward_origin:{type:'user'} },
  ]) {
    const h = harness();
    let stats = false;
    h.ai.getStatsReport = () => { stats = true; return 'report'; };
    await h.message(msg);
    assert.equal(h.state.answers.length, 1, msg.text);
    assert.deepEqual(h.state.parses, []);
    assert.equal(stats, false);
  }
});

test('the native Telegram mention and a reply to this bot still work without its Cyrillic name', async () => {
  const h = harness();
  await h.message({ text:'@SIITCH_bot, привет!', entities:[{type:'mention',offset:0,length:11}] });
  assert.equal(h.state.answers[0].input.text,'@SIITCH_bot, привет!');
  await h.message({ text:'Продолжи', reply_to_message:publicReply(h) });
  assert.equal(h.state.answers.length, 2);
});

test('the name in the middle of a photo caption or a spoken sentence calls once', async () => {
  const image = harness();
  await image.message({ caption:'На этой схеме СЫЧ найди вход', photo:[{file_id:'entrance'}] });
  assert.equal(image.state.answers.length, 1);
  assert.deepEqual(image.state.files, ['entrance']);
  const speech = harness();
  speech.state.transcript = 'Давай разберёмся вместе сыч как пройти?';
  await speech.message({ voice:{file_id:'turn'} });
  assert.equal(speech.state.answers.length, 1);
  assert.equal(speech.state.sent.length, 1);
  assert.equal(speech.state.summaries.length, 0);
});

const firstSasha = {id: 6317372, first_name:'Саша',username:'reader_one'};
const secondSasha = {id: 9221314, first_name:'Саша',username:'reader_two'};
function publicReply(h) {
  const sent = h.state.sent.at(-1);
  return {message_id:sent.messageId, from:{id:888,is_bot:true}, text:sent.content.markdown || sent.content.html};
}

test('topics and business connections have isolated histories, matching names get stable local labels', async () => {
  const h = harness();
  await h.message({from:firstSasha, text:'Первый еду в Сочи',message_thread_id:20});
  await h.message({from:firstSasha, text:'Я еду в Томск',business_connection_id:'link-B'});
  await h.message({from:firstSasha, text:'Я еду в Омск',date:1798200000});
  await h.message({from:secondSasha,text:'Я еду в Казань',date:1798200050});
  const question = 'Сыч, а куда я еду?';
  await h.message({from:secondSasha,text:question});
  const {input,history} = h.state.answers.at(-1);
  assert.deepEqual(history.map(entry=>entry.text),['Я еду в Омск','Я еду в Казань']);
  assert.ok(history[1].role.includes(input.sender));
  assert.ok(!history[0].role.includes(input.sender));
  assert.match(history[0].role,/Саша/);
  assert.match(history[0].role,/2026/);
  assert.doesNotMatch(JSON.stringify({input,history}),/6317372|9221314|reader_one|reader_two/);
  const {requestText,...visibleInput}=input;
  assert.equal(requestText,question,'routing uses only the author instruction');
  assert.equal(JSON.stringify({visibleInput,history}).split(question).length,2);
});

test('interleaved topics do not evict each other, and a short follow-up keeps a recent own anchor', async () => {
  const h = harness();
  await h.message({from:firstSasha,text:'Мне нужно два билета в Казань в субботу.'});
  for (let i=0;i<32;i++) await h.message({text:'Соседняя тема '+i,message_thread_id:5});
  for (let i=0;i<21;i++) await h.message({text:'Параллельная беседа '+i,from:secondSasha});
  await h.message({from:firstSasha,text:'Сыч, а если дешевле?'});
  const history=h.state.answers.at(-1).history;
  assert.ok(history.length<=20);
  assert.ok(history.some(m=>m.text.includes('два билета в Казань')));
  assert.ok(!history.some(m=>m.text.includes('Соседняя тема')));
});

test('an explicit reply anchors the selected text, author and time without unrelated earlier messages', async () => {
  const h = harness();
  await h.message({from:firstSasha,text:'Ранее касса в порту работала до полуночи.'});
  const post=await h.message({from:secondSasha,text:'Музей до 19, касса до 18.',date:1798200000});
  await h.message({from:firstSasha,text:'Сыч, во сколько именно?',reply_to_message:post,quote:{text:'касса до 18',position:13}});
  const {input,history} = h.state.answers.at(-1);
  assert.match(input.replyMeta,/касса до 18/);
  assert.match(input.replyMeta,/Саша/);
  assert.match(input.replyMeta,/2026/);
  assert.doesNotMatch(JSON.stringify(history),/касса|полуночи/);
  assert.equal(input.replyText,post.text);
  await h.message({from:firstSasha,text:'Сыч, снова',reply_to_message:post,quote:{text:'не из поста',position:2}});
  assert.doesNotMatch(h.state.answers.at(-1).input.replyMeta,/не из поста/);
});

test('forwarded history stays attributed to a forwarding action, never an ownership claim', async () => {
  const h=harness();
  await h.message({from:firstSasha,text:'Я родился в Уфе',forward_origin:{type:'user',sender_user:secondSasha}});
  await h.message({from:firstSasha,text:'Сыч, что я сказал?'});
  assert.match(h.state.answers[0].history[0].role,/пересл/iu);
  assert.doesNotMatch(JSON.stringify(h.state.answers[0].history),/9221314/);
});

test('recent source cannot jump past a more recent answer without links', async () => {
  const h=harness();
  await h.message({from:firstSasha,text:'Сыч, прочитай про палатки https://example.org/tent'});
  await h.message({from:secondSasha,text:'Сыч, сколько будет дважды два?'});
  await h.message({from:secondSasha,text:'Сыч, ты уверен?'});
  assert.doesNotMatch(JSON.stringify(h.state.answers.at(-1).input),/палатки|example\.org\/tent/);
});

test('inherited URLs require a comparison when the current request provides another source', async () => {
  for (const compare of [false,true]) {
    const h=harness();
    await h.message({text:'Сыч, прочитай https://example.org/old'});
    const reply = publicReply(h);
    const task = compare ? 'Сравни с прежней страницей' : 'Теперь перескажи только эту страницу';
    await h.message({text:task+' https://example.org/new',reply_to_message:reply});
    const {input} = h.state.answers.at(-1);
    const {requestedUrls} = require('../src/services/research');
    assert.deepEqual(requestedUrls(input),compare ? ['https://example.org/new','https://example.org/old'] : ['https://example.org/new']);
  }
});

test('a confirmed clarification accepts just the next short answer by this author in this topic', async () => {
  const h=harness();
  h.state.answerResponder = policy => {policy.onClarification?.('В каком городе?');return 'В каком городе?';};
  await h.message({from:firstSasha,text:'Сыч, какая погода завтра?'});
  h.state.answerResponder = null;
  await h.message({from:secondSasha,text:'Екатеринбург'});
  await h.message({from:firstSasha,text:'Москва',message_thread_id:5});
  assert.equal(h.state.answers.length,1);
  await h.message({from:firstSasha,text:'Пермь'});
  assert.equal(h.state.answers.length,2);
  const input=h.state.answers.at(-1).input;
  assert.match(input.sourceContext.text,/погода завтра/);
  assert.match(input.replyText,/каком городе/);
  assert.equal(input.text,'Пермь');
  await h.message({from:firstSasha,text:'И ещё'});
  assert.equal(h.state.answers.length,2);
});

test('owner DM can answer a clarification without a reply, ordinary chatter in groups stays quiet', async () => {
  for (const owner of [true,false]) {
    const h=harness();
    const place=owner ? {chat:{id:999,type:'private'}} : {};
    h.state.answerResponder = () => 'В каком городе?';
    await h.message({...place,text:'Сыч, какая погода?'});
    await h.message({...place,text:'Екатеринбург'});
    assert.equal(h.state.answers.length,owner ? 2 : 1);
    if(owner)assert.match(h.state.answers[1].input.sourceContext.text,/погода/);
  }
});

test('forget, reset, delivery failure, a new addressed question and replies elsewhere invalidate pending clarifications', async () => {
  for (const cancel of ['forget','reset','failed','replace','otherReply']) {
    const h=harness();
    h.state.answerResponder = policy => {policy.onClarification?.('В каком городе?');return 'В каком городе?';};
    if(cancel==='failed') h.state.sendResponder=()=>({ok:false,messageId:221});
    await h.message({text:'Сыч, какая погода?'});
    h.state.answerResponder=null;
    if(cancel==='forget')await h.message({text:'Сыч, забудь меня'});
    if(cancel==='reset')await h.message({text:'/reset@Siitch_bot'});
    if(cancel==='replace')await h.message({text:'Сыч, какая столица Франции?'});
    if(cancel==='otherReply')await h.message({text:'Пермь',reply_to_message:{message_id:50,from:firstSasha}});
    await h.message({text:'Казань'});
    assert.equal(h.state.answers.length,cancel==='replace'?2:1,cancel);
  }
});

const testDocument = {file_id:'fresh-doc',file_name:'plan.txt',mime_type:'text/plain'};
const testPhoto = [{file_id:'last-photo'}];

test('a document or video without a caption reaches the addressed turn, never a background download', async () => {
  for(const payload of [{document:testDocument},{video:{file_id:'fresh-video'}}]){
    const h=harness();
    h.state.download=Buffer.from('Синяя строка');
    await h.message(payload);
    assert.deepEqual(h.state.files||[],[]);
    assert.equal(h.state.answers.length,0);
    await h.message({...payload,reply_to_message:{message_id:4,from:{id:888},text:'Покажи содержимое'}});
    assert.equal(h.state.answers.length,1);
    const call=h.state.answers[0];
    assert.ok(call.input.text.trim());
    if(payload.document) assert.match(call.externalContext,/Синяя строка/);
    else assert.equal(call.mimeType,'video/mp4');
    assert.equal(h.state.files.length,1);
  }
});

test('a captionless file can be requested later by its own sender without downloading unrelated attachments', async ()=>{
  const h=harness();h.state.download=Buffer.from('Лёд и пламя');
  await h.message({from:firstSasha,document:testDocument});
  await h.message({from:secondSasha,document:{...testDocument,file_id:'foreign-doc'}});
  await h.message({from:firstSasha,document:{...testDocument,file_id:'other-topic'},message_thread_id:17});
  await h.message({from:firstSasha,text:'Сыч, прочитай мой файл выше'});
  assert.deepEqual(h.state.files,['fresh-doc']);
  assert.match(h.state.answers.at(-1).externalContext,/Лёд и пламя/);
});

test('unrelated requests, another author, deletion and muted topics never resurrect previous attachments',async ()=>{
  for(const kind of ['foreign','otherTopic','unrelated','forget','reset','muted','differentReply','failed']){
    const h=harness();
    if(kind==='muted')h.state.muted=true;
    if(kind==='failed') h.state.sendResponder=()=>({ok:false,messageId:221});
    await h.message({document:testDocument,...(kind==='failed'?{caption:'Сыч, разбери документ'}:{})});
    h.state.muted=false; h.state.files=[];
    if(kind==='forget')await h.message({text:'Сыч, забудь меня'});
    if(kind==='reset')await h.message({text:'/reset@Siitch_bot'});
    await h.message({text:kind==='unrelated'?'Сыч, посоветуй книгу':'Сыч, прочитай мой файл выше',
      ...(kind==='foreign'?{from:firstSasha}:{}),...(kind==='otherTopic'?{message_thread_id:42}:{}),
      ...(kind==='differentReply'?{reply_to_message:{message_id:509,from:firstSasha,text:'Другой вопрос'}}:{}),
      ...(kind==='failed'?{reply_to_message:{message_id:221,from:{id:888},text:'Старый ответ'}}:{})});
    assert.deepEqual(h.state.files,[],kind);
  }
});

test('a bot reply retains a pointer to the original document, but a new document wins',async ()=>{
  for(const next of [false,true]) {
    const h=harness();h.state.download=Buffer.from('МОРОШКА\nКЛЮКВА');
    h.state.answerResponder=()=> 'МОРОШКА';
    await h.message({caption:'Сыч, прочитай только первую строку',document:testDocument});
    const reply=publicReply(h);
    if(next)h.state.download=Buffer.from('МАЛИНА\nЧЕРНИКА');
    await h.message(next ?
      {caption:'А что во второй строке?',document:{...testDocument,file_id:'second-doc'},reply_to_message:reply}
      : {text:'А во второй?',reply_to_message:reply});
    const result=h.state.answers.at(-1);
    assert.equal(h.state.answers.length,2);
    assert.match(result.externalContext,next?/ЧЕРНИКА/:/КЛЮКВА/);
    assert.deepEqual(h.state.files,['fresh-doc',next?'second-doc':'fresh-doc']);
  }
});

test('a fresh document wins over a replied photo and a fresh photo can be compared explicitly',async ()=>{
  const oldPhoto={message_id:12,from:firstSasha,photo:[{file_id:'previous-photo'}]};
  const h=harness();h.state.download=Buffer.from('Прочитано');
  await h.message({caption:'Сыч, что написано в этом файле?',document:testDocument,reply_to_message:oldPhoto});
  assert.deepEqual(h.state.files,['fresh-doc']);
  assert.match(h.state.answers[0].externalContext,/Прочитано/);
  h.state.files=[];
  await h.message({caption:'Сыч, сравни два фото',photo:testPhoto,reply_to_message:oldPhoto});
  const media=h.state.answers[1].media;
  assert.ok(Array.isArray(media));
  assert.equal(media.length,2);
  assert.ok(media.every(item=>item.label && item.mimeType==='image/jpeg' && Buffer.isBuffer(item.buffer)));
  assert.notEqual(media[0].label,media[1].label);
  assert.deepEqual(h.state.files.sort(),['last-photo','previous-photo']);
  h.state.files=[];
  await h.message({caption:'Сыч, опиши текущее фото',photo:testPhoto,reply_to_message:oldPhoto});
  assert.deepEqual(h.state.files,['last-photo']);
});

test('a failed media read is explicit and never falls through to guesses or leaks file details',async()=>{
  for(const payload of [{photo:testPhoto},{document:testDocument},{video:{file_id:'video'}}]){
    const h=harness();
    h.bot.getFileLink=async()=>{throw Error('SYNTHETIC_MEDIA_DETAIL')};
    await h.message({...payload,caption:'Сыч, что там?'});
    assert.equal(h.state.answers.length,0);
    assert.equal(h.state.sent.length,1);
    assert.match(h.state.sent[0].content.markdown,/не (?:смог|удалось)/iu);
    assert.doesNotMatch(JSON.stringify([h.state.logs,h.state.sent]),/SYNTHETIC_MEDIA_DETAIL|plan\.txt/);
  }
});

test('addressed reply to voice uses actual transcription without a second voice card',async()=>{
  const h=harness();h.state.transcript='Завтра в поле начнётся сбор.';
  const reply={message_id:10,from:firstSasha,voice:{file_id:'previous-voice'}};
  await h.message({text:'Сыч, переведи это голосовое на английский',reply_to_message:reply});
  assert.deepEqual(h.state.files,['previous-voice']);
  assert.equal(h.state.answers.length,1);
  assert.match(h.state.answers[0].externalContext,/Завтра в поле/);
  assert.equal(h.state.summaries.length,0);
  assert.equal(h.state.sent.length,1);
});

test('disabled or failed audio transcription does not invent an answer or start a second request',async()=>{
  for(const mode of ['off','empty','throw']){
    const h=harness({config:{voiceTranscriptionProvider:mode==='off'?'off':'google'}});
    h.state.transcriptionResponder=async()=>{if(mode==='empty')return null;throw Error('SYNTHETIC_TRANSCRIPTION');};
    await h.message({text:'Сыч, что было в голосовом?',reply_to_message:{message_id:9,from:firstSasha,voice:{file_id:'voice'}}});
    assert.equal(h.state.answers.length,0);
    assert.equal(h.state.sent.length,1);
    assert.match(h.state.sent[0].content.markdown,/голосов|аудио/iu);
    assert.doesNotMatch(JSON.stringify([h.state.logs,h.state.sent]),/SYNTHETIC_TRANSCRIPTION/);
    if(mode==='off')assert.deepEqual(h.state.files||[],[]);
  }
});

test('an analysis request never opens an incidental image URL and logs omit descriptions',async()=>{
  const h=harness();
  await h.message({text:'Сыч, не открывай ссылку, переведи подпись: winter https://example.org/snow.png?size=8'});
  assert.equal(h.state.answers[0].media,null);
  h.ai.describeImage=async()=> 'SYNTHETIC_DESCRIPTION';
  await h.message({caption:'Сыч, опиши фото',photo:testPhoto});
  await new Promise(setImmediate);
  assert.doesNotMatch(JSON.stringify(h.state.logs),/SYNTHETIC_DESCRIPTION|example\.org|snow\.png/);
});

test('late media resolves silently after the sender forgets their data',async()=>{
  const h=harness(),wait=deferred();
  h.bot.getFileLink=()=>wait.promise;
  const pending=h.message({caption:'Сыч, прочитай это',document:testDocument});
  await new Promise(setImmediate);
  await h.message({text:'Сыч, забудь меня'});
  wait.resolve('mock://expired');
  await pending;
  assert.equal(h.state.sent.length,1);
  assert.match(h.state.sent[0].content.markdown,/Готово/);
  assert.equal(h.state.answers.length,0);
});

test('confirmed delivery logs only latency, bounded class and reported numerical totals', async()=>{
  const h=harness();
  h.state.answerResponder=policy=>{
    policy.onRoute?.('search');
    policy.onUsage?.({attempts:2,priced:1,cost:0.000123456,tokens:300,extra:'unrelated'});
    return 'SYNTHETIC_ANSWER';
  };
  await h.message({from:firstSasha,text:'Сыч, SYNTHETIC_QUESTION'});
  const logs=h.state.logs.flat().filter(line=>line.startsWith('[DELIVERY]'));
  assert.equal(logs.length,1);
  assert.match(logs[0],/^\[DELIVERY\] route=search durationMs=\d+ modelAttempts=2 pricedAttempts=1 reportedModelCost=0\.00012346 reportedTokens=300$/);
  h.state.sendResponder=()=>({ok:false,messageId:221});
  await h.message({from:firstSasha,text:'Сыч, ещё раз'});
  assert.equal(h.state.logs.flat().filter(line=>line.startsWith('[DELIVERY]')).length,1);
});

test('two recent photos from the sender can be compared on request without a background download',async()=>{
  const h=harness();
  await h.message({photo:[{file_id:'one'}]});
  await h.message({from:secondSasha,photo:[{file_id:'foreign'}]});
  await h.message({photo:[{file_id:'two'}]});
  assert.deepEqual(h.state.files||[],[]);
  await h.message({text:'Сыч, сравни два фото'});
  assert.deepEqual(h.state.files.sort(),['one','two']);
  assert.match(h.state.answers[0].media[0].label,/первое/iu);
  assert.match(h.state.answers[0].media[1].label,/второе/iu);
});

test('a scoped saved voice transcript is reused on a followup without new network or transcription work',async()=>{
  const h=harness();
  h.state.transcript='Слова в аудиозаписи';
  const voice=await h.message({voice:{file_id:'already-transcribed'}});
  h.state.transcriptionResponder=async()=>{throw Error('must not transcribe');};
  await h.message({text:'Сыч, переведи запись',reply_to_message:{...voice,text:undefined}});
  assert.deepEqual(h.state.files,['already-transcribed']);
  assert.equal(h.state.answers.length,1);
  assert.match(h.state.answers[0].externalContext,/Слова в аудиозаписи/);
  assert.equal(h.state.summaries.length,1);
});

test('an unrelated participant replying to the bot cannot reload the original document',async()=>{
  const h=harness();
  h.state.download=Buffer.from('Скрытая строка');
  await h.message({from:firstSasha,caption:'Сыч, прочитай первую строку',document:testDocument});
  const reply=publicReply(h);
  await h.message({from:secondSasha,text:'А во второй?',reply_to_message:reply});
  assert.deepEqual(h.state.files,['fresh-doc']);
  assert.doesNotMatch(JSON.stringify(h.state.answers.at(-1)),/Скрытая строка/);
});

test('forgetting the author cancels an active read of their replied attachment and later reuse',async()=>{
  const h=harness(),wait=deferred();
  h.bot.getFileLink=()=>wait.promise;
  const post={from:firstSasha,document:testDocument,message_id:7};
  const pending=h.message({from:secondSasha,text:'Сыч, разбери документ',reply_to_message:post});
  await new Promise(setImmediate);
  await h.message({from:firstSasha,text:'Сыч, забудь меня'});
  wait.resolve('mock://expired');
  await pending;
  assert.equal(h.state.sent.length,1);
  assert.equal(h.state.answers.length,0);
});

test('replying with an uncaptioned document preserves a confirmed request while replacing any earlier URLs',async()=>{
  const h=harness();
  h.state.answerResponder=policy=>{policy.onClarification?.('Пришли новую таблицу?'); return 'Пришли новую таблицу?'};
  await h.message({text:'Сыч, посчитай итоги из таблицы'});
  h.state.download=Buffer.from('1,2,3');
  await h.message({document:testDocument});
  const answer=h.state.answers.at(-1);
  assert.equal(h.state.answers.length,2);
  assert.match(answer.externalContext,/1,2,3/);
  assert.match(answer.input.sourceContext.text,/посчитай итоги/);
});

test('a short named clarification retains the original request, unrelated chat and unsolicited files stay quiet',async()=>{
  for (const [next,expected] of [
    [{text:'Сыч, Пермь'},true],
    [{text:'Пермь'},true],
    [{text:'Привет всем, я на месте'},false],
    [{text:'Спасибо, пока!'},false],
    [{document:testDocument},false],
  ]) {
    const h=harness();
    h.state.answerResponder=policy=>{policy.onClarification?.('В каком городе?');return 'В каком городе?';};
    await h.message({text:'Сыч, будет ли завтра дождь?'});
    h.state.answerResponder=null;
    await h.message(next);
    assert.equal(h.state.answers.length,expected?2:1,JSON.stringify(next));
    if(expected)assert.match(h.state.answers.at(-1).input.sourceContext.text,/дождь/);
    assert.deepEqual(h.state.files||[],[]);
  }
});

test('a delayed clarification cannot commandeer a different conversation started in the meantime',async()=>{
  const h=harness(),wait=deferred();
  h.state.answerResponder=policy=>{policy.onClarification?.('В каком городе?');return wait.promise;};
  const pending=h.message({text:'Сыч, будет ли завтра дождь?'});
  await new Promise(setImmediate);
  h.state.answerResponder=null;
  await h.message({text:'Сыч, кто написал Обломова?'});
  wait.resolve('В каком городе?');
  await pending;
  await h.message({text:'Пермь'});
  assert.equal(h.state.answers.length,2);
  await h.message({text:'Сыч, ты уверен?'});
  assert.match(h.state.answers.at(-1).input.sourceContext.text,/Обломова/);
});

test('a comparison with two new URLs drops an unrelated parent and earlier public URLs stay out of a focused recheck',async()=>{
  const h=harness();
  await h.message({from:secondSasha,text:'Сыч, прочитай https://example.org/third-party'});
  await h.message({from:firstSasha,text:'Сыч, прочитай https://example.org/old'});
  const reply=publicReply(h);
  await h.message({from:firstSasha,text:'Сравни эти две страницы https://example.org/new1 https://example.org/new2',reply_to_message:reply});
  const result=h.state.answers.at(-1);
  assert.doesNotMatch(JSON.stringify([result.history,result.input]),/third-party|example\.org\/old/);
  assert.deepEqual(Array.from(result.input.sourceContext.urls),['https://example.org/new1','https://example.org/new2']);
  await h.message({from:firstSasha,text:'Сыч, ты уверен?'});
  const verification=h.state.answers.at(-1);
  assert.doesNotMatch(JSON.stringify([verification.history,verification.input]),/third-party|example\.org\/old/);
});

test('a captionless attachment supplied to a visible bot prompt retains the task and strips older links',async()=>{
  const h=harness();
  h.state.download=Buffer.from('Синий');
  await h.message({document:testDocument,reply_to_message:{message_id:7,from:{id:888},text:'Пришли файл для перевода на французский. Старый https://example.org/old'}});
  const call=h.state.answers[0];
  assert.match(call.input.replyText,/французский/iu);
  assert.doesNotMatch(JSON.stringify(call.input),/example\.org/);
});

test('a request to find images does not silently reuse the most recent local file',async()=>{
  const h=harness();
  await h.message({document:testDocument});
  await h.message({text:'Сыч, посмотри фото в интернете, где находится этот замок?'});
  assert.deepEqual(h.state.files||[],[]);
});

test('a new phase of silence during a download prevents the response and later media reuse',async()=>{
  const h=harness(),wait=deferred();
  let muted=false;
  h.storage.isChatMuted=()=>muted;
  h.bot.getFileLink=()=>wait.promise;
  const pending=h.message({caption:'Сыч, прочитай это',document:testDocument});
  await new Promise(setImmediate);
  muted=true;
  wait.resolve('mock://expired');
  await pending;
  assert.equal(h.state.sent.length,0);
  assert.equal(h.state.answers.length,0);
  muted=false;
  h.bot.getFileLink=async id=>{(h.state.files||=[]).push(id);return 'mock://'+id;};
  await h.message({text:'Сыч, прочитай мой файл выше'});
  assert.deepEqual(h.state.files||[],[]);
});

test('forwarded or quoted messages cannot delete the sender profile, start a reminder, or call a game',async()=>{
  for (const shape of [
    {forward_origin:{type:'user'}},{forward_sender_name:'Получено'},
    {entities:[{type:'blockquote',offset:0,length:40}]},
    {entities:[{type:'code',offset:0,length:40}]},
  ]) {
    const h=featureHarness();
    let forgotten=false;
    h.state.forgetResponder=async()=>{forgotten=true;};
    await h.message({...shape,text:'Сыч, забудь меня'});
    await h.message({...shape,text:'/forget_me@Siitch_bot'});
    await h.message({...shape,text:'Сыч, напомни через минуту подняться'});
    await h.message({...shape,text:'Сыч, брось монетку'});
    assert.equal(forgotten,false);
    assert.deepEqual(h.state.parses,[]);
    assert.deepEqual(h.state.games,[]);
    assert.equal(h.state.answers.length,3);
    assert.equal(h.state.sent.length,3);
  }
  const h=harness();
  let forgotten=false;
  h.state.forgetResponder=async()=>{forgotten=true;};
  await h.message({text:'«Сыч, забудь меня»'});
  assert.equal(forgotten,false);
  assert.equal(h.state.answers.length,1);
});

test('a late manual group topic change is discarded if its author requests deletion',async()=>{
  const h=featureHarness(),wait=deferred();
  h.ai.processManualChatDescription=()=>wait.promise;
  const pending=h.message({text:'Сыч, этот чат про маршруты в горах'});
  await new Promise(setImmediate);
  await h.message({text:'Сыч, забудь меня'});
  wait.resolve({topic:'SYNTHETIC_OLD_TOPIC'});
  await pending;
  assert.equal(h.state.sent.length,1);
  assert.equal(h.state.chatProfileWrites,undefined);
});

test('the visible post and business messages override general chat facts while preserving style',async()=>{
  const h=harness();
  h.storage.getChatProfile=()=>({facts:'OTHER_SCOPE_FACTS',topic:'Экскурсии',style:'friendly'});
  await h.message({text:'Сыч, где музей?',reply_to_message:{message_id:7,from:firstSasha,text:'Музей на пристани'}});
  await h.message({text:'Сыч, когда паром?',business_connection_id:'business'});
  for(const {chatProfile} of h.state.answers){
    assert.equal(chatProfile.style,'friendly');
    assert.doesNotMatch(JSON.stringify(chatProfile),/OTHER_SCOPE_FACTS/);
  }
  await h.message({text:'Сыч, о чём наш чат?'});
  assert.equal(h.state.answers.at(-1).chatProfile.facts,'OTHER_SCOPE_FACTS');
});

test('a voice provider error cannot put arbitrary error codes or text into logs',async()=>{
  const h=harness();
  h.state.transcriptionResponder=async()=>{throw Object.assign(Error('PROVIDER_TEXT'),{code:'SYNTHETIC_USER_DATA'});};
  await h.message({voice:{file_id:'stale'}});
  assert.doesNotMatch(JSON.stringify([h.state.sent,h.state.logs]),/PROVIDER_TEXT|SYNTHETIC_USER_DATA/);
});

test('paid text-only mode ignores public media pointers, replied voice and image URLs and never loads a file',async()=>{
  const h=harness();
  const paid={directChat:true};
  const base={chat:{type:'private',id:firstSasha.id},from:firstSasha,is_topic_message:false,message_thread_id:undefined};
  await h.message({...base,document:testDocument},paid);
  assert.equal(h.state.answers.length,0);
  assert.equal(h.state.legacySends.length,1);
  await h.message({...base,text:'Сыч, прочитай мой файл выше'},paid);
  await h.message({...base,text:'Переведи запись',reply_to_message:{message_id:12,from:firstSasha,voice:{file_id:'voice'}}},paid);
  await h.message({...base,text:'Сыч, что на фото? https://127.0.0.1/small.png'},paid);
  assert.equal(h.state.answers.length,3);
  assert.ok(h.state.answers.every(answer=>!answer.media && !answer.externalContext));
  assert.deepEqual(h.state.files||[],[]);
  assert.deepEqual(h.state.summaries,[]);
  assert.ok(h.state.sent.every(entry=>entry.opts.strictDelivery===true));
  assert.doesNotMatch(JSON.stringify(h.state.logs||[]),/DELIVERY/);
});

test('a later verification retains the supplied clarification as well as the original request exactly once',async()=>{
  for (const explicit of [true,false]){
    const h=harness();
    h.state.answerResponder=policy=>{policy.onClarification?.('В каком городе?');return 'В каком городе?';};
    await h.message({text:'Сыч, какая погода завтра?'});
    h.state.answerResponder=()=> 'Будет пасмурно.';
    await h.message({text:'Омск',...(explicit?{reply_to_message:publicReply(h)}:{})});
    await h.message({text:'Сыч, ты уверен?'});
    const {input,history}=h.state.answers.at(-1);
    assert.match(input.sourceContext.text,/какая погода завтра/);
    assert.match(input.sourceContext.text,/Омск/);
    assert.equal(JSON.stringify({input,history}).split('какая погода завтра').length,2);
  }
});

test('when a participant forgets, a pending answer using their visible history cannot publish it',async()=>{
  const h=harness(),wait=deferred();
  await h.message({text:'Обсуждаем SYNTHETIC_ORIGIN',from:firstSasha});
  h.state.answerResponder=()=>wait.promise;
  const pending=h.message({from:secondSasha,text:'Сыч, что мы обсуждали?'});
  await new Promise(setImmediate);
  assert.match(JSON.stringify(h.state.answers.at(-1).history),/SYNTHETIC_ORIGIN/);
  await h.message({from:firstSasha,text:'Сыч, забудь меня'});
  wait.resolve('Обсуждали SYNTHETIC_ORIGIN.');
  await pending;
  assert.equal(h.state.sent.length,1);
  assert.doesNotMatch(JSON.stringify(h.state.sent),/SYNTHETIC_ORIGIN/);
});

test('forget removes delivered answers, their open clarifications and confirmed links based on visible chat',async()=>{
  for (const command of ['Сыч, забудь меня','/reset@Siitch_bot']) {
    const h=harness();
    await h.message({from:firstSasha,text:'Встреча в 15:23 на маяке.'});
    h.state.answerResponder=policy=>{policy.onClarification?.('Маяк в 15:23, верно?');return 'Маяк в 15:23, верно?';};
    const request=await h.message({from:secondSasha,text:'Сыч, во сколько встреча?'});
    assert.match(JSON.stringify(h.state.answers[0].history),/15:23/);
    h.state.answerResponder=null;
    await h.message({from:firstSasha,text:command});
    await h.message({from:secondSasha,text:'Да'});
    await h.message({from:secondSasha,text:'Уточни подробно',reply_to_message:request});
    assert.equal(h.state.answers.length,1,command);
    await h.message({from:secondSasha,text:'Сыч, ты уверен?'});
    const {input,history}=h.state.answers.at(-1);
    assert.doesNotMatch(JSON.stringify({input,history}),/15:23/);
    assert.doesNotMatch(input.sourceContext.text,/во сколько встреча/);
  }
});

test('history dependencies stop at the rolling window rather than poisoning every later turn',async()=>{
  const h=harness({config:{contextSize:3}});
  await h.message({from:firstSasha,text:'Маркер первой беседы'});
  h.state.answerResponder=()=> 'Ответ о первой беседе';
  await h.message({from:secondSasha,text:'Сыч, что обсуждалось?'});
  h.state.answerResponder=()=> 'Независимый ответ о погоде';
  const weather=await h.message({from:secondSasha,text:'Сыч, какая погода?'});
  assert.doesNotMatch(JSON.stringify(h.state.answers.at(-1).history),/Маркер первой/);
  await h.message({from:firstSasha,text:'Сыч, забудь меня'});
  await h.message({from:secondSasha,text:'Уточни',reply_to_message:weather});
  assert.equal(h.state.answers.length,3);
  assert.match(JSON.stringify(h.state.answers.at(-1).history),/Независимый ответ/);
});

function documentHarness() {
  const h=harness();
  h.bot.getFileLink=async id=>{
    (h.state.files||=[]).push(id);
    h.state.download=Buffer.from('Содержание '+id);
    return 'mock://'+id;
  };
  return h;
}

test('explicit comparisons keep both TXT contents or the text and the photo, with distinct labels',async()=>{
  for(const [a,b] of [['photo','document'],['document','photo'],['document','document']]){
    const h=documentHarness();
    const media=(kind,id)=>kind==='photo'?{photo:[{file_id:id}]}:{document:{...testDocument,file_id:id}};
    const first={...media(a,'earlier'),message_id:12,from:firstSasha};
    await h.message({caption:a===b?'Сыч, сравни два файла':'Сыч, сравни TXT с фото',
      ...media(b,'later'),reply_to_message:first});
    assert.deepEqual(h.state.files?.sort(),['earlier','later']);
    const result=h.state.answers[0];
    assert.match(result.externalContext,new RegExp('Содержание '+(a==='document'?'earlier':'later')));
    if (a===b) {
      assert.equal(result.media,null);
      assert.match(result.externalContext,/Содержание earlier.*Содержание later/s);
      assert.match(result.externalContext,/первое.*второе/isu);
    } else {
      const images=Array.isArray(result.media)?result.media:[{buffer:result.media}];
      assert.equal(images.length,1);
      assert.match(images[0].buffer.toString(),new RegExp('Содержание '+(a==='photo'?'earlier':'later')));
      assert.ok(images[0].label,'media order must remain visible alongside the text');
    }
  }
});

test('two recent TXT attachments can be compared on request, never joined to another sender or absent input',async()=>{
  for(const missing of [false,true]){
    const h=documentHarness();
    await h.message({from:missing?firstSasha:secondSasha,document:{...testDocument,file_id:'first'}});
    await h.message({from:secondSasha,document:{...testDocument,file_id:'second'}});
    await h.message({from:secondSasha,text:'Сыч, сравни два документа'});
    if (missing){
      assert.deepEqual(h.state.files||[],[]);
      assert.equal(h.state.answers.length,0);
      assert.match(h.state.sent.at(-1).content.markdown,/два|второе|второй|оба/iu);
    } else {
      assert.deepEqual(h.state.files?.sort(),['first','second']);
      assert.match(h.state.answers[0].externalContext,/Содержание first.*Содержание second/s);
    }
  }
});

test('when one member of a requested pair fails, no model receives a partial comparison',async()=>{
  const h=documentHarness();
  const get=h.bot.getFileLink;
  h.bot.getFileLink=id=>{if(id==='missing')throw Error('SYNTHETIC_FILE');return get(id);};
  await h.message({caption:'Сыч, сравни эти файлы',document:testDocument,
    reply_to_message:{message_id:23,from:firstSasha,document:{...testDocument,file_id:'missing'}}});
  assert.equal(h.state.answers.length,0);
  assert.match(h.state.sent[0].content.markdown,/не (?:смог|удалось)/iu);
  assert.doesNotMatch(JSON.stringify(h.state.sent),/SYNTHETIC_FILE/);
});

test('a short addressed line followup can reopen the same own TXT without a Telegram reply',async()=>{
  for (const mode of ['own','other','topic','newQuestion','newFile','forgot','reset','unaddressed']) {
    const h=documentHarness();
    await h.message({from:firstSasha,caption:'Сыч, прочитай первую строку',document:testDocument});
    if (mode==='newQuestion') await h.message({from:firstSasha,text:'Сыч, где лыжная трасса?'});
    if (mode==='newFile') await h.message({from:firstSasha,document:{...testDocument,file_id:'another'}});
    if (mode==='forgot') await h.message({from:firstSasha,text:'Сыч, забудь меня'});
    if (mode==='reset') await h.message({from:firstSasha,text:'/reset@Siitch_bot'});
    h.state.files=[];
    await h.message({from:mode==='other'?secondSasha:firstSasha,text:mode==='unaddressed'?'А что во второй?':'Сыч, а что во второй?',
      ...(mode==='topic'?{message_thread_id:97}:{})});
    if(mode==='own'){
      assert.deepEqual(h.state.files,['fresh-doc']);
      assert.match(h.state.answers.at(-1).externalContext,/Содержание fresh-doc/);
      assert.match(h.state.answers.at(-1).input.sourceContext.text,/первую строку/);
    } else assert.deepEqual(h.state.files,[],mode);
  }
});

test('a name inside native quotes and code calls the bot but their contents remain data',async()=>{
  for(const type of ['blockquote','expandable_blockquote','pre','code']) {
    const h=featureHarness();
    const quote=(prefix,body,suffix='')=>({text:prefix+body+suffix,entities:[{type,offset:prefix.length,length:body.length}]});
    await h.message(quote('Слова автора: ','Сыч, брось монетку'));
    assert.equal(h.state.answers.length,1);
    assert.equal(h.state.answers[0].input.requestText.trim(),'Слова автора:');
    await h.message(quote('Сыч, ','брось монетку'));
    assert.deepEqual(h.state.games,[]);
    const instruction='Сыч, объясни эту фразу';
    const body='напомни завтра о мероприятии https://example.org/quote';
    const update=quote(instruction+'\n',body);
    update.entities.push({type:'text_link',offset:instruction.length+1,length:5,url:'https://example.org/hidden'});
    await h.message(update);
    assert.deepEqual(h.state.parses,[]);
    const input=h.state.answers.at(-1).input;
    assert.equal(input.text,update.text);
    assert.equal(input.requestText.trim(),instruction);
    assert.match(input.replyMeta,/цитат|данн/iu);
    assert.deepEqual(Array.from(input.sourceContext.urls),[]);
    await h.message(quote('Сыч, что на фото? ','https://127.0.0.1/image.jpg'));
    assert.equal(h.state.answers.at(-1).input.requestText.trim(),'Сыч, что на фото?');
    await h.message(quote('','Сыч, брось монетку','\nСыч, перескажи цитату'));
    assert.equal(h.state.answers.at(-1).input.requestText.trim(),'Сыч, перескажи цитату');
    assert.deepEqual(h.state.games,[]);
  }
});

test('caption and voice requestText keep only the original instructions and actual spoken text',async()=>{
  const h=harness();
  h.state.transcript='Сыч, назови время';
  await h.message({voice:{file_id:'audio'},caption:'Пример',caption_entities:[{type:'code',offset:0,length:6}]});
  assert.equal(h.state.answers[0].input.requestText.trim(),h.state.transcript);
  await h.message({document:testDocument,reply_to_message:{message_id:3,from:{id:888},text:'Пришли документ'}});
  assert.equal(h.state.answers[1].input.requestText,h.state.answers[1].input.text);
});

test('native quotation URLs are not reused when comparing a new page with an earlier source',async()=>{
  const h=harness();
  const prefix='Сыч, прочитай https://example.org/real\n';
  const quote='https://example.org/not-a-source';
  await h.message({text:prefix+quote,entities:[{type:'blockquote',offset:prefix.length,length:quote.length}]});
  await h.message({text:'Сравни с прежней https://example.org/new',reply_to_message:publicReply(h)});
  const {input}=h.state.answers.at(-1);
  assert.deepEqual(Array.from(input.sourceContext.urls).sort(),['https://example.org/new','https://example.org/real']);
  assert.doesNotMatch(input.sourceContext.text,/not-a-source/);
});

test('pending reminder is not restored after reset, requester or announcement author deletion, or unconfirmed delivery',async()=>{
  for(const stage of ['after','during']) for(const cancel of ['reset','requester','source','failed']){
    const h=harness(),wait=deferred();
    h.state.plan={kind:'clarify',question:'Во сколько?'};
    if(stage==='during'||cancel==='failed') h.state.sendResponder=content=>{
      if(!content.markdown?.includes('Во сколько?')) return;
      return stage==='during'?wait.promise:{ok:false,messageId:332};
    };
    const pending=h.message({from:secondSasha,text:'Сыч, напомни об этом завтра',
      reply_to_message:{message_id:31,from:firstSasha,text:'Встреча с SYNTHETIC_PARTICIPANT'}});
    if(stage==='after')await pending;
    await new Promise(setImmediate);
    const id=stage==='during'||cancel==='failed'?332:h.state.sent[0].messageId;
    if(cancel!=='failed')await h.message({from:cancel==='source'?firstSasha:secondSasha,
      text:cancel==='reset'?'/reset@Siitch_bot':'Сыч, забудь меня'});
    if(stage==='during'){wait.resolve({ok:cancel!=='failed',messageId:332});await pending;}
    h.state.plan={kind:'schedule',reminderText:'Встреча',targetTime:'2030-01-01T10:00:00Z'};
    await h.message({from:secondSasha,text:'В 10',reply_to_message:{message_id:id,from:{id:888},text:'Во сколько?'}});
    assert.equal(h.state.parses.length,1,stage+' '+cancel);
    assert.deepEqual(h.state.reminders,[],stage+' '+cancel);
  }
});

test('announcement author ownership survives a reminder clarification and cancellation can interrupt parsing',async()=>{
  for(const forget of [false,true]){
    const h=harness(),wait=deferred();
    h.state.plan={kind:'clarify',question:'Когда?'};
    await h.message({from:secondSasha,text:'Сыч, напомни об этом',
      reply_to_message:{message_id:23,from:firstSasha,text:'Встреча с участником'}});
    const prompt=publicReply(h);
    assert.equal(typeof h.state.sent[0].opts.shouldSend,'function');
    h.ai.parseReminder=()=>wait.promise;
    const pending=h.message({from:secondSasha,text:'Завтра в 15',reply_to_message:prompt});
    await new Promise(setImmediate);
    if(forget)await h.message({from:firstSasha,text:'Сыч, забудь меня'});
    wait.resolve({kind:'schedule',reminderText:'Встреча с участником',targetTime:'2030-01-01T10:00:00Z'});
    await pending;
    if(forget)assert.deepEqual(h.state.reminders,[]);
    else assert.equal(h.state.reminders[0][5].sourceUserId,firstSasha.id);
  }
});

test('emergency delivery exposes a final guard to the group request after its access check',async()=>{
  const h=harness();
  h.state.sendResponder=content=>{if(content.markdown==='4')throw Error('test delivery');};
  await h.message({from:firstSasha,text:'Сыч, сколько дважды два?'});
  const guard=h.state.legacySends[0][2][Symbol.for('sych.shouldSend')];
  assert.equal(typeof guard,'function');
  assert.equal(guard(),true);
  await h.message({from:firstSasha,text:'Сыч, забудь меня'});
  assert.equal(guard(),false);
});

function syntheticSearch(overrides={}) {
  return {query:'обзоры дорожных палаток',requiredDomains:['example.org'],requiredTimeRange:'week',
    urls:['https://example.org/results'],topic:'general',goal:'options',...overrides};
}
async function searched(h,overrides={},context=syntheticSearch(),options) {
  h.state.answerResponder=policy=>{policy.onSearchContext?.(context);return 'Частичный результат.';};
  const source=await h.message({from:firstSasha,text:'Сыч, найди обзоры дорожных палаток',...overrides},options);
  h.state.answerResponder=null;
  return source;
}

test('the next addressed short turn gets a separate previous search hint, without a verb list or an implied source',async()=>{
  for (const text of ['Сыч, поищи получше','Сыч, а на Reddit?','@Siitch_bot, по другим странам?',
    'Сыч, поближе к Волге','Сыч, этой весной?','Сыч, и ещё варианты','Сыч, а чем дышат рыбы?']){
    const h=harness();
    const previous=await searched(h,{},syntheticSearch({urls:[]}));
    await h.message({from:firstSasha,text});
    const {input}=h.state.answers.at(-1);
    assert.deepEqual(input.priorSearch,{...syntheticSearch({urls:[]}),question:previous.text},text);
    assert.equal(input.text,text);
    assert.doesNotMatch(JSON.stringify(input.sourceContext),/палаток|example\.org/);
    assert.equal(input.replyText,'');
    await h.message({from:firstSasha,text:'Сыч, ещё?'});
    assert.equal(h.state.answers.at(-1).input.priorSearch,undefined,'never skip a newer ordinary answer');
  }
});

test('a search hint never activates unaddressed group chatter or migrates between participants, replies and rooms',async()=>{
  for (const kind of ['silent','differentUser','differentChat','differentTopic','business','foreignReply','notConfirmed',
    'replyByOther','newUrl','hiddenUrl','document','quote','forwarded','long','otherBot','ownerDM','paid']){
    const h=harness();
    await searched(h);
    const reply=publicReply(h);
    const update={from:firstSasha,text:'Сыч, а подешевле?'};
    if(kind==='silent')update.text='Поищи получше';
    if(kind==='differentUser'||kind==='replyByOther')update.from=secondSasha;
    if(kind==='differentChat')update.chat={id:-800,type:'supergroup'};
    if(kind==='differentTopic')update.message_thread_id=30;
    if(kind==='business')update.business_connection_id='other';
    if(kind==='foreignReply')update.reply_to_message={message_id:4,from:secondSasha,text:'Поговорим о другом'};
    if(kind==='notConfirmed')update.reply_to_message={...reply,message_id:923};
    if(kind==='replyByOther')update.reply_to_message=reply;
    if(kind==='newUrl')update.text+=' https://example.org/new';
    if(kind==='hiddenUrl')update.entities=[{type:'text_link',offset:5,length:5,url:'https://example.org/new'}];
    if(kind==='document')update.document=testDocument;
    if(kind==='quote')update.entities=[{type:'blockquote',offset:5,length:5}];
    if(kind==='forwarded')update.forward_origin={type:'user'};
    if(kind==='long')update.text+='длинный текст '.repeat(24);
    if(kind==='otherBot')update.text='@Other_bot, подробнее';
    if(kind==='ownerDM')Object.assign(update,{from:{id:999},chat:{id:999,type:'private'}});
    if(kind==='paid')update.chat={id:firstSasha.id,type:'private'};
    await h.message(update,kind==='paid'?{directChat:true}:undefined);
    assert.equal(h.state.answers.length,['silent','otherBot'].includes(kind)?1:2,kind);
    assert.equal(h.state.answers.at(-1).input.priorSearch,undefined,kind);
  }
});

test('explicit replies can reuse the same author search, not the quoted post, answer or hidden metadata',async()=>{
  for(const own of [true,false]){
    const h=harness();
    const text='Сыч, проверь кому подходит эта палатка';
    const original=await searched(h,{text,reply_to_message:{message_id:5,from:secondSasha,text:'ЧУЖАЯ_ЦИТАТА'}} ,
      syntheticSearch({answer:'HIDDEN_ANSWER',snippets:['SENSITIVE_MATERIAL'],other:'UNRELATED_DATA'}));
    await h.message({from:firstSasha,text:'А полегче?',reply_to_message:own?original:publicReply(h)});
    const {input}=h.state.answers.at(-1);
    assert.deepEqual(input.priorSearch,{...syntheticSearch(),question:text});
    assert.doesNotMatch(JSON.stringify(input.priorSearch),/ЧУЖАЯ_ЦИТАТА|HIDDEN_ANSWER|SENSITIVE_MATERIAL|UNRELATED_DATA|Частичный результат/);
    assert.match(input.sourceContext.text,/палатка/);
    assert.doesNotMatch(JSON.stringify(h.state.logs),/палаток|example\.org|SENSITIVE_MATERIAL/);
  }
});

test('owner DM can follow up on a search without a mention, business and paid messages have no such memory',async()=>{
  const owner={chat:{id:999,type:'private'},from:{id:999,first_name:'Собеседник'},message_thread_id:undefined,is_topic_message:false};
  for (const mode of ['owner','paid','business']) {
    const h=harness();
    const chat=mode==='business'?{...owner,business_connection_id:'link'}:owner;
    const options=mode==='paid'?{directChat:true}:undefined;
    await searched(h,chat,syntheticSearch(),options);
    await h.message({...chat,text:'А ещё легче?'},options);
    if(mode==='owner'){
      assert.equal(h.state.answers.length,2);
      assert.equal(h.state.answers[1].input.priorSearch.query,syntheticSearch().query);
    } else assert.equal(h.state.answers.at(-1).input.priorSearch,undefined);
  }
});

test('search context requires successful delivery and is invalidated by deletion, reset, a ban or intervening material',async()=>{
  for (const step of ['failed','forgot','sourceForgot','reset','ban','newFile','newUrl','otherTopic']){
    const h=harness();
    if(step==='failed') h.state.sendResponder=()=>({ok:false,messageId:221});
    await searched(h,{reply_to_message:{message_id:34,from:secondSasha,text:'Мой отзыв'}});
    h.state.sendResponder=null;
    if(step==='forgot'||step==='sourceForgot')await h.message({from:step==='forgot'?firstSasha:secondSasha,text:'Сыч, забудь меня'});
    if(step==='reset')await h.message({text:'/reset@Siitch_bot'});
    if(step==='ban'){
      h.state.banned=true;await h.message({from:firstSasha,text:'Сыч, подскажи'});h.state.banned=false;
    }
    if(step==='newFile')await h.message({from:firstSasha,document:testDocument});
    if(step==='newUrl')await h.message({from:firstSasha,text:'https://example.org/new-material'});
    if(step==='otherTopic')await h.message({from:firstSasha,text:'Сыч, что на ужин?'});
    await h.message({from:firstSasha,text:'Сыч, а ещё?'});
    assert.equal(h.state.answers.at(-1).input.priorSearch,undefined,step);
  }
});

test('search context is bounded, detached from provider objects and excludes Telegram quote text',async()=>{
  const h=harness();
  const context=syntheticSearch({requiredDomains:Array.from({length:42},(_,i)=>'d'+i+'.example.org'),
    urls:['https://user:pass@example.org/file','file:///c:/private',...Array.from({length:33},(_,i)=>'https://example.org/'+i)]});
  const base='Сыч, найди '+('палатки '.repeat(120));
  await searched(h,{text:base+'SENSITIVE_QUOTE',entities:[{type:'blockquote',offset:base.length,length:15}]},context);
  context.requiredDomains[0]='injected.example.org';
  context.urls.push('SYNTHETIC_LATE_MESSAGE');
  await h.message({from:firstSasha,text:'Сыч, и севернее?'});
  const hint=h.state.answers.at(-1).input.priorSearch;
  assert.ok(hint);
  assert.ok(hint.question.length<=800);
  assert.ok(hint.requiredDomains.length>0&&hint.requiredDomains.length<=10);
  assert.ok(hint.urls.length>0&&hint.urls.length<=10);
  assert.doesNotMatch(JSON.stringify(hint),/user:pass|private|SENSITIVE_QUOTE|injected|SYNTHETIC_LATE_MESSAGE/);
});

test('a forwarded audio caption is not a source even if the spoken words call the bot later', async () => {
  const h = harness();
  h.state.transcript = 'Ну что сыч посмотри на это';
  await h.message({voice:{file_id:'speech'},forward_origin:{type:'user'},caption:'Проверь https://example.org/shared'});
  assert.equal(h.state.answers[0].input.quotedCall,true);
  assert.equal(h.state.answers[0].input.sourceContext.urls.length,0);
  await h.message({text:'А дальше?',reply_to_message:publicReply(h)});
  assert.equal(h.state.answers[1].input.sourceContext.urls.length,0);
});

test('a real call after a quoted title can use the web or an explicit local photo', async () => {
  for (const title of ['«Север»','„Север“','“Север”','"Север"']) {
    const h = harness();
    await h.message({text:title+' тут сыч поищи на Reddit отзывы о фильме'});
    assert.equal(h.state.answers.length,1);
    const input = h.state.answers[0].input;
    assert.notEqual(input.quotedCall,true,title);
    assert.ok(input.text.includes('Север'));
    assert.equal(require('../src/utils/content-policy').webDirective(input.requestText),'requested');
  }
  const h = harness();
  await h.message({photo:[{file_id:'museum'}]});
  await h.message({text:'«Палаты» сыч, посмотри на скрин выше'});
  assert.deepEqual(h.state.files,['museum']);
});

test('manual quotations and forwards can call but cannot reopen a file, bind a link or schedule a reminder', async () => {
  for (const msg of [
    {text:'Записано «Сыч, посмотри на моё фото выше»'},
    {text:'Сыч, вот пример «Сыч, посмотри на мой скрин выше»'},
    {text:'Сыч, объясни фразу «напомни завтра обо всём»'},
    {text:'Сыч, открой https://example.org/forwarded',forward_origin:{type:'user'}},
    {text:'Пример «Сыч, открой https://example.org/example »'},
    {text:'Сыч, переведи «Открой https://example.org/sample »'},
  ]) {
    const h = harness();
    await h.message({photo:[{file_id:'before-quote'}]});
    await h.message(msg);
    assert.equal(h.state.answers.length,1,msg.text);
    assert.equal(h.state.answers[0].input.text,msg.text);
    assert.deepEqual(h.state.files || [],[],msg.text);
    assert.equal(h.state.parses.length,0,msg.text);
    assert.equal(h.state.answers[0].input.sourceContext?.urls?.length || 0,0,msg.text);
  }
});

test('the sender can still set a reminder whose actual subject is in quotes', async () => {
  const h = harness();
  await h.message({text:'Сыч, напомни завтра почитать «Войну и мир»'});
  assert.equal(h.state.parses.length,1);
  assert.match(JSON.stringify(h.state.parses),/Войну и мир/);
});

test('a direct request for a previously offered picture opens it immediately even in a reply to the bot', async () => {
  const h = harness();
  await h.message({from:firstSasha,photo:[{file_id:'available'}]});
  await h.message({from:firstSasha,text:'Сыч, а почему такое число?'});
  await h.message({from:firstSasha,text:'Посмотри мой скрин выше',reply_to_message:publicReply(h)});
  assert.equal(h.state.answers.length,2);
  assert.ok(h.state.answers[1].media);
  assert.deepEqual(h.state.files,['available']);
});

test('an explicit reply retains a confirmed question about the photo from a third member, unless they forget', async () => {
  for (const forget of [false,true]) {
    const h=harness();
    const photo=await h.message({from:firstSasha,photo:[{file_id:'map'}]});
    const q=await h.message({from:secondSasha,text:'Сыч, как попасть в зал?',reply_to_message:photo});
    if (forget) await h.message({from:secondSasha,text:'Сыч, забудь меня'});
    await h.message({text:'А тут сыч глянь',reply_to_message:photo});
    assert.equal(h.state.answers.at(-1).history.some(m=>m.text===q.text),!forget);
  }
});

test('an unrelated reply or courtesy exchange does not open a picture or create a photo discussion', async () => {
  for (const seen of [false,true]) {
    const h = harness();
    const photo=await h.message({from:firstSasha,photo:[{file_id:'dormant'}]});
    await h.message({from:firstSasha,text:seen?'Сыч, что на фото?':'Сыч, предложи кличку для кота'});
    const response=publicReply(h);
    h.state.files=[];
    await h.message({from:firstSasha,text:seen?'Сменим тему, предложи кличку для кота':'Спасибо за кличку',reply_to_message:response});
    assert.deepEqual(h.state.files,[]);
    await h.message({from:secondSasha,text:'Вот здесь сыч посмотри',reply_to_message:photo});
    assert.doesNotMatch(JSON.stringify(h.state.answers.at(-1).history),/кличку/);
  }
});

test('a late photo read that the model never used cannot become a confirmed photo question', async () => {
  const h = harness();
  const photo = await h.message({from:firstSasha, photo:[{file_id:'too-late'}]});
  const ready = deferred(),release = deferred();
  let download;
  h.bot.getFileLink = async () => { await release.promise; return 'mock://late'; };
  h.state.answerResponder = policy => {
    download = policy.loadRecentPhoto();
    return 'Не успел посмотреть фото';
  };
  h.state.sendResponder = async () => {
    ready.resolve();
    await download;
  };
  const inflight=h.message({from:firstSasha,text:'Сыч, о чём говорит индикатор?'});
  await ready.promise;
  release.resolve();
  await inflight;
  h.state.answerResponder = h.state.sendResponder = null;
  await h.message({from:secondSasha,text:'Тут сыч глянь',reply_to_message:photo});
  assert.doesNotMatch(JSON.stringify(h.state.answers.at(-1).history),/индикатор/);
});

test('an image that failed to load is not bound to the delivered answer', async () => {
  const h = harness();
  h.state.download=Buffer.alloc(0);
  await h.message({from:firstSasha,photo:[{file_id:'missing-pixels'}]});
  h.state.answerResponder = async policy => {
    const opened=await policy.loadRecentPhoto();
    assert.ok(opened?.error);
    return 'Не загрузилось';
  };
  await h.message({from:firstSasha,text:'Что значит значок сыч?'});
  const reply=publicReply(h);
  h.state.answerResponder=()=> 'Что уточнить?';
  await h.message({from:firstSasha,text:'Продолжим про другое',reply_to_message:reply});
  assert.deepEqual(h.state.files,['missing-pixels']);
  await h.message({from:secondSasha,text:'Сыч, а тут?',reply_to_message:{message_id:101,from:firstSasha,photo:[{file_id:'missing-pixels'}]}});
  assert.doesNotMatch(JSON.stringify(h.state.answers.at(-1).history),/значит значок/);
});

test('a repeated public question directly after a photo survives two missed chances to inspect', async () => {
  const h = harness();
  const photo=await h.message({from:firstSasha,photo:[{file_id:'readout'}]});
  const first=await h.message({from:firstSasha,text:'Что значит VREF?'});
  const direct=await h.message({from:firstSasha,text:'Сыч, '+first.text});
  await h.message({from:firstSasha,text:'Нет, мимо',reply_to_message:publicReply(h)});
  await h.message({from:secondSasha,text:'Глянь сыч сюда',reply_to_message:photo});
  assert.ok(h.state.answers.at(-1).history.some(m=>m.text===direct.text));
  assert.deepEqual(h.state.files,['readout']);
});

test('a late optional photo request cannot read a different upload or continue after cancellation', async () => {
  for (const kind of ['replaced','reset','deleted','muted']) {
    const h = harness();
    const started = deferred(), release = deferred();
    await h.message({from:firstSasha,photo:[{file_id:'still'}]});
    let obtained;
    h.state.answerResponder = async policy => {
      started.resolve();
      await release.promise;
      obtained = await policy.loadRecentPhoto();
      return 'Ответ по старому снимку';
    };
    const pending = h.message({from:firstSasha,text:'Сыч, а где метка?'});
    await started.promise;
    if (kind === 'replaced') await h.message({from:firstSasha,photo:[{file_id:'new'}]});
    if (kind === 'reset') await h.message({text:'/reset@Siitch_bot'});
    if (kind === 'deleted') await h.message({from:firstSasha,text:'Сыч, забудь меня'});
    if (kind === 'muted') h.state.muted = true;
    release.resolve();
    await pending;
    assert.equal(obtained,null,kind);
    assert.deepEqual(h.state.files || [],[],kind);
    if (kind !== 'replaced') assert.doesNotMatch(JSON.stringify(h.state.sent),/старому снимку/);
  }
});

test('a copied call cannot bind the URL for the next turn, while a separately provided link remains usable', async () => {
  for (const forwarded of [true,false]) {
    const h = harness();
    const text = 'Сыч, открой https://example.org/copy';
    await h.message(forwarded ? { text, forward_origin:{type:'user'} } : { text:'В письме «'+text+'»' });
    assert.equal(h.state.answers[0].input.quotedCall,true);
    await h.message({text:'А дальше?',reply_to_message:publicReply(h)});
    const source = h.state.answers[1].input.sourceContext;
    assert.equal(source?.urls?.length||0,0);
    assert.doesNotMatch(source?.text||'',/example\.org/);
  }
  const h = harness();
  const part = 'Сыч, объясни «значение». Вот отдельный материал';
  await h.message({text:part,entities:[{type:'text_link',offset:part.indexOf('материал'),length:8,url:'https://example.org/actual'}]});
  assert.equal(h.state.answers[0].input.sourceContext.urls[0],'https://example.org/actual');
});

test('a same-topic question can open the sole recent own photo, then continue and recover the question from a reply to the picture', async () => {
  const h = harness();
  h.state.download = Buffer.from('instrument');
  const picture = await h.message({ from:firstSasha, caption:'Неожиданная настройка', photo:[{file_id:'dial'}] });
  await h.message({ from:firstSasha, text:'Что значит K4?' });
  const unrelated = 'Параллельное обсуждение аренды';
  await h.message({ from:secondSasha, text:unrelated });
  let opened;
  h.state.answerResponder = async policy => {
    opened = await policy.loadRecentPhoto?.();
    opened?.confirm();
    return 'Может быть, режим экономии';
  };
  const question = await h.message({ from:firstSasha, text:'Помоги сыч разобраться с K4?' });
  assert.equal(opened?.buffer?.toString(), 'instrument');
  assert.equal(opened.mimeType, 'image/jpeg');
  assert.deepEqual(h.state.files, ['dial']);
  let corrected;
  h.state.answerResponder = async policy => {
    corrected = await policy.loadRecentPhoto?.();
    corrected?.confirm();
    return 'Подпись относится к датчику';
  };
  await h.message({ from:firstSasha, text:'Не об этом речь', reply_to_message:publicReply(h) });
  const correction = h.state.answers[1];
  assert.match(correction.input.sourceContext.text, /разобраться с K4/);
  assert.match(correction.input.replyText, /режим экономии/);
  assert.equal(corrected?.buffer?.toString(), 'instrument');
  await h.message({ from:secondSasha, text:'Здесь сыч глянь', reply_to_message:picture });
  const last = h.state.answers[2];
  assert.equal(last.media?.toString(), 'instrument');
  assert.equal(last.history.filter(row => row.text === question.text).length, 1);
  assert.doesNotMatch(JSON.stringify(last.history), /обсуждение аренды/);
  assert.equal(h.state.sent.length, 3);
});

test('if the first turn missed a photo, a correction can still inspect that photo, never a later upload', async () => {
  for (const replace of [false, true]) {
    const h = harness();
    await h.message({ from:firstSasha, photo:[{file_id:'blinking'}] });
    await h.message({ from:firstSasha, text:'Сыч, почему индикатор мигает?' });
    const answer = publicReply(h);
    if (replace) await h.message({ from:firstSasha, photo:[{file_id:'a-different-subject'}] });
    h.state.answerResponder = async policy => { (await policy.loadRecentPhoto?.())?.confirm(); return 'Уточню'; };
    await h.message({ from:firstSasha, text:'Мимо', reply_to_message:answer });
    assert.deepEqual(h.state.files || [], replace ? [] : ['blinking']);
  }
});

test('a later pointer to the actual picture can recover a missed question through its correction', async () => {
  for (const inspectOnCorrection of [false,true]) {
    const h = harness();
    const photo = await h.message({from:firstSasha, photo:[{file_id:'dashboard'}]});
    const question = await h.message({from:firstSasha, text:'Что там за DELTA, сыч?'});
    const reply = publicReply(h);
    h.state.answerResponder = async policy => {
      if (inspectOnCorrection) (await policy.loadRecentPhoto?.())?.confirm();
      else policy.onClarification('О какой метке речь?');
      return 'Уточню';
    };
    await h.message({from:firstSasha,text:'Совсем о другом',reply_to_message:reply});
    await h.message({from:secondSasha,text:'Вон там сыч глянь',reply_to_message:photo});
    assert.ok(h.state.answers.at(-1).history.some(m => m.text === question.text));
    assert.deepEqual(h.state.files,inspectOnCorrection ? ['dashboard','dashboard'] : ['dashboard']);
  }
});

test('one unrelated request after an unused photo is not a confirmed discussion of that photo', async () => {
  const h = harness();
  const photo = await h.message({from:firstSasha,photo:[{file_id:'gauge'}]});
  await h.message({from:firstSasha,text:'Сыч, придумай кличку для кота'});
  await h.message({from:secondSasha,text:'Здесь сыч посмотри',reply_to_message:photo});
  assert.doesNotMatch(JSON.stringify(h.state.answers.at(-1).history),/кличку/);
});

test('an optional photo is not downloaded implicitly and the model never gets a Telegram file handle', async () => {
  const h = harness();
  const id = 'private-telegram-file-handle';
  await h.message({ photo:[{file_id:id}] });
  let option;
  h.state.answerResponder = policy => { option = policy.loadRecentPhoto; return 'Двенадцать'; };
  await h.message({ text:'Сыч, сколько будет шесть на два?' });
  assert.equal(typeof option, 'function');
  assert.deepEqual(h.state.files || [], []);
  assert.ok(!JSON.stringify(h.state.answers[0]).includes(id));
  await option();
  assert.deepEqual(h.state.files || [], [], 'a completed request cannot reopen the attachment');
});

test('optional visual context excludes other authors, topics, other replies, new sources, ambiguous uploads and opt-outs', async () => {
  for (const kind of ['stranger','topic','room','otherReply','business','forward','url','anotherPhoto','off','forget','reset','document','paid','muted']) {
    const h = harness();
    const from = firstSasha;
    if (kind === 'muted') h.state.muted = true;
    const base = kind === 'business' ? {business_connection_id:'bridge'} : {};
    await h.message({ ...base, from, ...(kind === 'document' ? {document:testDocument} : {photo:[{file_id:'one'}]}) });
    h.state.muted = false;
    if (kind === 'anotherPhoto') await h.message({ from, photo:[{file_id:'two'}] });
    if (kind === 'forget') await h.message({ from, text:'Сыч, забудь меня' });
    if (kind === 'reset') await h.message({ text:'/reset@Siitch_bot' });
    let offered = false;
    h.state.answerResponder = policy => { offered = !!policy.loadRecentPhoto; return 'Ок'; };
    await h.message({ ...base, from, text:'Сыч, что означает метка J6?',
      ...(kind === 'stranger' ? {from:secondSasha} : {}),
      ...(kind === 'topic' ? {message_thread_id:2} : {}),
      ...(kind === 'room' ? {chat:{id:-222,type:'supergroup'}} : {}),
      ...(kind === 'otherReply' ? {reply_to_message:{message_id:7, from:secondSasha, text:'Новое задание'}} : {}),
      ...(kind === 'forward' ? {forward_origin:{type:'user'}} : {}),
      ...(kind === 'url' ? {text:'Сыч, прочитай https://example.org/doc'} : {}),
      ...(kind === 'off' ? {text:'Сыч, не открывай фото, что означает метка J6?'} : {}),
      ...(kind === 'paid' ? {chat:{id:from.id,type:'private'}} : {}),
    },kind === 'paid' ? {directChat:true} : undefined);
    assert.equal(offered,false,kind);
    assert.deepEqual(h.state.files || [],[],kind);
  }
});

test('photo discussion only follows the selected photo and confirmed questions in the same topic', async () => {
  for (const kind of ['linked','otherPic','otherTopic','unconfirmed','newSource','reset','forget','otherPerson']) {
    const h = harness();
    const item = await h.message({ from:firstSasha, photo:[{file_id:'x'}] });
    if (kind === 'unconfirmed') h.state.sendResponder = () => ({ok:false,messageId:0});
    await h.message({ from:firstSasha, text:'Сыч, что на фото за птица?', reply_to_message:item });
    h.state.sendResponder = null;
    const botReply = publicReply(h);
    if (kind === 'otherPerson') {
      await h.message({from:secondSasha, text:'Попробуй ещё',reply_to_message:botReply});
      assert.equal(h.state.answers.at(-1).media,null);
      continue;
    }
    if (kind === 'reset') await h.message({text:'/reset@Siitch_bot'});
    if (kind === 'forget') await h.message({from:firstSasha, text:'Сыч, забудь меня'});
    const target = kind === 'otherPic' ? {...item,message_id:7} : item;
    await h.message({ from:secondSasha, text:kind === 'newSource' ? 'Сыч, прочитай https://example.org/now' : 'Там сыч разберись', reply_to_message:target,
      ...(kind === 'otherTopic' ? {message_thread_id:2} : {}) });
    const context = JSON.stringify(h.state.answers.at(-1).history);
    assert.equal(context.includes('за птица'),kind === 'linked',kind);
  }
});
