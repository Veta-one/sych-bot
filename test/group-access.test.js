const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
process.env.TELEGRAM_BOT_TOKEN = '99:synthetic';

function loadIndex({ member = { status: 'member' }, error, requestError, knownChats = {}, storageOverride } = {}) {
  const calls = { processed: [], left: [], requests: [], notices: [], timers: [], logs: [] };
  const log = (...args) => calls.logs.push(args.join(' '));
  const handlers = {};
  let options;
  const bot = {
    on(name, handler) { handlers[name] = handler; },
    async sendMessage(chatId, text) { calls.notices.push({ chatId, text }); return { message_id: 1 }; },
    async getMe() { return { id: 99, username: 'Sych_Test_Bot' }; },
    async getChatMember() { if (error) throw error; return member; },
    async leaveChat(chatId) { calls.left.push(chatId); return true; },
    async _request(method, args) {
      calls.requests.push({ method, args });
      if (requestError) throw requestError;
      return true;
    },
  };
  const storage = storageOverride || {
    paths: {}, data: { chats: knownChats }, startAutomaticBackups() {},
    stopAutomaticBackups() {}, save() {}, forceSave() {}, getPendingReminders() { return []; },
  };
  const dependencies = {
    'node-telegram-bot-api': { TelegramBot: function (token, settings) { options = settings; return bot; } },
    './config': { telegramToken: '99:synthetic', botId: 99, adminId: 1, triggerRegex: /сыч/i },
    './core/logic': { async processMessage(...args) { calls.processed.push(args); } },
    './services/storage': storage,
    './services/ai': { setBot() {} },
    './services/private-billing': { createPrivateBilling: () => ({}) },
    './services/ephemeral-commands': { async ensureOwnerEphemeralCommands() {} },
    './utils/rich': { sendRich: async () => {}, escapeHtml: String },
    axios: {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf8'), {
    require(name) {
      if (Object.hasOwn(dependencies, name)) return dependencies[name];
      assert.ok(name.startsWith('./'), name);
      return require(path.join(__dirname, '../src', name));
    },
    console: { log, error: log, warn: log },
    process: { env: {}, on() {}, exit() {} },
    setInterval(fn) { calls.timers.push(fn); return { unref() {} }; },
    setTimeout, clearTimeout, Date,
  });
  const message = extra => ({ chat: { id: -123, type: 'supergroup' }, from: { id: 2 },
    date: Math.floor(Date.now() / 1000), text: 'Сыч, привет', ...extra });
  return { bot, handlers, calls, message, options, storage };
}

test('SDK fallback drops an obsolete reply when access is resolved and never serializes the guard', async () => {
  const f = loadIndex();
  const { TelegramBot } = require('node-telegram-bot-api');
  const bot = new TelegramBot('99:synthetic', { polling: false });
  bot._request = f.bot._request;
  const guard = Symbol.for('sych.shouldSend');
  let current = true;
  const pending = bot.sendMessage(-123, 'устарело', { [guard]: () => current });
  current = false;
  await assert.rejects(pending, { code: 'STRICT_DELIVERY_CANCELLED' });
  assert.equal(f.calls.requests.length, 0);
  await bot.sendMessage(-123, 'актуально', { [guard]: () => true });
  assert.equal(f.calls.requests.length, 1);
  assert.equal(f.calls.requests[0].args.form[guard], undefined);
});

test('CHAT_ADMIN_REQUIRED suspends group work without leaving', async () => {
  const f = loadIndex({ error: new Error('ETELEGRAM: 400 Bad Request: CHAT_ADMIN_REQUIRED') });
  await f.handlers.message(f.message());
  assert.equal(f.calls.processed.length, 0);
  assert.deepEqual(f.calls.left, []);
});

test('all failed owner checks block ordinary and hidden group inputs', async () => {
  for (const text of ['ETIMEDOUT', '502 Bad Gateway', 'Forbidden']) {
    for (const extra of [{}, { ephemeral_message_id: 7 }]) {
      const f = loadIndex({ error: new Error(text) });
      await f.handlers.message(f.message(extra));
      assert.equal(f.calls.processed.length, 0, text);
      assert.deepEqual(f.calls.left, []);
    }
  }
});

test('owner membership allows messages, absence exits, including restricted membership', async () => {
  for (const member of [{ status: 'creator' }, { status: 'administrator' }, { status: 'member' },
    { status: 'restricted', is_member: true }]) {
    const f = loadIndex({ member });
    await f.handlers.message(f.message());
    assert.equal(f.calls.processed.length, 1);
    assert.equal(f.calls.left.length, 0);
  }
  for (const member of [{ status: 'left' }, { status: 'kicked' }, { status: 'restricted', is_member: false }]) {
    const f = loadIndex({ member });
    await f.handlers.message(f.message());
    assert.equal(f.calls.processed.length, 0);
    assert.deepEqual(f.calls.left, [-123]);
  }
});

test('addition event checks the group even when there have been no messages', async () => {
  const f = loadIndex({ member: { status: 'left' } });
  assert.ok(f.options.polling.params.allowed_updates.includes('my_chat_member'));
  await f.handlers.my_chat_member({ chat: { id: -123 },
    old_chat_member: { status: 'left' }, new_chat_member: { status: 'member' } });
  assert.deepEqual(f.calls.left, [-123]);
  assert.equal(f.calls.processed.length, 0);
});

test('owner departure blocks without relying on another successful Telegram lookup', async () => {
  const f = loadIndex();
  await f.handlers.message(f.message({ left_chat_member: { id: 1 } }));
  assert.equal(f.calls.processed.length, 0);
  assert.deepEqual(f.calls.left, [-123]);
  await assert.rejects(f.bot._request('sendMessage', { form: { chat_id: -123, text: 'late answer' } }),
    { code: 'GROUP_ACCESS_DENIED' });
  assert.equal(f.calls.requests.length, 0);
});

test('outgoing messages and reactions recheck access while private destinations remain usable', async () => {
  const f = loadIndex({ error: new Error('CHAT_ADMIN_REQUIRED') });
  for (const method of ['sendMessage', 'sendPhoto', 'sendChatAction', 'setMessageReaction', 'editMessageText']) {
    await assert.rejects(f.bot._request(method, { form: { chat_id: -123 } }), { code: 'GROUP_ACCESS_DENIED' });
  }
  await f.bot._request('sendMessage', { form: { chat_id: 1 } });
  assert.equal(f.calls.requests.length, 1);
  assert.deepEqual(f.calls.left, []);
});

test('known groups are checked at startup', async () => {
  const f = loadIndex({ member: { status: 'left' }, knownChats: { '-123': { chatName: 'Test group' } } });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(f.calls.left, [-123]);
  assert.equal(f.calls.notices.length, 1);
  assert.equal(f.calls.notices[0].chatId, 1);
  assert.match(f.calls.notices[0].text, /Вышел из группы\nTest group\nID -123/);
  assert.deepEqual(Object.keys(f.storage.data.groupDeparted), ['-123']);
});

const { createGroupAccess } = require('../src/services/group-access');
const quiet = { log() {}, error() {} };
const flush = () => new Promise(resolve => setImmediate(resolve));
const transient = () => Object.assign(new Error('synthetic disconnect'), { code: 'ECONNRESET' });

test('one shared retry recovers an SDK transport failure without replaying group work', async () => {
  const { TelegramBot } = require('node-telegram-bot-api');
  const calls = [];
  const bot = new TelegramBot('99:synthetic', { polling: false, request: {
    async fetch(url, { body }) {
      calls.push([new URL(url).pathname.split('/').pop(), ...new URLSearchParams(body).values()]);
      if (calls.length === 1) throw new TypeError('fetch failed', { cause: transient() });
      return Response.json({ ok: true, result: { status: 'member', user: { id: 1 } } });
    }
  } });
  const access = createGroupAccess(bot, 1, { logger: quiet });
  const results = await Promise.all(Array.from({ length: 20 }, () => access.check(-123)));
  assert.ok(results.every(Boolean));
  assert.deepEqual(calls, Array(2).fill(['getChatMember', '-123', '1']));
});

test('only transient owner errors permit a second lookup, never an exit on uncertainty', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  for (const [error, count] of [
    [transient(), 2], [{ response: { status: 502 } }, 2], [{ code: 'ETIMEDOUT' }, 2],
    [new Error('ETIMEDOUT'), 1], [{ code: 'EFATAL' }, 1], [{ code: 'ABORT_ERR' }, 1],
    [{ response: { body: { error_code: 429, parameters: { retry_after: 3 } } } }, 1],
    [{ response: { status: 503, body: { parameters: { retry_after: 3 } } } }, 1],
    [{ response: { status: 403, body: { error_code: 503 } } }, 1],
    [{ response: { status: 503, body: { error_code: 403 } } }, 1],
    [{ name: 'AbortError', response: { status: 503 } }, 1],
    ...[400, 401, 403, 409].map(status => [{ response: { status }, cause: transient() }, 1]),
    [{ response: { body: { description: 'CHAT_ADMIN_REQUIRED' } }, cause: transient() }, 1],
  ]) {
    let attempts = 0;
    const pending = {};
    const access = createGroupAccess({
      async getChatMember() { attempts++; throw error; }
    }, 1, { logger: quiet, pending });
    const lookup = access.check(-123);
    await flush();
    t.mock.timers.tick(100);
    assert.equal(await lookup, false);
    assert.equal(attempts, count, JSON.stringify(error));
    assert.deepEqual(pending, {});
  }
});

test('retry shares the original deadline and has its own short ceiling', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  for (const firstDuration of [0, 9500, 9999]) {
    let attempts = 0;
    let result;
    const access = createGroupAccess({
      async getChatMember() {
        if (++attempts === 1) {
          t.mock.timers.tick(firstDuration);
          throw transient();
        }
        return new Promise(() => {});
      },
    }, 1, { logger: quiet });
    const lookup = access.check(-123).then(allowed => { result = allowed; });
    await flush();
    t.mock.timers.tick(Math.min(100, 10000 - firstDuration));
    await flush();
    assert.equal(attempts, firstDuration === 9999 ? 1 : 2);
    t.mock.timers.tick(Math.max(0, Math.min(1500, 9900 - firstDuration)));
    await flush();
    assert.equal(result, false, 'a retry cannot add time to the 10s owner check');
    await lookup;
  }
});

test('owner departure during backoff cancels the retry and leaves only once', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const f = loadIndex();
  let attempts = 0;
  f.bot.getChatMember = async () => { if (++attempts === 1) throw transient(); return { status: 'member' }; };
  const first = f.handlers.message(f.message());
  await flush();
  await f.handlers.message(f.message({ left_chat_member: { id: 1 } }));
  t.mock.timers.tick(100);
  await first;
  assert.equal(attempts, 1);
  assert.deepEqual(f.calls.left, [-123]);
  assert.equal(f.calls.processed.length, 0);
});

test('a late successful response cannot authorize work or start a leave after the deadline', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  for (const status of ['member', 'left']) {
    const f = loadIndex();
    f.bot.getChatMember = async () => {
      // Simulate a delayed event loop: a promise can settle before expired timers run.
      t.mock.timers.setTime(Date.now() + 10001);
      return { status, user: { id: 1 } };
    };
    await f.handlers.message(f.message());
    assert.equal(f.calls.processed.length, 0);
    assert.deepEqual(f.calls.left, []);
  }
});

test('after retry only the confirmed owner status may authorize work or start a leave', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  for (const user of [{ id: 1 }, { id: 2 }, null]) {
    for (const status of ['member', 'left']) {
      const f = loadIndex();
      let attempts = 0;
      f.bot.getChatMember = async () => {
        if (++attempts === 1) throw transient();
        return { status, user };
      };
      const check = f.handlers.message(f.message());
      await flush();
      t.mock.timers.tick(100);
      await check;
      assert.equal(attempts, 2);
      assert.equal(f.calls.processed.length, Number(user?.id === 1 && status === 'member'));
      assert.deepEqual(f.calls.left, user?.id === 1 && status === 'left' ? [-123] : []);
    }
  }
});

test('a retry covers only getChatMember, never a failed outgoing send or leaveChat', async () => {
  const f = loadIndex({ requestError: transient() });
  await assert.rejects(f.bot._request('sendMessage', { form: { chat_id: -123 } }), { code: 'ECONNRESET' });
  assert.equal(f.calls.requests.length, 1);
  let attempts = 0;
  const pending = {};
  const logs = [];
  const access = createGroupAccess({
    async leaveChat() { attempts++; throw transient(); }
  }, 1, { pending, logger: { log: line => logs.push(line), error: line => logs.push(line) } });
  await access.deny(-123, 'test-private-reason');
  await access.retryExits();
  assert.equal(attempts, 1);
  assert.ok(pending['-123'].retryAt > 0);
  assert.deepEqual(logs, ['[GROUP ACCESS] BLOCKED reason=DENIED', '[GROUP ACCESS] LEAVE_RETRY reason=TRANSPORT']);
});

test('a late retry from the previous stay cannot grant access or trigger an exit', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  for (const status of ['member', 'left']) {
    const f = loadIndex();
    let attempts = 0;
    let resolveRetry;
    f.bot.getChatMember = async () => {
      if (++attempts === 1) throw transient();
      if (attempts === 2) return new Promise(resolve => { resolveRetry = resolve; });
      return { status: 'member' };
    };
    const previous = f.handlers.message(f.message());
    await flush();
    t.mock.timers.tick(100);
    await flush();
    assert.equal(attempts, 2);
    await f.handlers.my_chat_member({ chat: { id: -123 }, new_chat_member: { status: 'left' } });
    await f.handlers.my_chat_member({ chat: { id: -123 },
      old_chat_member: { status: 'left' }, new_chat_member: { status: 'member' } });
    resolveRetry({ status });
    await previous;
    assert.equal(f.calls.processed.length, 0);
    assert.deepEqual(f.calls.left, []);
    await f.handlers.message(f.message());
    assert.equal(f.calls.processed.length, 1);
  }
});

test('a new removal supersedes invitations that are waiting for leaveChat', async () => {
  const f = loadIndex();
  let finishLeave;
  f.bot.leaveChat = () => new Promise(resolve => { finishLeave = resolve; });
  const leaving = f.handlers.message(f.message({ left_chat_member: { id: 1 } }));
  const invitation = f.handlers.my_chat_member({ chat: { id: -123 },
    old_chat_member: { status: 'left' }, new_chat_member: { status: 'member' } });
  await f.handlers.my_chat_member({ chat: { id: -123 }, new_chat_member: { status: 'kicked' } });
  finishLeave(true);
  await Promise.all([leaving, invitation]);
  await f.handlers.message(f.message());
  assert.equal(f.calls.processed.length, 0);
  assert.equal(f.storage.data.groupDeparted['-123'], true);
});

test('polling and access diagnostics contain only fixed codes, never Telegram payloads', async () => {
  const personal = '99:synthetic @FakeSender private-body';
  const failure = Object.assign(new Error(personal), { code: personal,
    response: { body: { error_code: 403, description: personal } } });
  const f = loadIndex({ error: failure });
  f.handlers.polling_error(failure);
  f.handlers.polling_error({ response: { status: 409 }, message: personal });
  f.handlers.polling_error({ code: 'EFATAL', cause: transient() });
  f.handlers.polling_error({ code: personal, message: personal });
  await f.handlers.message(f.message({ chat: { id: -123, type: 'supergroup', title: personal } }));
  f.bot.getBusinessConnection = async () => { throw failure; };
  await f.handlers.business_message(f.message({ business_connection_id: personal, text: 'Сыч ' + personal }));
  f.handlers.business_connection({ id: personal, user: { username: personal } });
  f.handlers.deleted_business_messages({ chat: { id: -123 }, message_ids: [59876] });
  const logs = f.calls.logs.join('\n');
  assert.match(logs, /\[POLLING ERROR\] reason=FORBIDDEN/);
  assert.match(logs, /\[POLLING ERROR\] reason=CONFLICT/);
  assert.match(logs, /\[POLLING ERROR\] reason=TRANSPORT/);
  assert.match(logs, /\[GROUP ACCESS\] CHECK_DEFERRED reason=FORBIDDEN/);
  assert.equal(f.calls.notices.length, 1);
  assert.doesNotMatch(logs + JSON.stringify(f.calls.notices), /synthetic|FakeSender|private-body|-123|59876|Sych_Test_Bot|Admin ID/);
});

test('a failed owner lookup suspends group work without leaving and recovers on a later check', async () => {
  const f = loadIndex({ error: new Error('ETIMEDOUT') });
  await f.handlers.message(f.message());
  assert.equal(f.calls.processed.length, 0);
  assert.deepEqual(f.calls.left, [], 'lookup failure must not make the bot leave an authorized group');
  assert.equal(Object.keys(f.storage.data.groupExitPending).length, 0);
  assert.equal(Object.keys(f.storage.data.groupDeparted).length, 0);
  assert.equal(f.calls.notices.length, 0);
  f.bot.getChatMember = async () => ({ status: 'member' });
  await f.handlers.message(f.message());
  assert.equal(f.calls.processed.length, 1);
});

test('unknown owner statuses suspend work and can recover without a new invitation', async () => {
  for (const member of [null, {}, { status: 'unknown' }, { status: 'restricted' }]) {
    const f = loadIndex({ member });
    await f.handlers.message(f.message());
    assert.equal(f.calls.processed.length, 0);
    assert.deepEqual(f.calls.left, []);
    f.bot.getChatMember = async () => ({ status: 'member' });
    await f.handlers.message(f.message());
    assert.equal(f.calls.processed.length, 1);
  }
});

test('startup lookup errors do not leave known groups or send exit notices', async () => {
  const f = loadIndex({ error: new Error('502 Bad Gateway'), knownChats: { '-123': {} } });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(f.calls.left, []);
  assert.equal(f.calls.notices.length, 0);
});

test('rate limits block outbound operations until a successful fresh check without leaking errors', async () => {
  const logs = [];
  let failing = true;
  let left = 0;
  const access = createGroupAccess({
    async getChatMember() {
      if (failing) throw Object.assign(new Error('private error body'), {
        response: { body: { error_code: 429, description: 'private body', parameters: { retry_after: 60 } } }
      });
      return { status: 'member' };
    },
    async leaveChat() { left++; return true; }
  }, 1, { logger: { log: line => logs.push(line), error: line => logs.push(line) } });
  await assert.rejects(access.requireAccess(-123), { code: 'GROUP_ACCESS_DENIED' });
  assert.equal(left, 0);
  assert.deepEqual(logs, ['[GROUP ACCESS] CHECK_DEFERRED reason=RATE_LIMIT']);
  failing = false;
  await access.requireAccess(-123);
});

test('legacy failed-check exits are cancelled on restart but confirmed-absence exits are retained', async () => {
  const pending = {
    '-123': { reason: 'OWNER_CHECK_FAILED', retryAt: 0 },
    '-456': { reason: 'OWNER_ABSENT', retryAt: 0 }
  };
  const left = [];
  let saved = 0;
  const access = createGroupAccess({
    async getChatMember() { return { status: 'member' }; },
    async leaveChat(id) { left.push(id); return true; }
  }, 1, { pending, logger: quiet, save: () => { saved++; } });
  assert.equal(saved, 1, 'cancelled decisions must be persisted before exit recovery');
  await access.retryExits();
  assert.deepEqual(left, [-456]);
  assert.equal(await access.check(-123), true);
  assert.equal(await access.check(-456), false);
});

test('unknown lookup never overrides a real owner departure or a later membership epoch', async () => {
  let resolve;
  const left = [];
  const access = createGroupAccess({
    getChatMember: () => new Promise(done => { resolve = done; }),
    async leaveChat(id) { left.push(id); return true; }
  }, 1, { logger: quiet });
  const checking = access.check(-123);
  await access.deny(-123, 'OWNER_LEFT');
  resolve({});
  assert.equal(await checking, false);
  assert.deepEqual(left, [-123]);
  assert.equal(await access.check(-123), false);
});

test('failed exit stays persisted and blocked, respects retry_after, and succeeds on a later tick', async () => {
  let clock = 1000;
  let attempts = 0;
  let saved = '';
  const pending = {};
  const bot = {
    async getChatMember() { return { status: 'left' }; },
    async leaveChat() {
      if (++attempts === 1) throw Object.assign(new Error('Too Many Requests'), {
        response: { body: { parameters: { retry_after: 60 } } },
      });
      return true;
    },
  };
  const access = createGroupAccess(bot, 1, { pending, save: () => { saved = JSON.stringify(pending); },
    now: () => clock, logger: quiet });
  assert.equal(await access.check(-123), false);
  assert.equal(JSON.parse(saved)['-123'].retryAt, 61000);
  assert.equal(await access.check(-123), false);
  await access.retryExits();
  assert.equal(attempts, 1);
  clock = 61000;
  await access.retryExits();
  assert.equal(attempts, 2);
  assert.equal(saved, '{}');
  assert.equal(await access.check(-123), false, 'an exited group stays blocked until a new invitation');
});

test('pending exits recover after a restart and do not enable message handling', async () => {
  const calls = [];
  const pending = { '-123': { retryAt: 0 } };
  const access = createGroupAccess({ async leaveChat(id) { calls.push(id); return true; } }, 1,
    { pending, logger: quiet });
  assert.equal(await access.check(-123), false);
  await access.retryExits();
  assert.deepEqual(calls, [-123]);
  assert.deepEqual(pending, {});
});

test('concurrent messages share one failed check without initiating an exit', async () => {
  let checks = 0;
  let exits = 0;
  const access = createGroupAccess({
    async getChatMember() { checks++; throw new Error('CHAT_ADMIN_REQUIRED'); },
    async leaveChat() { exits++; return true; },
  }, 1, { logger: quiet });
  const results = await Promise.all(Array.from({ length: 20 }, () => access.check(-123)));
  assert.ok(results.every(result => result === false));
  assert.equal(checks, 1);
  assert.equal(exits, 0);
});

test('a stuck membership lookup times out and suspends work without leaving', async () => {
  const left = [];
  const logs = [];
  const access = createGroupAccess({ getChatMember: () => new Promise(() => {}),
    async leaveChat(id) { left.push(id); return true; } }, 1, {
    timeoutMs: 10, logger: { log() {}, error: line => logs.push(line) }
  });
  assert.equal(await access.check(-123), false);
  assert.deepEqual(left, []);
  assert.deepEqual(logs, ['[GROUP ACCESS] CHECK_DEFERRED reason=TIMEOUT']);
});

test('a delayed successful lookup cannot override a block', async () => {
  let resolveCheck;
  const access = createGroupAccess({ getChatMember: () => new Promise(resolve => { resolveCheck = resolve; }),
    async leaveChat() { return true; } }, 1, { logger: quiet });
  const checking = access.check(-123);
  await access.deny(-123, 'OWNER_LEFT');
  resolveCheck({ status: 'member' });
  assert.equal(await checking, false);
});

test('a fresh invitation can authorize a previously exited group', async () => {
  const access = createGroupAccess({ async getChatMember() { return { status: 'member' }; },
    async leaveChat() { return true; } }, 1, { logger: quiet });
  await access.deny(-123, 'OWNER_ABSENT');
  await access.membership({ chat: { id: -123 }, old_chat_member: { status: 'left' },
    new_chat_member: { status: 'member' } });
  assert.equal(await access.check(-123), true);
});

test('Rich delivery stops before any HTTP request when the group is denied', async () => {
  const { sendRich } = require('../src/utils/rich');
  let checks = 0;
  const bot = { async requireGroupAccess() { checks++; throw new Error('blocked before HTTP'); } };
  for (const options of [{}, { strictDelivery: true }, { ephemeral: { receiverUserId: 1 } }]) {
    await assert.rejects(sendRich(bot, -123, { markdown: 'late answer' }, options), /blocked before HTTP/);
  }
  assert.equal(checks, 3);
});

test('denied reminders are retained without sending', async () => {
  const { createReminderDelivery } = require('../src/services/reminder-delivery');
  let sent = 0;
  const storage = { getPendingReminders: () => [{ id: 1, chatId: -123, text: 'test' }],
    removeReminders() { assert.fail('must retain reminder'); } };
  const deliver = createReminderDelivery({ async requireGroupAccess() { throw new Error('blocked'); } },
    storage, async () => { sent++; });
  await deliver();
  assert.equal(sent, 0);
});

test('owner notifications are sent only after confirmed exit and retried after delivery failure', async () => {
  let clock = 0;
  let canLeave = false;
  let canNotify = false;
  let attempts = 0;
  const pending = {};
  const notices = {};
  const departed = {};
  const access = createGroupAccess({ async leaveChat() {
    if (!canLeave) throw new Error('temporary failure');
    return true;
  } }, 1, { pending, notices, departed, now: () => clock, logger: quiet,
    chatName: () => 'Test group', async notify(id, notice) {
      attempts++;
      assert.equal(id, -123);
      assert.equal(notice.name, 'Test group');
      assert.equal(notice.result, 'left');
      if (!canNotify) throw new Error('temporary delivery failure');
    } });
  await access.deny(-123, 'OWNER_ABSENT');
  assert.equal(attempts, 0, 'failed leave must never be announced as completed');
  clock = 30000;
  canLeave = true;
  await access.retryExits();
  assert.equal(attempts, 1);
  assert.equal(notices['-123'].name, 'Test group');
  assert.equal(departed['-123'], true);
  clock = 60000;
  canNotify = true;
  await access.retryExits();
  assert.equal(attempts, 2);
  assert.deepEqual(notices, {});
});

test('already exited groups do not generate repeated exit notices after restart', async () => {
  const access = createGroupAccess({ getChatMember() { assert.fail('already exited'); },
    leaveChat() { assert.fail('already exited'); } }, 1, { departed: { '-123': true }, logger: quiet });
  assert.equal(await access.check(-123), false);
});

test('a deactivated chat is retired only after Telegram confirms the bot itself has left', async () => {
  const f = loadIndex();
  const lookedUp = [];
  f.bot.leaveChat = async () => { throw new Error('ETELEGRAM: 400 Bad Request: chat is deactivated'); };
  f.bot.getChatMember = async (chatId, userId) => {
    lookedUp.push(userId);
    if (userId === 1) return { status: 'left' };
    assert.equal(userId, 99, 'confirm the bot, not the owner');
    return { status: 'left' };
  };
  await f.handlers.message(f.message());
  assert.deepEqual(lookedUp, [1, 99]);
  assert.equal(f.storage.data.groupDeparted['-123'], true);
  assert.equal(Object.keys(f.storage.data.groupExitPending).length, 0);
  assert.equal(f.calls.notices.length, 1);
  assert.match(f.calls.notices[0].text, /Подтверждено отсутствие бота/);
  await f.handlers.message(f.message());
  await f.calls.timers[0]();
  assert.equal(f.calls.notices.length, 1);
  assert.equal(f.calls.processed.length, 0);
  await assert.rejects(f.bot._request('sendMessage', { form: { chat_id: -123 } }),
    { code: 'GROUP_ACCESS_DENIED' });
});

test('inaccessible or unconfirmed deactivated chats stay blocked and pending without false notices', async () => {
  for (const description of ['Bad Request: chat not found', 'Bad Request: chat is deactivated']) {
    for (const result of [{ status: 'member' }, {}, null, new Error('lookup failed')]) {
      const pending = {};
      let notices = 0;
      const access = createGroupAccess({
        async leaveChat() { throw new Error(description); },
        async getChatMember() { if (result instanceof Error) throw result; return result; },
      }, 1, { botId: 99, pending, logger: quiet, notify: async () => { notices++; } });
      await access.deny(-123, 'OWNER_CHECK_FAILED');
      assert.ok(pending['-123']);
      assert.equal(notices, 0);
      assert.equal(await access.check(-123), false);
    }
  }
});

test('unconfirmed and hanging exits remain in the retry queue', async () => {
  for (const leaveChat of [async () => false, () => new Promise(() => {})]) {
    const pending = {};
    const access = createGroupAccess({ leaveChat }, 1, { pending, logger: quiet, timeoutMs: 10 });
    await access.deny(-123, 'OWNER_ABSENT');
    assert.ok(pending['-123']);
    assert.equal(await access.check(-123), false);
  }
});

test('a block between Rich attempts prevents ordinary, strict and hidden HTTP fallbacks', async () => {
  const axios = require('axios');
  const originalPost = axios.post;
  const { sendRich } = require('../src/utils/rich');
  try {
    for (const options of [{}, { strictDelivery: true, replyTo: 3 },
      { ephemeral: { receiverUserId: 1 } }]) {
      let blocked = false;
      let requests = 0;
      const requireGroupAccess = async () => {
        if (blocked) throw Object.assign(new Error('GROUP_ACCESS_DENIED'), { code: 'GROUP_ACCESS_DENIED' });
      };
      const bot = { requireGroupAccess, async sendMessage() {
        await requireGroupAccess();
        assert.fail('legacy fallback must remain blocked');
      } };
      axios.post = async () => {
        requests++;
        blocked = true;
        throw Object.assign(new Error('format rejected'), { response: { status: 400,
          data: { ok: false, error_code: 400, description: 'Bad Request: RICH_MESSAGE_INVALID' } } });
      };
      await assert.rejects(sendRich(bot, -123, { markdown: '![image](https://example.com/image.png) text' }, options));
      assert.equal(requests, 1);
    }
  } finally { axios.post = originalPost; }
});

test('index persists exit and notification queues through the real debounced storage', async t => {
  const os = require('node:os');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sych-group-persistence-'));
  process.env.SYCH_DATA_DIR = directory;
  const { StorageService } = require('../src/services/storage');
  const storage = new StorageService({ dataDir: directory });
  storage.startAutomaticBackups = () => {};
  t.after(() => {
    storage.stopAutomaticBackups();
    storage.forceSave();
    if (path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep)) {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
  const f = loadIndex({ member: { status: 'left' }, storageOverride: storage });
  f.bot.leaveChat = async () => { throw new Error('temporary failure'); };
  await f.handlers.message(f.message());
  const disk = () => JSON.parse(fs.readFileSync(storage.paths.db, 'utf8'));
  assert.ok(disk().groupExitPending?.['-123'], 'pending exit must reach disk before restart');

  f.bot.leaveChat = async () => true;
  f.bot.sendMessage = async () => { throw new Error('temporary notice failure'); };
  storage.data.groupExitPending['-123'].retryAt = 0;
  await f.calls.timers[0]();
  assert.equal(disk().groupDeparted['-123'], true);
  assert.ok(disk().groupExitNotices['-123']);
  assert.deepEqual(disk().groupExitPending, {});

  f.bot.sendMessage = async () => ({ message_id: 1 });
  storage.data.groupExitNotices['-123'].retryAt = 0;
  await f.calls.timers[0]();
  const reloaded = new StorageService({ dataDir: directory });
  assert.equal(reloaded.data.groupDeparted['-123'], true);
  assert.deepEqual(reloaded.data.groupExitNotices, {});
});
