const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseReminderTime, resolveReminderDecision, reminderConfirmation, PendingReminders, isRecallQuestion } = require('../src/utils/reminders');
const now = Date.parse('2026-09-25T05:00:00Z'); // Friday, 10:00 Yekaterinburg.

test('times are computed from the source, including spoken numbers and zones', () => {
  for (const [expression, expected] of [
    ['завтра в 12', '2026-09-26T07:00:00.000Z'],
    ['завтра в двенадцать', '2026-09-26T07:00:00.000Z'],
    ['через час', '2026-09-25T06:00:00.000Z'],
    ['через две минуты', '2026-09-25T05:02:00.000Z'],
    ['через полчаса', '2026-09-25T05:30:00.000Z'],
    ['через час и 30 минут', '2026-09-25T06:30:00.000Z'],
    ['послезавтра в 19:30 МСК', '2026-09-27T16:30:00.000Z'],
    ['26 сентября в 20:00 МСК', '2026-09-26T17:00:00.000Z'],
    ['26.09.2026 в 12:00', '2026-09-26T07:00:00.000Z'],
    ['2026-09-26 в 12:00 UTC+3', '2026-09-26T09:00:00.000Z'],
    ['в понедельник в 14:00', '2026-09-28T09:00:00.000Z'],
    ['завтра в семь вечера', '2026-09-26T14:00:00.000Z'],
  ]) {
    const result = parseReminderTime(expression, { now });
    assert.equal(new Date(result.timestamp).toISOString(), expected, expression);
  }
});

test('missing, invalid and past times are not silently defaulted or rolled forward', () => {
  for (const expression of ['завтра', 'вечером', '31.02.2027 в 12', 'сегодня в 9', 'завтра в 25:00', 'завтра в 12:90', 'каждый день в 12', 'в следующем месяце в 12']) {
    assert.ok(parseReminderTime(expression, { now }).issue, expression);
  }
  for (const expression of ['через -1 час', 'через 1.5 часа', 'через несколько минут', 'через час или два', 'через 0 минут']) {
    assert.ok(parseReminderTime(expression, { now }).issue, expression);
  }
});

const plan = { intent: 'schedule', reminderText: 'Купить молоко', timeSource: 'request', timeQuotes: ['завтра в 12'] };
test('a time before the reminder verb applies to the notification, not to an immediate recall', () => {
  for (const [when, targetTime] of [
    ['завтра в 09:00', '2026-09-26T04:00:00.000Z'],
    ['через полчаса', '2026-09-25T05:30:00.000Z'],
    ['в понедельник в 17:00', '2026-09-28T12:00:00.000Z'],
  ]) {
    const userText = 'Сыч, ' + when + ' напомни, что надо купить хлеб';
    assert.equal(isRecallQuestion(userText), false, userText);
    const d = resolveReminderDecision({ ...plan, timeQuotes: [when], reminderText: 'надо купить хлеб' }, { userText, now });
    assert.equal(d.targetTime, targetTime);
    assert.match(d.reminderText, /надо купить хлеб/);
  }
  assert.equal(isRecallQuestion('Сыч, а завтра? Напомни, что мы решили.'), true);
});

test('the reminder subject comes from the request even if the draft omitted a negation', () => {
  const d = resolveReminderDecision(plan, { userText: 'Сыч, напомни завтра в 12 не покупать молоко и взять хлеб', now });
  assert.equal(d.kind, 'schedule');
  assert.equal(d.reminderText, 'не покупать молоко и взять хлеб');
  const noSubject = resolveReminderDecision(plan, { userText: 'Сыч, напомни мне завтра в 12, пожалуйста', now });
  assert.equal(noSubject.kind, 'clarify');
  assert.equal(resolveReminderDecision(plan, { userText: 'Сыч, напомни, пожалуйста, мне завтра в 12', now }).kind, 'clarify');
});

test('named local zones use the requested day and show the clock where the user asked', () => {
  const schedule = (time, reference = now) => resolveReminderDecision({ ...plan, timeQuotes: [time] },
    { userText: 'Сыч, напомни ' + time + ' купить молоко', now: reference });
  const novosibirsk = schedule('завтра в 10:00 по Новосибирску');
  assert.equal(novosibirsk.targetTime, '2026-09-26T03:00:00.000Z');
  assert.match(reminderConfirmation(novosibirsk), /26\.09\.2026.*10:00.*Новосибирск.*UTC\+7/);
  assert.equal(schedule('завтра в 10:00 по новосибирскому времени').targetTime, novosibirsk.targetTime);
  const offset = schedule('завтра в 10:00 UTC+05:30');
  assert.equal(offset.targetTime, '2026-09-26T04:30:00.000Z');
  assert.match(reminderConfirmation(offset), /26\.09\.2026.*10:00.*UTC\+5:30/);
  assert.equal(schedule('завтра в 10:00 по Новосибирску', Date.parse('2026-09-25T18:00:00Z')).targetTime,
    '2026-09-27T03:00:00.000Z');
  assert.match(reminderConfirmation(schedule('завтра в 10:00 МСК')), /26\.09\.2026.*10:00.*Москва.*UTC\+3/);
  assert.equal(schedule('завтра в 10:00 по Неведомску').kind, 'clarify');
  assert.equal(schedule('завтра в 10:00 по местному времени').kind, 'clarify');
  for (const expr of ['завтра в 10:00 UTC+05:90', 'завтра в 10:00 GMT+14:30', 'завтра в 10:00 UTC+2 МСК']) {
    assert.equal(schedule(expr).kind, 'clarify', expr);
  }
});

test('partial clock and calendar quotes cannot silently move an alarm', () => {
  for (const [original, quoted] of [
    ['послезавтра в 12', 'завтра в 12'],
    ['в понедельник в 17:00', 'в 17:00'],
    ['в 17:00 по Новосибирску', 'в 17:00'],
    ['завтра в 21:00', 'завтра в 21'],
    ['завтра в 12:45', 'завтра в 12'],
    ['завтра в 7 вечера', 'завтра в 7'],
    ['26 сентября в 18:00', 'в 18:00'],
    ['после 17:00', '17:00'],
    ['после 17:00', 'после 17:00'],
    ['в 17:00 или 18:00', 'в 17:00 или 18:00'],
    ['в 17 или 18', 'в 17 или 18'],
    ['завтра в 19:00 по тбилиси', 'завтра в 19:00'],
    ['завтра в 7 не', 'завтра в 7 не'],
    ['завтра в 19', 'завтра в 1'],
    ['через 1 час 30 минут', 'через 1 час'],
    ['через час и пять минут', 'через час'],
  ]) {
    const d = resolveReminderDecision({ ...plan, timeQuotes: [quoted] }, {
      userText: 'Сыч напомни ' + original + ' купить молоко', now,
    });
    assert.equal(d.kind, 'clarify', original);
  }
});

const reviewNow = Date.parse('2026-12-26T14:00:00Z');
const decideAtReview = (userText, ...timeQuotes) => resolveReminderDecision(
  { intent: 'schedule', timeSource: 'request', timeQuotes }, { userText, now: reviewNow });

test('omitted unsupported lower-case zones after a time of day need a numeric clarification', () => {
  for (const quote of ['завтра в 10 утра', 'завтра в десять утра', 'завтра в 7 вечера', 'завтра в 10:00 утра']) {
    const request = 'напомни ' + quote + ' по чите купить хлеб';
    const decision = decideAtReview(request, quote);
    assert.equal(decision.kind, 'clarify', request);
    assert.match(decision.question, /часовой пояс/);
  }
  const resolved = decideAtReview('напомни завтра в 10 утра по чите купить хлеб\nУточнение пользователя: UTC+9',
    'завтра в 10 утра', 'UTC+9');
  assert.equal(resolved.targetTime, '2026-12-27T01:00:00.000Z');
  assert.equal(resolved.reminderText, 'купить хлеб');
});

test('a time choice cannot be hidden by quoting one hour or by dropping the connector', () => {
  for (const [when, ...quotes] of [
    ['завтра в 10 или в 11', 'завтра в 10'],
    ['завтра в 10 либо в 11', 'завтра', 'в 11'],
    ['завтра в десять или одиннадцать', 'завтра в десять'],
    ['завтра в 10 утра или в 11 утра', 'завтра в 10 утра'],
    ['завтра в 10 или в 11', 'завтра в 10', 'в 11'],
    ['завтра в 10 и в 11', 'завтра в 10 и в 11'],
  ]) {
    assert.equal(decideAtReview('напомни ' + when + ' купить хлеб', ...quotes).kind, 'clarify', when);
  }
  const event = resolveReminderDecision({ ...plan, timeSource: 'context', timeQuotes: ['завтра в 10'] }, {
    userText: 'напомни об этом', contextText: 'Сбор завтра в 10 или в 11', now: reviewNow,
  });
  assert.equal(event.kind, 'clarify');
});

test('a direct clarification selects one of two offered clocks without keeping the rejected time in the task', () => {
  for (const [options, selected, targetTime] of [
    ['в 10 или в 11', 'в 11', '2026-12-27T06:00:00.000Z'],
    ['в 10 либо в 11', 'в 10', '2026-12-27T05:00:00.000Z'],
    ['в 10:30 или в 11:15', 'в 11:15', '2026-12-27T06:15:00.000Z'],
  ]) {
    const text = 'напомни завтра ' + options + ' не забыть хлеб\nУточнение пользователя: ' + selected;
    const result = decideAtReview(text, 'завтра', selected);
    assert.equal(result.targetTime, targetTime, text);
    assert.equal(result.reminderText, 'не забыть хлеб');
  }
  const stale = 'напомни завтра в 10 или в 11 купить хлеб\nУточнение пользователя: в 11';
  assert.equal(decideAtReview(stale, 'завтра', 'в 10').kind, 'clarify');
});

test('one quote cannot hide a correction or a separate event with its own clock', () => {
  for (const [source, ...quotes] of [
    ['напомни завтра в 10 не надо, лучше в 11 купить хлеб', 'завтра в 10'],
    ['напомни завтра в 10 позвонить, а в 11 зайти в магазин', 'завтра в 10'],
    ['напомни завтра в десять позвонить и к 11 приехать в офис', 'завтра в десять'],
    ['напомни завтра в десять, хотя нет, в одиннадцать купить хлеб', 'завтра в десять'],
    ['напомни завтра в 10 позвонить. В 11 сходить в магазин', 'завтра', 'В 11'],
    ['напомни завтра в 10:30 позвонить, в 11 купить хлеб', 'завтра в 10:30'],
    ['напомни через 5 минут позвонить, а в 11 купить хлеб', 'через 5 минут'],
    ['напомни завтра в 10 купить хлеб, потом в 11 позвонить', 'завтра в 10'],
    ['напомни завтра в 10, хотя нет, через 30 минут купить хлеб', 'через 30 минут'],
  ]) {
    assert.equal(decideAtReview(source, ...quotes).kind, 'clarify', source);
  }
});

test('a clock in the requested subject is preserved without taking over the notification time', () => {
  for (const [source, subject] of [
    ['напомни завтра в 10 купить билеты на 13:00', 'купить билеты на 13:00'],
    ['напомни завтра в 10 про встречу в 11:30', 'про встречу в 11:30'],
    ['завтра в 10 напомни, что в 11 встреча', 'в 11 встреча'],
    ['напомни завтра в 10 купить билет на 11 ряд', 'купить билет на 11 ряд'],
  ]) {
    const result = decideAtReview(source, 'завтра в 10');
    assert.equal(result.targetTime, '2026-12-27T05:00:00.000Z', source);
    assert.equal(result.reminderText, subject);
  }
  const wrong = decideAtReview('напомни завтра в 10 про встречу в 11:30', 'завтра', 'в 11:30');
  assert.equal(wrong.kind, 'clarify');
});

test('a weekday and an explicit or relative calendar date must agree in the requested zone', () => {
  for (const quote of ['в пятницу 27 декабря в 10', 'в пятницу 27.12.2026 в 10', 'в пятницу 2026-12-27 в 10',
    'завтра в понедельник в 10', 'завтра 28 декабря в 10', 'в воскресенье и в понедельник в 10']) {
    assert.equal(decideAtReview('напомни ' + quote + ' купить хлеб', quote).kind, 'clarify', quote);
  }
  for (const quote of ['в воскресенье 27 декабря в 10', 'завтра в воскресенье в 10', 'завтра 27 декабря в 10']) {
    assert.equal(decideAtReview('напомни ' + quote + ' купить хлеб', quote).targetTime,
      '2026-12-27T05:00:00.000Z', quote);
  }
  const quote = 'в понедельник 28 декабря в 01:00 по Владивостоку';
  const result = decideAtReview('напомни ' + quote + ' купить хлеб', quote);
  assert.equal(result.targetTime, '2026-12-27T15:00:00.000Z');
});

test('choices and prepositions in the task are not times or time zones', () => {
  for (const subject of ['отправить письмо по почте', 'купить 2 или 3 груши', 'купить хлеб или сыр',
    'взять билеты на 11 ряд', 'позвонить по работе']) {
    const result = decideAtReview('напомни завтра в 10 утра ' + subject, 'завтра в 10 утра');
    assert.equal(result.targetTime, '2026-12-27T05:00:00.000Z', subject);
    assert.equal(result.reminderText, subject);
  }
});

test('a follow-up can resolve an unknown city and fixed offsets in posts are not extra events', () => {
  const d = resolveReminderDecision({ ...plan, timeQuotes: ['завтра в 14:30', 'UTC+7'] }, {
    userText: 'Сыч, напомни завтра в 14:30 по Неведомску купить хлеб\nУточнение пользователя: UTC+7', now,
  });
  assert.equal(d.targetTime, '2026-09-26T07:30:00.000Z');
  assert.equal(d.reminderText, 'купить хлеб');
  const keptCity = resolveReminderDecision({ ...plan, timeQuotes: ['завтра в 14:30 по Неведомску', 'UTC+7'] }, {
    userText: 'Сыч, напомни завтра в 14:30 по Неведомску купить хлеб\nУточнение пользователя: UTC+7', now,
  });
  assert.equal(keptCity.targetTime, d.targetTime);
  assert.equal(keptCity.reminderText, d.reminderText);
  const event = resolveReminderDecision({ ...plan, timeSource: 'context', timeQuotes: ['завтра в 14:30 UTC+05:30'] }, {
    userText: 'Сыч, напомни об этом', contextText: 'Встреча завтра в 14:30 UTC+05:30', contextDate: now, now,
  });
  assert.equal(event.targetTime, '2026-09-26T09:00:00.000Z');
});

test('an interval before a task stays distinct from the train departure in its subject', () => {
  const d = resolveReminderDecision({ ...plan, timeQuotes: ['через 10 минут'] },
    { userText: 'Сыч, напомни через 10 минут купить билеты на 13:00', now });
  assert.equal(d.targetTime, '2026-09-25T05:10:00.000Z');
  assert.equal(d.reminderText, 'купить билеты на 13:00');
});

test('a seasonal zone is computed on the event day and a repeated hour is ambiguous', () => {
  const winter = parseReminderTime('5 декабря 2026 в 10:00 по Берлину', { now });
  assert.equal(new Date(winter.timestamp).toISOString(), '2026-12-05T09:00:00.000Z');
  assert.equal(parseReminderTime('25 октября 2026 в 02:30 по Берлину', { now }).issue, 'zone');
  assert.equal(parseReminderTime('28 марта 2027 в 02:30 по Берлину', { now }).issue, 'zone');
});

test('direct recall questions cannot become timers even if the model guesses schedule', () => {
  for (const userText of ['Сыч, а напомни, сколько раз Путин участвовал в дебатах?', 'Сыч напомни, во сколько завтра стрим?', 'Напомни мне, пожалуйста, что мы решили?']) {
    assert.ok(isRecallQuestion(userText));
    assert.equal(resolveReminderDecision(plan, { userText, now }).kind, 'answer');
  }
  assert.equal(isRecallQuestion('Сыч напомни через час спросить, сколько стоит ремонт'), false);
});
test('schedule decisions require literal time evidence and ignore invented ISO/confirmation fields', () => {
  const valid = resolveReminderDecision({ ...plan, targetTime: '2099-01-01', confirmation: 'Завтра в 3' }, { userText: 'Сыч напомни завтра в 12 купить молоко', now });
  assert.equal(valid.kind, 'schedule');
  assert.equal(valid.targetTime, '2026-09-26T07:00:00.000Z');
  assert.match(reminderConfirmation(valid), /26\.09\.2026.*12:00/);
  assert.equal(resolveReminderDecision(plan, { userText: 'Сыч напомни купить молоко', now }).kind, 'clarify');
  assert.equal(resolveReminderDecision({ ...plan, reminderText: 'Сыч' }, { userText: 'Сыч напомни завтра в 12', now }).kind, 'clarify');
  assert.equal(resolveReminderDecision({ intent: 'answer_now' }, { userText: 'Сыч напомни, когда у нас завтра созвон', contextText: 'Завтра в 12:00', now }).kind, 'answer');
});

test('reply events use the announcement date and support offsets without inventing a new date', () => {
  const event = { ...plan, timeSource: 'context', timeQuotes: ['завтра в 20:00 МСК'], offsetQuote: 'за час до начала' };
  const input = { userText: 'Сыч напомни за час до начала', contextText: 'Стрим завтра в 20:00 МСК', contextDate: now, now };
  assert.equal(resolveReminderDecision(event, input).targetTime, '2026-09-26T16:00:00.000Z');
  assert.equal(resolveReminderDecision(event, { ...input, contextDate: now - 7 * 86400000 }).kind, 'clarify');
  assert.equal(resolveReminderDecision(event, { ...input, contextText: 'Стрим завтра в 20:00 МСК, созвон в 21:00' }).kind, 'clarify');
  assert.equal(resolveReminderDecision({ ...event, offsetQuote: 'за два часа до начала' }, input).kind, 'clarify');
  assert.equal(parseReminderTime('через час', { now, referenceDate: now - 2 * 3600000 }).issue, 'past');
  assert.equal(resolveReminderDecision({ ...event, timeQuotes: ['20:00 МСК'] }, input).kind, 'clarify');
  assert.equal(resolveReminderDecision({ ...event, timeQuotes: ['завтра в 20:00'] }, input).kind, 'clarify');
});

test('a bare reply keeps the actual announcement even if the model puts the bot name in the subject', () => {
  const contextText = 'В субботу состоится стрим про игры. Начало в 20:00 МСК.';
  for (const reminderText of ['Сыч', 'Стрим', '']) {
    const result = resolveReminderDecision({ ...plan, reminderText }, { userText: 'Сыч напомни завтра в 12', contextText, now });
    assert.equal(result.kind, 'schedule');
    assert.equal(result.reminderText, contextText);
  }
});

test('follow-up can supply only the missing clock while retaining the original date', () => {
  const decision = resolveReminderDecision({ ...plan, timeQuotes: ['завтра', 'в 12'] }, {
    userText: 'Сыч напомни завтра про молоко\nУточнение пользователя: в 12', now,
  });
  assert.equal(decision.targetTime, '2026-09-26T07:00:00.000Z');
});

test('pending clarification is scoped to sender, chat, topic, business connection and exact reply', () => {
  let clock = now;
  const pending = new PendingReminders({ now: () => clock, ttlMs: 1000 });
  const msg = { chat: { id: -100 }, from: { id: 42 }, reply_to_message: { message_id: 88 } };
  pending.set(msg, 184, 88, { userText: 'напомни завтра', contextText: 'Анонс' });
  assert.equal(pending.get(msg, 184).contextText, 'Анонс');
  for (const other of [{ ...msg, from: { id: 43 } }, { ...msg, chat: { id: -101 } }, { ...msg, business_connection_id: 'other' }, { ...msg, reply_to_message: { message_id: 89 } }]) {
    assert.equal(pending.get(other, 184), null);
  }
  assert.equal(pending.get(msg, 185), null);
  clock += 1001;
  assert.equal(pending.get(msg, 184), null);
  pending.set(msg, 184, 88, { userText: 'напомни' });
  pending.forgetUser(42);
  assert.equal(pending.get(msg, 184), null);
});

test('forget removes pending reminders by requester, author of the quoted message or chat', () => {
  const pending = new PendingReminders();
  const msg = { chat: { id: -100 }, from: { id: 42 }, reply_to_message: { message_id: 88 } };
  const anotherChat = { ...msg, chat: { id: -200 } };
  const other = { ...msg, from: { id: 43 } };
  for (const m of [msg, anotherChat, other]) {
    pending.set(m, 184, 88, { userText: 'напомни завтра', contextText: 'Анонс', sourceUserId: 77 });
    pending.set(m, 185, 88, { userText: 'напомни завтра', contextText: 'Анонс' });
  }
  assert.equal(pending.get(msg, 184).sourceUserId, 77);
  pending.forgetUser('77');
  for (const m of [msg, anotherChat, other]) {
    assert.equal(pending.get(m, 184), null);
    assert.ok(pending.get(m, 185), 'unattributed context cannot be matched by identical text');
  }
  pending.forgetChat('-100');
  assert.equal(pending.get(msg, 185), null);
  assert.equal(pending.get(other, 185), null);
  assert.ok(pending.get(anotherChat, 185));
  pending.forgetUser(42);
  assert.equal(pending.get(anotherChat, 185), null);
});

function reminderDeliveryFixture() {
  const box = { exports: {} };
  const logs = [];
  const log = (...args) => logs.push(args.join(' '));
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/services/reminder-delivery.js'), 'utf8'), {
    module: box, require: () => ({ escapeHtml: s => s }), console: { log, error: log },
  });
  const tasks = [{ id: 98765, chatId: -97654, threadId: 22222, userId: 42, sourceUserId: 77, text: 'private-test' }];
  const storage = {
    getPendingReminders: () => tasks.slice(),
    removeReminders: ids => { if (tasks.length && ids.includes(tasks[0].id)) tasks.shift(); },
    forceSave() {},
  };
  return { create: box.exports.createReminderDelivery, tasks, storage, logs };
}

test('late cancellation, mute or ban during group authorization prevents reminder delivery', async () => {
  for (const reason of ['forget', 'mute', 'topic', 'ban']) {
    const { create, tasks, storage } = reminderDeliveryFixture();
    let release, sends = 0;
    const bot = { requireGroupAccess: () => new Promise(resolve => { release = resolve; }) };
    const deliver = create(bot, storage, async () => { sends++; });
    const tick = deliver();
    if (reason === 'forget') tasks.length = 0;
    if (reason === 'mute') storage.isChatMuted = () => true;
    if (reason === 'topic') storage.isTopicMuted = (chat, thread) => chat === -97654 && thread === 22222;
    if (reason === 'ban') storage.isBanned = () => true;
    release();
    await tick;
    assert.equal(sends, 0, reason);
    assert.equal(tasks.length, reason === 'forget' ? 0 : 1, reason);
  }
});

test('muting a single topic suppresses its reminder before access and at every transport attempt', async () => {
  const { create, tasks, storage } = reminderDeliveryFixture();
  let muted = true, checks = 0;
  const guards = [];
  storage.isTopicMuted = (chatId, threadId) => muted && chatId === -97654 && threadId === 22222;
  const deliver = create({ async requireGroupAccess() { checks++; } }, storage, async (_bot, _chatId, _body, opts) => {
    guards.push(opts.shouldSend());
    if (guards.length === 1) {
      muted = true;
      guards.push(opts.shouldSend());
      return { ok: false, cancelled: true };
    }
    return { ok: true, messageId: 99 };
  });
  await deliver();
  assert.equal(checks, 0);
  assert.equal(tasks.length, 1);
  muted = false;
  await deliver();
  assert.deepEqual(guards, [true, false]);
  assert.equal(tasks.length, 1);
  muted = false;
  await deliver();
  assert.deepEqual(guards, [true, false, true]);
  assert.equal(tasks.length, 0);
});

test('an unconfirmed result never deletes the reminder, claims success or sends on the next tick', async () => {
  for (const outcome of [null, undefined, {}, { messageId: 16 }, { ok: 1, messageId: 16 }, { ok: false, messageId: 16 },
    ...[undefined, null, 0, -1, 0.1, '12', Number.MAX_SAFE_INTEGER + 1].map(messageId => ({ ok: true, messageId })),
    Object.assign(new Error('private-test'), { code: 'RICH_DELIVERY_UNCONFIRMED' }),
    Object.assign(new Error('private-test'), { code: 'STRICT_DELIVERY_UNCONFIRMED' })]) {
    const { create, tasks, storage, logs } = reminderDeliveryFixture();
    let attempts = 0;
    const deliver = create({}, storage, async () => {
      attempts++;
      if (outcome instanceof Error) throw outcome;
      return outcome;
    });
    await deliver();
    await deliver();
    assert.equal(attempts, 1);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].deliveryUnconfirmed, true);
    assert.deepEqual(logs, ['[REMINDER] DELIVERY_UNCONFIRMED']);
  }
});

test('a failed hold write keeps the in-memory guard and does not interrupt the next reminder', async () => {
  const { create, storage, tasks, logs } = reminderDeliveryFixture();
  tasks.push({ ...tasks[0], id: 2, chatId: -200 });
  let writes = 0;
  storage.forceSave = () => { if (!writes++) throw new Error('test-private'); };
  storage.removeReminders = ids => { tasks.splice(tasks.findIndex(task => ids.includes(task.id)), 1); };
  const chats = [];
  const deliver = create({}, storage, async (_bot, chatId) => {
    chats.push(chatId);
    if (chatId === -97654) throw Object.assign(new Error('test-private'), { code: 'RICH_DELIVERY_UNCONFIRMED' });
    return { ok: true, messageId: 1 };
  });
  await deliver();
  await deliver();
  assert.deepEqual(chats, [-97654, -200]);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].deliveryUnconfirmed, true);
  assert.match(logs.join('\n'), /HOLD_SAVE_FAILED/);
  assert.doesNotMatch(logs.join('\n'), /test-private/);
});

test('an explicit Telegram rejection remains retryable until a positive message id arrives', async () => {
  const { create, tasks, storage, logs } = reminderDeliveryFixture();
  let attempts = 0;
  const deliver = create({}, storage, async () => ++attempts === 1
    ? { ok: false, rejected: true } : { ok: true, messageId: 123 });
  await deliver();
  assert.equal(tasks.length, 1);
  assert.doesNotMatch(logs.join('\n'), /DELIVERED/);
  await deliver();
  assert.equal(tasks.length, 0);
  assert.equal(logs.at(-1), '[REMINDER] DELIVERED');
});

test('an unconfirmed reminder survives a restart, allows new reminders and remains erasable', async t => {
  const os = require('node:os');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sych-reminder-result-'));
  const previous = process.env.SYCH_DATA_DIR;
  process.env.SYCH_DATA_DIR = dataDir;
  t.after(() => {
    if (previous == null) delete process.env.SYCH_DATA_DIR;
    else process.env.SYCH_DATA_DIR = previous;
    if (path.resolve(dataDir).startsWith(path.resolve(os.tmpdir()) + path.sep)) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
  const { StorageService } = require('../src/services/storage');
  const { create } = reminderDeliveryFixture();
  for (const erase of [42, 77]) {
    const original = new StorageService({ dataDir });
    const past = new Date(Date.now() - 60000).toISOString();
    original.data.reminders.push({ id: 1, chatId: -100, userId: 42, sourceUserId: 77, time: past, text: 'synthetic' });
    original.save();
    original.forceSave();
    await create({}, original, async () => ({ ok: true }))();
    const storage = new StorageService({ dataDir });
    assert.equal(storage.data.reminders[0]?.deliveryUnconfirmed, true);
    storage.addReminder(-100, 42, 'test', new Date(Date.now() + 60000).toISOString(), 'another');
    storage.data.reminders[1].time = past;
    const sent = [];
    await create({}, storage, async (_bot, _chat, { html }) => {
      sent.push(html);
      return { ok: true, messageId: 1 };
    })();
    assert.equal(sent.length, 1);
    assert.match(sent[0], /another/);
    assert.equal((await storage.forgetUser(erase)).remindersRemoved, 1);
    assert.deepEqual(new StorageService({ dataDir }).data.reminders, []);
  }
});

test('delivery passes a live guard through to each transport attempt and respects cancellation', async () => {
  const { create, tasks, storage } = reminderDeliveryFixture();
  const decisions = [];
  const deliver = create({}, storage, async (_bot, _chatId, _body, { shouldSend }) => {
    decisions.push(shouldSend());
    storage.isChatMuted = () => true;
    decisions.push(shouldSend());
    return { ok: false, cancelled: true };
  });
  await deliver();
  assert.deepEqual(decisions, [true, false]);
  assert.equal(tasks.length, 1, 'a paused send is not a successful delivery');
});

test('reminder diagnostics report only the outcome without user data or provider error text', async () => {
  const { create, tasks, storage, logs } = reminderDeliveryFixture();
  await create({}, storage, async () => { throw new Error('private-test'); })();
  assert.equal(tasks.length, 1);
  await create({}, storage, async () => ({ ok: true, messageId: 21 }))();
  assert.equal(tasks.length, 0);
  assert.equal(logs.length, 2);
  assert.doesNotMatch(logs.join('\n'), /98765|97654|22222|private-test/);
});

test('reminder delivery preserves topic and reply and retries failed sends without losing data', async () => {
  const box = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/services/reminder-delivery.js'), 'utf8'), {
    module: box, require: () => ({ escapeHtml: s => s }), console: { log() {}, error() {} },
  });
  let tasks = [{ id: 1, chatId: -100, threadId: 184, businessId: 'b', sourceMessageId: 12, text: 'Анонс' }];
  const sent = [];
  let fail = true, release;
  const gate = new Promise(resolve => { release = resolve; });
  const deliver = box.exports.createReminderDelivery({}, {
    getPendingReminders: () => tasks,
    removeReminders: ids => { tasks = tasks.filter(t => !ids.includes(t.id)); }, forceSave() {},
  }, async (...args) => {
    sent.push(args);
    if (fail) throw new Error('timeout');
    await gate;
    return { ok: true, messageId: 22 };
  });
  await deliver();
  assert.equal(tasks.length, 1);
  fail = false;
  const active = deliver();
  await deliver();
  release();
  await active;
  assert.equal(sent.length, 2, 'no concurrent duplicate');
  assert.equal(sent[1][3].threadId, 184);
  assert.equal(sent[1][3].businessId, 'b');
  assert.equal(sent[1][3].replyTo, 12);
  assert.equal(tasks.length, 0);
});

test('muting a chat holds its reminders until the chat is unmuted', async () => {
  const box = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/services/reminder-delivery.js'), 'utf8'), {
    module: box, require: () => ({ escapeHtml: s => s }), console: { log() {}, error() {} },
  });
  let muted = true;
  let tasks = [{ id: 1, chatId: -100, threadId: 184, text: 'Reminder' }];
  const sent = [];
  const deliver = box.exports.createReminderDelivery({}, {
    getPendingReminders: () => tasks,
    isChatMuted: chatId => muted && chatId === -100,
    removeReminders: ids => { tasks = tasks.filter(t => !ids.includes(t.id)); }, forceSave() {},
  }, async (...args) => { sent.push(args); return { ok: true, messageId: 23 }; });
  await deliver();
  assert.equal(sent.length, 0);
  assert.equal(tasks.length, 1);
  muted = false;
  await deliver();
  assert.equal(sent.length, 1);
  assert.equal(sent[0][3].threadId, 184);
  assert.equal(tasks.length, 0);
});

test('a chat-local ban holds only that users reminder in that chat', async () => {
  const box = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/services/reminder-delivery.js'), 'utf8'), {
    module: box, require: () => ({ escapeHtml: s => s }), console: { log() {}, error() {} },
  });
  let banned = true;
  let tasks = [{ id: 1, chatId: -100, userId: 42 }, { id: 2, chatId: -200, userId: 42 }];
  const sent = [];
  const deliver = box.exports.createReminderDelivery({}, {
    getPendingReminders: () => tasks,
    isBanned: (user, chat) => banned && user === 42 && chat === -100,
    removeReminders: ids => { tasks = tasks.filter(t => !ids.includes(t.id)); }, forceSave() {},
  }, async (bot, chat) => { sent.push(chat); return { ok: true, messageId: sent.length }; });
  await deliver();
  assert.deepEqual(sent, [-200]);
  assert.equal(tasks.length, 1);
  banned = false;
  await deliver();
  assert.deepEqual(sent, [-200, -100]);
  assert.equal(tasks.length, 0);
});
