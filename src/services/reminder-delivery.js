const { sendRich, escapeHtml } = require('../utils/rich');

function createReminderDelivery(bot, storage, send = sendRich) {
  const inFlight = new Set();
  return async () => {
    for (const task of storage.getPendingReminders()) {
      if (inFlight.has(task.id)) continue;
      // The tick's snapshot can outlive a forget, mute or ban. Recheck after
      // authorization and let every transport attempt use the same live guard.
      const shouldSend = () => !storage.isChatMuted?.(task.chatId)
        && !storage.isBanned?.(task.userId, task.chatId)
        && storage.getPendingReminders().some(current => current.id === task.id);
      if (!shouldSend()) continue;
      inFlight.add(task.id);
      try {
        if (Number(task.chatId) < 0) await bot.requireGroupAccess?.(task.chatId);
        if (!shouldSend()) continue;
        const html = `⏰ <b>${escapeHtml(task.username || '')}</b>, напоминаю!`
          + (task.text ? `<blockquote>${escapeHtml(task.text)}</blockquote>` : '');
        const result = await send(bot, task.chatId, { html }, {
          threadId: task.threadId, businessId: task.businessId, replyTo: task.sourceMessageId,
          shouldSend,
        });
        if (result?.ok === false || (!result && !shouldSend())) continue;
        storage.removeReminders([task.id]);
        storage.forceSave();
        console.log('[REMINDER] DELIVERED');
      } catch (error) {
        // A network error must not silently delete an undelivered reminder.
        console.error(error?.code === 'GROUP_ACCESS_DENIED'
          ? '[REMINDER] ACCESS_DENIED' : '[REMINDER] DELIVERY_FAILED');
      } finally {
        inFlight.delete(task.id);
      }
    }
  };
}

module.exports = { createReminderDelivery };
