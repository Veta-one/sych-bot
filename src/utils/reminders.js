const DEFAULT_OFFSET = 300; // Екатеринбург. Всегда указываем пояс в подтверждении.
const MINUTE = 60000;
const DAY = 86400000;
// Only an immediate interrogative after the verb: a time before it ("через час")
// still goes to scheduling. This guard cannot be overridden by a model guess.
function isRecallQuestion(text) {
  const match = /(?<![а-яёa-z])напомни(?:\s+мне)?[\s,:;—-]+(?:пожалуйста[\s,:;—-]+)?(?:во\s+сколько|сколько|когда|как|почему|зачем|где|куда|откуда|кто|кого|какой|какая|какие|что)(?=$|[^а-яёa-z])/i.exec(text);
  if (!match) return false;
  const before = normalize(text.slice(0, match.index).split(/[!?;\n]|\.\s/).at(-1));
  return !/(?<![а-я])(?:сегодня|(?:после)?завтра|через|в\s+\d{1,2}|(?:к|на)\s+\d{1,2}|\d{1,2}:\d\d|понедельник|вторник|среду|четверг|пятницу|субботу|воскресенье)(?![а-я])/u.test(before);
}
const words = { ноль: 0, один: 1, одна: 1, одну: 1, два: 2, две: 2, три: 3, четыре: 4,
  пять: 5, шесть: 6, семь: 7, восемь: 8, девять: 9, десять: 10, одиннадцать: 11,
  двенадцать: 12, тринадцать: 13, четырнадцать: 14, пятнадцать: 15, шестнадцать: 16,
  семнадцать: 17, восемнадцать: 18, девятнадцать: 19, двадцать: 20, тридцать: 30,
  сорок: 40, пятьдесят: 50 };

function normalize(text) {
  return String(text).toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim()
    .replace(/[а-я]+/g, word => Object.hasOwn(words, word) ? String(words[word]) : word)
    .replace(/\b(20|30|40|50) ([1-9])\b/g, (_, tens, units) => String(Number(tens) + Number(units)));
}

function duration(text) {
  const value = normalize(text).replace(/^(?:через|за)\s+/, '').replace(/\s+до\s+.*$/, '')
    .replace(/полчаса/g, '30 минут').replace(/полтора часа/g, '90 минут');
  let total = 0, invalid = false;
  const remaining = value.replace(/(?:^|\s)(?:(\d+)\s*)?(минут[а-я]*|час[а-я]*|день|дня|дней|сутки|недел[а-я]*)(?=\s|$)/g, (_, count, unit) => {
    const amount = count ? Number(count) : 1;
    if (amount <= 0 || amount > 525600) invalid = true;
    total += amount * (/^минут/.test(unit) ? MINUTE : /^час/.test(unit) ? 60 * MINUTE : /^недел/.test(unit) ? 7 * DAY : DAY);
    return ' ';
  }).replace(/(?:^|\s)и(?=\s|$)/g, '').trim();
  return !invalid && !remaining && total > 0 ? total : null;
}

// An explicit city changes both the calendar day and the offset. Resolve
// named zones locally through ICU, including transitions at the target date.
const zones = [
  ['Москва', 'Europe/Moscow', /^(?:мск|msk|москв[аеы]|московск(?:ому|ое|ого))$/],
  ['Санкт-Петербург', 'Europe/Moscow', /^(?:спб|питеру?|(?:санкт-)?петербург[ау]?)$/],
  ['Калининград', 'Europe/Kaliningrad', /^калининград(?:[ау]|скому|ское)?$/],
  ['Самара', 'Europe/Samara', /^самар(?:[аеы]|скому|ское)$/],
  ['Екатеринбург', 'Asia/Yekaterinburg', /^(?:екб|екатеринбург(?:[ау]|скому|ское)?)$/],
  ['Омск', 'Asia/Omsk', /^омск(?:[ау]|ому|ое)?$/],
  ['Новосибирск', 'Asia/Novosibirsk', /^новосибирск(?:[ау]|ому|ое)?$/],
  ['Красноярск', 'Asia/Krasnoyarsk', /^красноярск(?:[ау]|ому|ое)?$/],
  ['Иркутск', 'Asia/Irkutsk', /^иркутск(?:[ау]|ому|ое)?$/],
  ['Якутск', 'Asia/Yakutsk', /^якутск(?:[ау]|ому|ое)?$/],
  ['Владивосток', 'Asia/Vladivostok', /^владивосток(?:[ау]|скому|ское)?$/],
  ['Магадан', 'Asia/Magadan', /^магадан(?:[ау]|скому|ское)?$/],
  ['Камчатка', 'Asia/Kamchatka', /^камчат(?:к[аеи]|скому|ское)$/],
  ['Лондон', 'Europe/London', /^лондон(?:[ау]|скому|ское)?$/],
  ['Берлин', 'Europe/Berlin', /^берлин(?:[ау]|скому|ское)?$/],
  ['Нью-Йорк', 'America/New_York', /^нью-йорк(?:[ау]|скому|ское)?$/],
];

function readZone(text, onlyTime = false) {
  const fixed = [...text.matchAll(/(?<![a-z])(?:utc|gmt)(?:\s*([+-])(\d{1,2})(?::(\d{2}))?)?(?![a-z\d:+-])/gi)];
  const names = new Set();
  for (const token of text.matchAll(/(?<![а-яёa-z-])([а-яёa-z-]+)(?![а-яёa-z-])/gi)) {
    const word = token[1].toLowerCase().replace(/ё/g, 'е');
    const known = zones.find(([, , pattern]) => pattern.test(word));
    const before = text.slice(Math.max(0, token.index - 60), token.index);
    const afterPo = /(?:^|\s)по\s+(?:времени\s+)?$/i.test(before);
    const timeLabel = /^\s+врем(?:я|ени)(?![а-я])/i.test(text.slice(token.index + word.length));
    if (known && (onlyTime || afterPo || timeLabel || /^(?:мск|msk|екб|спб)$/.test(word))) {
      names.add(known);
    } else if (afterPo && !['времени', 'utc', 'gmt'].includes(word)
      && (onlyTime || timeLabel || /^[А-ЯЁ]/.test(token[1]) || /(?:ску|бургу)$/.test(word)
          || /по\s+времени\s+$/i.test(before)
          || /\d(?:\s+час(?:а|ов)?)?(?:\s+(?:утра|утром|вечера|вечером|дня|днем|ночи|ночью))?\s*,?\s+по$/.test(normalize(before)))) {
      const start = token.index - before.match(/по\s+(?:времени\s+)?$/i)[0].length;
      const end = token.index + word.length;
      return { issue: 'zone', literal: text.slice(start, end) + (text.slice(end).match(/^\s+времени/i)?.[0] || '') };
    }
  }
  if (fixed.length + names.size > 1 || (!fixed.length && /(?:utc|gmt)\s*[+-]/i.test(text))) return { issue: 'zone' };
  if (fixed.length) {
    const [, sign, hours = 0, mins = 0] = fixed[0];
    const offset = (Number(hours) * 60 + Number(mins)) * (sign === '-' ? -1 : 1);
    if (Number(mins) > 59 || Math.abs(offset) > 14 * 60) return { issue: 'zone' };
    return { offset, literal: fixed[0][0] };
  }
  if (names.size) {
    const [label, name] = [...names][0];
    return { label, name };
  }
  return null;
}

function offsetAt(zone, instant) {
  if (!zone?.name) return zone?.offset ?? DEFAULT_OFFSET;
  const value = new Intl.DateTimeFormat('en', { timeZone: zone.name, timeZoneName: 'longOffset' })
    .formatToParts(instant).find(part => part.type === 'timeZoneName')?.value;
  const [, sign, hours, mins] = value.match(/^GMT([+-])(\d\d):(\d\d)$/) || [];
  return sign ? (Number(hours) * 60 + Number(mins)) * (sign === '-' ? -1 : 1) : 0;
}

function parseReminderTime(expression, { now = Date.now(), referenceDate = now } = {}) {
  const text = normalize(expression);
  if (/кажд|ежеднев|еженедел/.test(text)) return { issue: 'recurring' };
  if (/(?:^|\s)(?:не|или|либо)(?:\s|$)/.test(text)) return { issue: 'ambiguous' };
  if (/(?:^|\s)через(?:\s|$)/.test(text)) {
    const delay = duration(text);
    if (!delay) return { issue: 'time' };
    const timestamp = Number(referenceDate) + delay;
    return timestamp > now ? { timestamp } : { issue: 'past' };
  }
  if (/следующ(?:ем|ей)\s+(?:месяц|недел)|через|половин|четверть|(?:^|\s)(?:после|до|около)\s/.test(text)) return { issue: 'time' };
  const zone = readZone(text, true);
  if (zone?.issue) return zone;
  if (!Number.isFinite(new Date(Number(referenceDate)).getTime())) return { issue: 'date' };
  const offset = offsetAt(zone, Number(referenceDate));
  const withoutZone = zone?.literal ? text.replace(zone.literal, '') : text;
  if ((withoutZone.match(/\b\d{1,2}:\d\d\b/g) || []).length > 1
      || (withoutZone.match(/(?<![а-я])(?:в|к)\s+\d{1,2}(?![\d./])/g) || []).length > 1) return { issue: 'ambiguous' };
  const clock = withoutZone.match(/(?:^|[^\d])(\d{1,2}):(\d{2})(?!\d)/)
    || withoutZone.match(/(?:^|\s)(?:в|к|на)\s+(\d{1,2})(?:\s+(\d{2}))?(?!\d)/)
    || withoutZone.match(/^(\d{1,2})$/);
  if (!clock) return { issue: 'time' };
  let hour = Number(clock[1]);
  const minute = Number(clock[2] || 0);
  if (hour < 12 && /(?:^|\s)(?:вечера|вечером|дня)(?:\s|$)/.test(text)) hour += 12;
  if (hour === 12 && /(?:^|\s)ночи(?:\s|$)/.test(text)) hour = 0;
  if (hour > 23 || minute > 59) return { issue: 'time' };

  const base = new Date(Number(referenceDate) + offset * MINUTE);
  if (!Number.isFinite(base.getTime())) return { issue: 'date' };
  let year = base.getUTCFullYear(), month = base.getUTCMonth(), day = base.getUTCDate();
  let shift = 0;
  const numericDate = text.match(/\b(\d{1,2})[./](\d{1,2})(?:[./](\d{4}))?\b/);
  const isoDate = text.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  const months = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
  const namedDate = text.match(/(?:^|\s)(\d{1,2})\s+(января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)(?:\s+(\d{4}))?/);
  const weekdays = [/воскресень/, /понедельник/, /вторник/, /сред[ау]/, /четверг/, /пятниц/, /суббот/];
  const weekday = weekdays.findIndex(pattern => pattern.test(text));
  const relative = new Set(text.match(/(?<![а-я])(?:сегодня|(?:после)?завтра)(?![а-я])/g));
  if (weekdays.filter(pattern => pattern.test(text)).length > 1 || relative.size > 1) return { issue: 'ambiguous' };
  const relativeShift = relative.has('послезавтра') ? 2 : relative.has('завтра') ? 1 : 0;
  if (numericDate) { day = Number(numericDate[1]); month = Number(numericDate[2]) - 1; year = Number(numericDate[3] || year); }
  else if (isoDate) { year = Number(isoDate[1]); month = Number(isoDate[2]) - 1; day = Number(isoDate[3]); }
  else if (namedDate) { day = Number(namedDate[1]); month = months.indexOf(namedDate[2]); year = Number(namedDate[3] || year); }
  else if (relative.size) shift = relativeShift;
  else if (weekday >= 0) {
    shift = (weekday - base.getUTCDay() + 7) % 7;
    if (shift === 0 && /следующ/.test(text)) shift = 7;
  }
  const date = new Date(Date.UTC(year, month, day, hour, minute));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month || date.getUTCDate() !== day) return { issue: 'date' };
  const wallTime = date.getTime() + shift * DAY;
  // All calendar clues describe the local day, which may differ from UTC.
  if (weekday >= 0 && new Date(wallTime).getUTCDay() !== weekday) return { issue: 'date' };
  if (relative.size && Math.floor(wallTime / DAY) !== Math.floor(base.getTime() / DAY) + relativeShift) return { issue: 'date' };
  const offsets = zone?.name ? new Set([offsetAt(zone, wallTime - DAY), offsetAt(zone, wallTime + DAY)]) : [offset];
  const possible = [...offsets].filter(value => offsetAt(zone, wallTime - value * MINUTE) === value);
  if (possible.length !== 1) return { issue: 'zone' }; // clock skipped or repeated during a DST change
  const timestamp = wallTime - possible[0] * MINUTE;
  if (!Number.isFinite(timestamp) || timestamp <= now) return { issue: 'past' };
  return { timestamp, ...(zone ? { zone } : {}) };
}

const questions = {
  zone: 'Укажи часовой пояс числом, например «завтра в 10:00 UTC+7».',
  time: 'Когда напомнить? Укажи время, например «завтра в 12:00» или «через час».',
  date: 'На какую дату поставить напоминание? Укажи дату и время.',
  past: 'Это время уже прошло. На какую будущую дату и время напомнить?',
  subject: 'О чём напомнить? Напиши тему или ответь на нужное сообщение.',
  ambiguous: 'Уточни, о каком событии и когда напомнить: в сообщении несколько вариантов.',
  recurring: 'Пока могу поставить разовое напоминание. На какую дату и время?',
};

function clarification(reason = 'time') { return { kind: 'clarify', question: questions[reason] || questions.time }; }

function subjectFromRequest(text, quotes) {
  // Keep the actual request. A model paraphrase may have lost a negative
  // or changed a quantity. Strip each literal time quote only once.
  for (const quote of quotes) {
    const at = text.toLowerCase().indexOf(quote.toLowerCase());
    if (at >= 0) text = text.slice(0, at) + ' ' + text.slice(at + quote.length);
  }
  return text.replace(/\nУточнение пользователя:\s*/gi, ' ')
    .replace(/^\s*(?:сыч|sych)(?![а-яёa-z])/i, '')
    .replace(/(?<![а-яёa-z])(?:напомни|напоминай)(?:\s+мне)?(?![а-яёa-z])/i, ' ')
    .replace(/(?<![а-яёa-z])пожалуйста(?![а-яёa-z])/gi, ' ')
    .replace(/^[\s,.:;!?-]+|[\s,;]+$/g, '').replace(/^что\s+/i, '').replace(/\s+/g, ' ')
    .replace(/\s+([.,;!?])/g, '$1').trim();
}

function completeTimeQuote(source, quote) {
  if (typeof quote !== 'string' || !quote.trim()) return false;
  const fragment = quote.trim().toLowerCase();
  const at = source.toLowerCase().indexOf(fragment);
  if (at < 0) return false;
  const splitsToken = (a, b) => a && b && (/^\d\d$/.test(a + b) || /^\p{L}\p{L}$/u.test(a + b));
  return !splitsToken(source[at - 1], fragment[0])
    && !splitsToken(fragment.at(-1), source[at + fragment.length]);
}

const calendar = /(?<![а-я])(?:сегодня|(?:после)?завтра|понедельник|вторник|сред[ау]|четверг|пятниц[ау]|суббот[ау]|воскресенье)(?![а-я])|\b\d{1,2}[./]\d{1,2}(?:[./]\d{4})?\b|\b\d{4}-\d\d-\d\d\b|\b\d{1,2} (?:января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)(?: \d{4})?/g;

function clockParts(text) {
  // Keep the original positions but don't count a date or a UTC offset as a clock.
  const mask = value => ' '.repeat(value.length);
  const input = text.replace(calendar, mask).replace(/(?:utc|gmt)\s*[+-]\d{1,2}(?::\d\d)?/g, mask);
  return [...input.matchAll(/(?<![а-яa-z\d])(?:(?:в|к|на)\s+\d{1,2}(?::\d\d)?|\d{1,2}:\d\d|через(?=\s+(?:\d|полчаса|полтора|минут|час|день|сутки|недел)))(?![\d:]|[./]\d)/g)];
}

function notificationScope(full, quoted, fromRequest) {
  const clocks = clockParts(full);
  if (clocks.length < 2) return full;
  // Multiple clocks compete by default, even if a model returned only one.
  // A second time may describe the task, but cannot move the notification.
  if (!fromRequest || clocks.length !== 2) return null;
  const [first, second] = clocks;
  const extracted = clockParts(quoted);
  if (extracted.length !== 1 || extracted[0][0] !== first[0]) return null;
  const gap = full.slice(first.index + first[0].length, second.index).trim();
  // "в 10 напомни, что в 11 встреча" / "в 10 про встречу в 11".
  const subject = /^(?:(?:утра|вечера|дня|ночи)\s*)?(?:напомни(?: мне)?\s*)?[,:\s]*(?:что|про|о|об|обо)(?:\s+[^,;.!?]*)?$/.test(gap);
  // "в 10 купить билеты на 13:00": an action and its object, not another clause.
  const objectTime = second[0].startsWith('на ') && !/[,;.!?]/.test(gap)
    && /(?:^|\s)[а-я]+(?:ть|ти|чь)(?:ся)?\s+[а-я\d-]+(?:\s+[а-я\d-]+)*$/.test(gap);
  return subject || objectTime ? full.slice(0, second.index) : null;
}

function missingTimePart(source, expression, fromRequest) {
  const quoted = normalize(expression);
  const full = notificationScope(normalize(source), quoted, fromRequest);
  if (full === null) return 'ambiguous';
  // An unambiguous relative timer may be followed by a date belonging to
  // the subject, e.g. "через 10 минут купить билеты на 13:00".
  if (/^через /.test(quoted) && duration(quoted) && full.includes(quoted)) {
    const tail = full.slice(full.indexOf(quoted) + quoted.length).trimStart();
    return /^(?:и\s+)?(?:\d+\s*)?(?:минут|час|дня|дней|сутки|недел|полчаса|или |либо )/.test(tail) ? 'time' : null;
  }
  // Check the source, too: an extractor can omit a whole alternative, or
  // return two separate quotes without the "или" joining them.
  if (/(?<![а-я])(?:или|либо)\s+(?:в|к)\s+\d{1,2}(?!\d)/.test(full)
      || /(?<![а-я])(?:в|к|на)\s+\d{1,2}(?::\d\d)?(?:\s+(?:утра|вечера|дня|ночи|час(?:а|ов)?))?,?\s+(?:или|либо|и)\s+(?:(?:в|к|на)\s+)?\d{1,2}(?!\d)/.test(full)) {
    return 'ambiguous';
  }
  const clock = /\b\d{1,2}:\d{2}\b|(?<![а-я])(?:утра|вечера|вечером|ночи|после|через|около)(?![а-я])/g;
  for (const [pattern, issue] of [[calendar, 'date'], [clock, 'time']]) {
    const parts = new Set(quoted.match(pattern));
    if ((full.match(pattern) || []).some(part => !parts.has(part))) return issue;
  }
  const originalZone = readZone(source);
  const quotedZone = readZone(expression, true);
  if (originalZone?.issue || quotedZone?.issue || (originalZone
    && (originalZone.name !== quotedZone?.name || originalZone.offset !== quotedZone?.offset))) return 'zone';
  return null;
}

function resolveReminderDecision(parsed, { userText, contextText = '', contextDate, now = Date.now() }) {
  if (isRecallQuestion(userText)) return { kind: 'answer' };
  if (!parsed || !['answer_now', 'schedule', 'clarify', 'cancel'].includes(parsed.intent)) return { kind: 'error' };
  if (parsed.intent === 'answer_now') return { kind: 'answer' };
  if (parsed.intent === 'cancel') return { kind: 'cancel' };
  if (parsed.intent === 'clarify') return clarification(parsed.missing);
  if (/кажд|ежеднев|еженедел/i.test(userText)) return clarification('recurring');
  let source = parsed.timeSource === 'request' ? userText : parsed.timeSource === 'context' ? contextText : '';
  let quotes = parsed.timeQuotes;
  if (!source || !Array.isArray(quotes) || !quotes.length || quotes.some(q => !completeTimeQuote(source, q))) return clarification();
  const request = source.split('\nУточнение пользователя: ');
  if (parsed.timeSource === 'request' && request.length > 1) {
    // A reply selecting one of two explicit hours resolves the old choice.
    // Revalidate the literal quotes so an extraction of the rejected hour
    // cannot override the user's selection or pollute the reminder text.
    const choice = request[0].match(/(?<![а-я])(?:в|к)\s+(\d{1,2}(?::\d\d)?)\s+(?:или|либо)\s+(?:(?:в|к)\s+)?(\d{1,2}(?::\d\d)?)(?![\d:])/i);
    const selected = request[1].trim().match(/^(?:в|к)\s+(\d{1,2}(?::\d\d)?)$/i);
    if (request.length === 2 && choice && selected && choice.slice(1).includes(selected[1])) {
      source = request[0].replace(choice[0], selected[0]);
      if (quotes.some(q => !completeTimeQuote(source, q))) return clarification('ambiguous');
      userText = source;
    }
    const previous = readZone(request[0]);
    const latest = readZone(request.at(-1), true);
    if (previous?.issue && previous.literal && latest && !latest.issue) {
      // The requested numeric clarification supersedes the unsupported city.
      source = source.replace(previous.literal, '');
      userText = source;
      quotes = quotes.map(q => q.replace(previous.literal, '').trim()).filter(Boolean);
    }
  }
  const expression = quotes.join(' ');
  // Losing a day or timezone in extraction must not silently change the deadline.
  const missing = missingTimePart(source, expression, parsed.timeSource === 'request');
  if (missing) return clarification(missing);
  // For a bare reply request, retain the actual announcement, including its
  // details, instead of trusting a model to invent or shorten the subject.
  let reminderText = subjectFromRequest(userText, parsed.timeSource === 'request' ? quotes
    : typeof parsed.offsetQuote === 'string' && parsed.offsetQuote ? [parsed.offsetQuote] : []);
  if (!reminderText || /^(?:мне|об этом|про это|о н[её]м|о ней|напоминание)[.?!]*$/i.test(reminderText)) {
    if (!contextText.trim()) return clarification('subject');
    reminderText = contextText.trim();
  }
  // A bare reply to a post with several clock times needs disambiguation.
  if (parsed.timeSource === 'context') {
    const announcement = contextText.replace(/(?:utc|gmt)\s*[+-]\d{1,2}(?::\d{2})?/gi, '');
    if ((announcement.match(/\b\d{1,2}:\d{2}\b/g) || []).length > 1) return clarification('ambiguous');
  }
  const time = parseReminderTime(expression, { now, referenceDate: parsed.timeSource === 'context' ? (contextDate || now) : now });
  if (time.issue) return clarification(time.issue);
  let timestamp = time.timestamp;
  if (parsed.offsetQuote) {
    if (parsed.timeSource !== 'context' || typeof parsed.offsetQuote !== 'string' || !userText.toLowerCase().includes(parsed.offsetQuote.toLowerCase()) || !/^за\s/i.test(parsed.offsetQuote.trim())) return clarification();
    const offset = duration(parsed.offsetQuote);
    if (!offset) return clarification();
    timestamp -= offset;
  }
  if (timestamp <= now) return clarification('past');
  return { kind: 'schedule', targetTime: new Date(timestamp).toISOString(), reminderText,
    ...(time.zone ? { zone: time.zone } : {}) };
}

function reminderConfirmation(reminder) {
  const target = Date.parse(reminder.targetTime);
  const offset = offsetAt(reminder.zone, target);
  const when = new Date(target + offset * MINUTE).toLocaleString('ru-RU', {
    timeZone: 'UTC', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  const minutes = Math.abs(offset) % 60;
  const suffix = minutes ? ':' + String(minutes).padStart(2, '0') : '';
  const city = reminder.zone ? reminder.zone.label : 'Екатеринбург';
  const zone = 'UTC' + (offset < 0 ? '-' : '+') + Math.floor(Math.abs(offset) / 60) + suffix;
  return `⏰ Напомню ${when} (${city ? city + ', ' : ''}${zone}).\n${reminder.reminderText}`;
}

class PendingReminders {
  constructor({ now = Date.now, ttlMs = 30 * MINUTE } = {}) { this.entries = new Map(); this.now = now; this.ttlMs = ttlMs; }
  key(msg, threadId) { return JSON.stringify([msg.chat.id, msg.from.id, threadId ?? null, msg.business_connection_id || null]); }
  prune() { for (const [key, value] of this.entries) if (value.expires <= this.now()) this.entries.delete(key); }
  get(msg, threadId) {
    this.prune();
    const entry = this.entries.get(this.key(msg, threadId));
    return entry && entry.promptId === msg.reply_to_message?.message_id ? entry : null;
  }
  set(msg, threadId, promptId, request) {
    this.prune();
    if (promptId) this.entries.set(this.key(msg, threadId), { ...request, promptId, expires: this.now() + this.ttlMs });
  }
  clear(msg, threadId) { this.entries.delete(this.key(msg, threadId)); }
  forgetChat(chatId) {
    for (const key of this.entries.keys()) if (String(JSON.parse(key)[0]) === String(chatId)) this.entries.delete(key);
  }
  forgetUser(userId) {
    const target = String(userId);
    for (const [key, request] of this.entries) {
      if (String(JSON.parse(key)[1]) === target
        || (request.sourceUserId != null && String(request.sourceUserId) === target)) this.entries.delete(key);
    }
  }
}

module.exports = { parseReminderTime, resolveReminderDecision, reminderConfirmation, PendingReminders, isRecallQuestion };
