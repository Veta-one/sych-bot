function publicUrl(value) {
  try {
    if (typeof value !== 'string' || value.length > 2048) return null;
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    // Only public DNS names; never ask the extraction provider to read local services.
    if (!url.hostname.includes('.') || /(?:^|\.)(?:localhost|local|internal|test|invalid)$/.test(url.hostname)
      || /^[\d.]+$/.test(url.hostname) || url.hostname.includes(':')) return null;
    url.hash = '';
    return url.href.length <= 2048 ? url.href : null;
  } catch { return null; }
}

function requiredDomainList(value) {
  return [...new Set((Array.isArray(value) ? value : []).flatMap(domain => {
    if (typeof domain !== 'string') return [];
    const normalized = domain.trim().toLowerCase();
    const url = publicUrl(`https://${normalized}/`);
    return url && new URL(url).hostname === normalized ? [normalized] : [];
  }))];
}

function requestedUrls(message) {
  const urls = new Set();
  const add = value => { const url = publicUrl(value); if (url) urls.add(url); };
  for (const text of [message?.text, message?.sourceContext?.text || message?.replyText]) {
    for (const match of String(text || '').matchAll(/https?:\/\/[^\s<>"'\u0000-\u001f]+/gi)) {
      let value = match[0].replace(/[.,;!]+$/, '');
      for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']]) {
        while (value.endsWith(close) && value.split(close).length > value.split(open).length) value = value.slice(0, -1);
      }
      add(value);
    }
  }
  for (const value of (Array.isArray(message?.sourceContext?.urls) ? message.sourceContext.urls : [])) add(value);
  return [...urls];
}

// Compare copies without analytics noise, but keep the first original URL in
// citations, page reads and the supplied-link coverage record.
function sourceKey(url) {
  const clean = new URL(url);
  for (const key of [...clean.searchParams.keys()]) {
    if (/^(?:utm_[a-z0-9_]+|gclid|fbclid|yclid|msclkid|igshid)$/i.test(key)) clean.searchParams.delete(key);
  }
  return clean.href;
}

// Never infer identity from author, date, titles or a substring of the URL.
function postKey(url) {
  if (!publicUrl(url)) return '';
  const { hostname, pathname, searchParams } = new URL(url);
  const host = hostname.replace(/^(?:www|mobile|m)\./, '');
  const path = pathname.replace(/\/+$/, '');
  let match;
  if (['twitter.com', 'x.com'].includes(host) && (match = path.match(/^\/(?:\w+|i\/web)\/status\/(\d+)(?:\/(?:photo|video)\/\d+)?$/i))) return 'x:' + match[1];
  if (['t.me', 'telegram.me'].includes(host) && (match = path.match(/^\/(?:s\/)?(\w+|c\/\d+)\/(?:\d+\/)?(\d+)$/i))) {
    return 'tg:' + match[1].toLowerCase() + ':' + match[2] + ':' + (searchParams.get('comment') || '');
  }
  if (host === 'reddit.com' && (match = path.match(/^\/(?:r\/[\w-]+\/)?comments\/([a-z0-9]+)(?:\/[^/]+)?$/i))) return 'reddit:' + match[1].toLowerCase();
  if (host === 'redd.it' && /^\/[a-z0-9]+$/i.test(path)) return 'reddit:' + path.slice(1).toLowerCase();
  if (/\/(?:status|posts?|wall)\/\d+$/i.test(path) || /\/wall-?\d+_\d+$/i.test(path)) return host + path;
  return '';
}

function questionParts(question) {
  if (typeof question === 'string') {
    try { question = JSON.parse(question); } catch { return { request: question }; }
  }
  if (!question || typeof question !== 'object') return { request: String(question || '') };
  return { request: String(question.request || question.text || ''), reply: String(question.reply || '') };
}

function exactPostUrls(question, suppliedUrls = []) {
  const { request, reply } = questionParts(question);
  const current = requestedUrls({ text: request });
  const inherited = suppliedUrls.length ? suppliedUrls.map(publicUrl).filter(Boolean) : requestedUrls({ text: reply });
  const targets = (current.length ? current : inherited).filter(postKey);
  if (!targets.length) return [];
  const task = request.replace(/https?:\/\/\S+/gi, ' ');
  const quote = /цитат|процитир|дословн|что (?:именно )?(?:там |он |она |автор )?(?:напис|сказа)|текст (?:этой |этого )?(?:публикац|поста|твита)|\b(?:verbatim|quote|exact wording)\b/iu.test(task);
  const read = /прочит|перевед|перескаж|о ч[её]м (?:этот |эт[ао] )?(?:пост|твит|публикац)|\b(?:translate|summari[sz]e)\b/iu.test(task);
  const external = /независим|други\p{L}* (?:источник|сайт|публикац|издани|СМИ)|что изменил|что (?:стало|сейчас)|правда ли|(?:поищи|найди|проверь|последние|свежие|другие) новост|\b(?:other sources|latest news|fact[- ]check)\b/iu.test(task);
  if (external || (!quote && (!read || /в интернет|провер[ьи]/iu.test(task)))) return [];
  // A new address supersedes inherited links. If a follow-up is ambiguous,
  // don't silently choose just one of several different posts.
  if (!current.length && targets.length > 1 && !/все|оба|кажд/iu.test(task)) return [];
  return [...new Set(targets)];
}

const PERIOD_DAYS = { day: 1, week: 7, month: 30, year: 365 };
const DAY_MS = 86400000;

// Date-only values have no observation hour. Compare them by calendar day,
// timestamps by elapsed time. The bot's display clock is Yekaterinburg (UTC+5).
function publicationScope(publishedAt, period, now, todayOnly = false) {
  if (!Object.hasOwn(PERIOD_DAYS, period)) return 'any';
  if (!publishedAt || typeof publishedAt !== 'string') return 'unknown';
  const date = publishedAt.trim();
  const ms = Date.parse(date);
  if (!Number.isFinite(ms)) return 'unknown';
  const days = PERIOD_DAYS[period];
  const localDay = value => Math.floor((value + 5 * 3600000) / DAY_MS);
  if (/^\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?)?$/.test(date)) {
    const day = Date.parse(date.slice(0, 10) + 'T00:00:00Z');
    if (new Date(day).toISOString().slice(0, 10) !== date.slice(0, 10)) return 'unknown';
    const ageDays = localDay(now) - day / DAY_MS;
    if (ageDays < 0 || ageDays > days || (todayOnly && ageDays)) return 'outside';
    return ageDays === days ? 'unknown' : 'inside';
  }
  if (!/(?:Z|GMT|UTC|[+-]\d\d:?\d\d)$/i.test(date)) return 'unknown';
  if (todayOnly && localDay(now) !== localDay(ms)) return 'outside';
  return now >= ms && now - ms <= days * DAY_MS ? 'inside' : 'outside';
}

module.exports = { publicUrl, requiredDomainList, requestedUrls, sourceKey, postKey, questionParts, exactPostUrls, publicationScope };
