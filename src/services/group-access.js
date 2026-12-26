const { OperationTimeoutError, withTimeout } = require('../utils/async');

const RETRY_DELAY_MS = 100;
const RETRY_TIMEOUT_MS = 1500;
const TRANSIENT = new Set(['TRANSPORT', 'TIMEOUT', 'TELEGRAM_UNAVAILABLE']);

// The SDK wraps fetch errors in EFATAL. Neither that wrapper nor arbitrary
// message text proves a transient failure. Never pass either to the logs.
function telegramFailureCode(error) {
  const response = error?.response;
  const body = response?.body ?? response?.data;
  const codes = [error?.code, error?.cause?.code, error?.cause?.cause?.code];
  if (codes.includes('ABORT_ERR') || error?.name === 'AbortError') return 'CANCELLED';
  // An explicit HTTP refusal takes precedence over a contradictory server error.
  const httpStatus = Number(response?.status || response?.statusCode);
  const status = httpStatus >= 400 && httpStatus < 500 ? httpStatus : Number(body?.error_code || httpStatus);
  if (status === 429 || body?.parameters?.retry_after != null) return 'RATE_LIMIT';
  if (/CHAT_ADMIN_REQUIRED/i.test(body?.description || error?.message || '')) return 'ADMIN_REQUIRED';
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 409) return 'CONFLICT';
  if ([500, 502, 503, 504].includes(status)) return 'TELEGRAM_UNAVAILABLE';
  if (status || error?.code === 'ETELEGRAM') return 'REJECTED';

  if (codes.some(code => ['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(code))) return 'TIMEOUT';
  if (codes.some(code => ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'EAI_AGAIN',
    'ENETUNREACH', 'UND_ERR_SOCKET'].includes(code))) return 'TRANSPORT';
  return 'UNKNOWN';
}

function createGroupAccess(bot, ownerId, { pending = {}, notices = {}, departed = {}, botId,
  save = () => {}, notify = async () => {}, chatName = () => '', now = Date.now,
  timeoutMs = 10000, logger = console } = {}) {
  const blocked = new Set([...Object.keys(pending), ...Object.keys(departed)]);
  const checks = new Map();
  const exits = new Map();
  const epochs = new Map();
  const notifying = new Set();

  function isMember(member) {
    return ['creator', 'administrator', 'member'].includes(member?.status)
      || (member?.status === 'restricted' && member.is_member === true);
  }

  function isAbsent(member) {
    return ['left', 'kicked'].includes(member?.status)
      || (member?.status === 'restricted' && member.is_member === false);
  }

  function persist() {
    try { save(); }
    catch (_) { logger.error('[GROUP ACCESS] Could not save pending exits'); }
  }

  // Older versions queued exits after inconclusive owner lookups. Discard only
  // those unconfirmed decisions; every new operation still needs a fresh check.
  let recovered = false;
  for (const key of Object.keys(pending)) {
    if (pending[key]?.reason !== 'OWNER_CHECK_FAILED') continue;
    delete pending[key];
    if (!departed[key]) blocked.delete(key);
    recovered = true;
    logger.log('[GROUP ACCESS] CHECK_RECOVERY');
  }
  if (recovered) persist();

  function unknownOwner(reason) {
    logger.error(`[GROUP ACCESS] CHECK_DEFERRED reason=${reason}`);
    return false;
  }

  function invalidate(key) {
    const epoch = (epochs.get(key) || 0) + 1;
    epochs.set(key, epoch);
    checks.delete(key);
    return epoch;
  }

  async function deliverNotice(key) {
    const notice = notices[key];
    if (!notice || notifying.has(key) || notice.retryAt > now()) return;
    notifying.add(key);
    try {
      await withTimeout(notify(Number(key), notice), timeoutMs, 'exit notification');
      if (notices[key] === notice) delete notices[key];
    } catch (error) {
      const retryAfter = Number(error.response?.body?.parameters?.retry_after) || 0;
      notice.retryAt = now() + Math.max(30000, retryAfter * 1000);
      logger.error(`[GROUP ACCESS] NOTICE_RETRY reason=${telegramFailureCode(error)}`);
    } finally {
      notifying.delete(key);
      persist();
    }
  }

  function confirmedExit(key, record, result) {
    if (pending[key] !== record) return;
    departed[key] = true;
    notices[key] = { name: record.name, reason: record.reason, result, retryAt: 0 };
    delete pending[key];
    persist();
  }

  async function leave(chatId) {
    const key = String(chatId);
    const record = pending[key];
    if (!record || record.retryAt > now()) return;
    if (exits.has(key)) return exits.get(key);
    const work = (async () => {
      try {
        const result = await withTimeout(bot.leaveChat(Number(chatId)), timeoutMs, 'leaveChat');
        if (result !== true) throw new Error('LEAVE_UNCONFIRMED');
        confirmedExit(key, record, 'left');
        logger.log('[GROUP ACCESS] LEFT');
      } catch (error) {
        const description = error.response?.body?.description || error.message || '';
        const deactivated = /chat is deactivated/i.test(description);
        let alreadyOut = /bot is not a member|bot was kicked/i.test(description);
        // Old basic groups can reject leaveChat even though the bot has already left.
        // A deactivated/inaccessible chat alone is not proof of non-membership.
        if (!alreadyOut && deactivated && Number.isSafeInteger(botId) && botId > 0) {
          try {
            const self = await withTimeout(bot.getChatMember(Number(chatId), botId),
              timeoutMs, 'getChatMember self');
            alreadyOut = ['left', 'kicked'].includes(self?.status)
              || (self?.status === 'restricted' && self.is_member === false);
          } catch (_) { /* Keep the exit pending when the self-check is inconclusive. */ }
        }
        if (alreadyOut) {
          confirmedExit(key, record, 'already_out');
          logger.log('[GROUP ACCESS] ALREADY_OUT');
        } else {
          const retryAfter = Number(error.response?.body?.parameters?.retry_after) || 0;
          record.retryAt = now() + Math.max(30000, retryAfter * 1000);
          const reason = deactivated ? 'CHAT_DEACTIVATED'
            : /chat not found/i.test(description) ? 'CHAT_NOT_FOUND' : telegramFailureCode(error);
          logger.error(`[GROUP ACCESS] LEAVE_RETRY reason=${reason}`);
        }
      } finally {
        persist();
      }
    })();
    exits.set(key, work);
    try { await work; } finally { exits.delete(key); }
    await deliverNotice(key);
  }

  async function deny(chatId, reason) {
    const key = String(chatId);
    invalidate(key);
    blocked.add(key);
    if (!pending[key]) {
      pending[key] = { retryAt: 0, name: chatName(chatId), reason };
      persist();
      const code = ['OWNER_LEFT', 'OWNER_ABSENT'].includes(reason) ? reason : 'DENIED';
      logger.error(`[GROUP ACCESS] BLOCKED reason=${code}`);
    }
    await leave(chatId);
    return false;
  }

  async function check(chatId) {
    if (Number(chatId) >= 0) return true;
    const key = String(chatId);
    if (blocked.has(key)) return false;
    if (checks.has(key)) return checks.get(key);
    const epoch = epochs.get(key);
    const stale = () => blocked.has(key) || epochs.get(key) !== epoch;
    const work = (async () => {
      if (!Number.isSafeInteger(ownerId) || ownerId <= 0) return unknownOwner('INVALID_OWNER');
      const deadline = now() + Number(timeoutMs);
      let member;
      for (let attempt = 0; attempt < 2; attempt++) {
        const started = now();
        const remaining = deadline - started;
        if (remaining <= 0) return unknownOwner('TIMEOUT');
        const budget = attempt ? Math.min(RETRY_TIMEOUT_MS, remaining) : remaining;
        try {
          member = await withTimeout(bot.getChatMember(Number(chatId), ownerId), budget, 'getChatMember');
          // A delayed event loop may resolve a promise before running expired timers.
          if (now() >= started + budget) return unknownOwner('TIMEOUT');
          break;
        } catch (error) {
          if (stale()) return false;
          const reason = telegramFailureCode(error);
          if (attempt || error instanceof OperationTimeoutError || !TRANSIENT.has(reason)
            || deadline - now() <= RETRY_DELAY_MS) return unknownOwner(reason);
          await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
          if (stale()) return false;
          logger.log(`[GROUP ACCESS] CHECK_RETRY reason=${reason}`);
        }
      }
      if (stale()) return false;
      if (member?.user !== undefined && member.user?.id !== ownerId) return unknownOwner('INVALID_MEMBER');
      if (isMember(member)) return true;
      if (isAbsent(member)) return deny(chatId, 'OWNER_ABSENT');
      return unknownOwner('INVALID_MEMBER');
    })();
    checks.set(key, work);
    try { return await work; } finally { if (checks.get(key) === work) checks.delete(key); }
  }

  async function membership(update) {
    const chatId = update.chat?.id;
    if (!(chatId < 0)) return;
    const key = String(chatId);
    if (!isMember(update.new_chat_member) && !isAbsent(update.new_chat_member)) return;
    // A new membership event supersedes outstanding checks from the previous stay.
    const epoch = invalidate(key);
    if (!isMember(update.new_chat_member)) {
      blocked.add(key);
      if (pending[key]) confirmedExit(key, pending[key], 'already_out');
      departed[key] = true;
      delete pending[key];
      persist();
      await deliverNotice(key);
      return;
    }
    if (!isMember(update.old_chat_member)) {
      // Finish any previous exit before checking a fresh invitation.
      await exits.get(key);
      if (epochs.get(key) !== epoch) return;
      blocked.delete(key);
      delete pending[key];
      delete departed[key];
      persist();
    }
    await check(chatId);
  }

  async function retryExits() {
    await Promise.all(Object.keys(pending).map(leave));
    for (const key of Object.keys(notices)) await deliverNotice(key);
  }

  async function requireAccess(chatId) {
    if (!(await check(chatId))) {
      const error = new Error('GROUP_ACCESS_DENIED');
      error.code = 'GROUP_ACCESS_DENIED';
      throw error;
    }
  }

  return { check, deny, membership, retryExits, requireAccess };
}

module.exports = { createGroupAccess, telegramFailureCode };
