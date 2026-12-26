const { sendRich, escapeHtml } = require('../utils/rich');

function createReminderDelivery(bot, storage, send = sendRich) {
  const inFlight = new Set();
  function holdUnconfirmed(task) {
    // Telegram may already have accepted the message. Keep the original row
    // for forgetUser and persist the hold before the next tick or restart.
    task.deliveryUnconfirmed = true;
    try {
      storage.save?.();
      storage.forceSave();
    } catch {
      console.error('[REMINDER] HOLD_SAVE_FAILED');
    }
    console.error('[REMINDER] DELIVERY_UNCONFIRMED');
  }

  return async () => {
    for (const task of storage.getPendingReminders()) {
      if (task.deliveryUnconfirmed || inFlight.has(task.id)) continue;
      // The tick's snapshot can outlive a forget, mute or ban. Recheck after
      // authorization and let every transport attempt use the same live guard.
      const shouldSend = () => storage.getPendingReminders().some(current => current.id === task.id && !current.deliveryUnconfirmed)
        && !storage.isChatMuted?.(task.chatId)
        && !storage.isTopicMuted?.(task.chatId, task.threadId ?? null)
        && !storage.isBanned?.(task.userId, task.chatId);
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
        if (result?.ok === false && result.messageId == null) continue;
        if (result?.ok !== true || !Number.isSafeInteger(result.messageId) || result.messageId <= 0) {
          holdUnconfirmed(task);
          continue;
        }
        storage.removeReminders([task.id]);
        storage.forceSave();
        console.log('[REMINDER] DELIVERED');
      } catch (error) {
        if (error?.code === 'RICH_DELIVERY_UNCONFIRMED' || error?.code === 'STRICT_DELIVERY_UNCONFIRMED') {
          holdUnconfirmed(task);
          continue;
        }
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
