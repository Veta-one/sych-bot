function isHighStakes(message) {
  const text = String(message || '').slice(0, 8000).toLowerCase();
  return [
    /дозировк|побочн.{0,6} эффект|сколько.{0,25}таблет|(?:можно ли|как|когда)\s+(?:мне\s+)?(?:принимать|лечить|отменить при[её]м)|\b(?:dosage|side effects|drug interactions)\b/,
    /законно ли|легально ли|имею ли (?:я )?право|штрафуют ли|(?:могу ли|как).{0,22}(?:расторгнуть договор|оспорить штраф)|\b(?:is it legal|legal advice)\b/,
    /куда вложить деньги|(?:стоит ли|посоветуй|порекомендуй).{0,45}(?:акци|облигаци|крипт|биткоин|инвестиц|кредит|ипотек)|\b(?:investment advice|should i invest)\b/,
    /безопасно ли|как безопасно|рискованно ли|\bis it safe\b/,
  ].some(pattern => pattern.test(text));
}

function isVerificationRequest(message) {
  const text = String(message || '');
  if (/проверь.{0,40}(?:орфограф|граммат|пунктуац|арифметик|вычислен|расч[её]т|формул|код|тесты)/i.test(text)
    && !/интернет|в сети|первоисточник|правдив|актуальн|достовер/i.test(text)) return false;
  return /(?:проверь|перепроверь|проверить|правдив|достовер|фактчек|факт.?чек|это правда|правда ли|ты уверен|точно\?|откуда (?:ты )?(?:это|взял|инф)|подтверди|доказательств|первоисточник|нагугли|загугли|найди.{0,35}(?:ссылк|источник)|поищи|погугли|fact.?check|verify|are you sure)/i.test(text);
}

// This vetoes a one-source lookup. It does not decide whether to search.
function requiresResearch(message) {
  const text = typeof message === 'string' ? message.slice(0, 8000).toLowerCase() : '';
  const factCheck = /факт[ -]?чек|это правда|правда ли|не фейк ли|ты уверен|откуда (?:ты )?(?:это|взял|инф)|^(?:сыч[, ]+)?точно\?\s*$|\bfact[ -]?check\b|\bare you sure\b/.test(text)
    || /(?:проверь|проверить|подтверди|сверь).{0,45}(?:правдив|достовер|тезис|теори|гипотез|новост|утверждени|(?:факт(?:ы|ов)?|пост(?:а)?)(?!\p{L}))/u.test(text);
  if (factCheck) return true;

  if (isHighStakes(text)) return true;

  const local = /орфограф|граммат|пунктуац|арифметик|вычислен|формул|в (?:этом |приложенном )?(?:коде|файле|тексте|таблице)|(?:этот|мой) расч[её]т|эти (?:два |три )?числа|\b(?:my math|this code|the attached file)\b/.test(text);
  const external = /в интернете|в сети|первоисточник|(?:по|с) официальн|с актуальн|\b(?:online|on the web|official source)\b/.test(text);
  if (local && !external) return false;

  return [
    /перепроверь|(?:проверь|проверить|подтверди|сверь).{0,45}(?:свой ответ|мой ответ|это в интернет)|\b(?:verify|recheck)\b.{0,40}\b(?:claim|story|article|your answer)\b/,
    /сравни|сопоставь|чем отлича|разниц[аыу] между|(?:что|кто|какой|какая|какие)\s+[^.!?\n]{0,55}лучше|выбери.{0,25}(?:лучши|подходящ)|\b(?:compare|which is better|difference between)\b/,
    /(?<![\p{L}])почему(?![-\p{L}])|отчего|из-за чего|по какой причине|в ч[её]м причин|\b(?:why|what caused)\b/u,
  ].some(pattern => pattern.test(text));
}

function hasSourceConstraint(message) {
  const text = typeof message === 'string' ? message.slice(0, 8000) : '';
  return /(?:по (?:данным|сведениям|котировкам|версии|информации)|согласно|на сайте|according to|as reported by)\s+\S|курс[^.!?\n]{0,30}\s(?:ЦБ(?: РФ)?|Банка России)(?!\p{L})/iu.test(text);
}

// Only the present instruction can opt into a public lookup. Discard quoted
// speech, code, Telegram quotations and the contents of URLs before matching.
function withoutQuotes(text) {
  // Preserve Telegram's UTF-16 offsets for links outside the quoted ranges.
  const blank = part => ' '.repeat(part.length);
  return text.replace(/^[ \t]*>.*$/gm, blank).replace(/\x60{3}[\s\S]*?\x60{3}|\x60[^\x60\n]*\x60|«[^»]*»|“[^”]*”|„[^“]*“|"[^"]*"|'[^'\n]*'/g, blank);
}

function requestText(message) {
  return typeof message !== 'string' ? '' : withoutQuotes(message.slice(0, 8000).toLowerCase())
    .replace(/https?:\/\/([^/?#\s]+)[^\s]*/g, '$1').replace(/\s+/g, ' ').trim();
}

// Entity offsets are UTF-16 indices, as in Telegram. Preserve offsets for
// subsequent matching, and keep the original message separately as data.
function instructionText(msg) {
  const hasText = typeof msg?.text === 'string' && msg.text.length > 0;
  let text = hasText ? msg.text : String(msg?.caption || '');
  const entities = hasText ? msg?.entities : msg?.caption_entities;
  if (!Array.isArray(entities)) return text;
  for (const { type, offset, length } of entities.slice(0, 256).filter(Boolean)) {
    if (!['blockquote', 'expandable_blockquote', 'pre', 'code'].includes(type)) continue;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length)
      || length <= 0 || offset >= text.length) continue;
    const end = Math.min(offset + length, text.length);
    text = text.slice(0, offset) + ' '.repeat(end - offset) + text.slice(end);
  }
  return text;
}

// No network at all, as distinct from opening one supplied page without
// searching the web. "Maps that work offline" describes the object.
function networkForbidden(text) {
  // A ban on using the network still governs later clauses in the same request.
  if (/(?:не (?:надо |нужно |стоит |следует )?(?:(?:использ(?:уй|овать)|подключ(?:ай|ать)) (?:интернет|сеть)|(?:искать|ищи|смотр(?:еть|и)|провер(?:ять|яй)) в (?:интернете|сети))|(?:интернет|сеть) не (?:используй|подключай)|не (?:ходи|лезь|выходи|заглядывай) в (?:сеть|интернет)|в (?:сеть|интернет) не (?:ходи|лезь|выходи)|\bno web\b)/u.test(text)) return true;
  if (/только (?:в|по|из|на) (?:(?:этом|этих|этой|этому|этим|этого|приложенном|присланному|моему|данному) )?(?:файл|текст|документ|таблиц|скрин|переписк|заголов|сообщени|вложени|фото)/u.test(text)) return true;
  if (/(?:поиск в (?:интернете|сети) не (?:нужен|нужно|надо)|без (?:выхода в интернет|поиска в (?:интернете|сети)))/u.test(text)) return true;
  const instruction = text.replace(/(?:работа\p{L}*|доступн\p{L}*|запуска\p{L}*|функционир\p{L}*|использовать|проигрыва\p{L}*|играть|читать|смотреть|ездить|пользоваться|слушать) (?:и )?без интернета/gu, ' ');
  return /(?<!\p{L})без интернета(?!\p{L})/u.test(instruction);
}

function sourceReadForbidden(message) {
  const text = requestText(message);
  return networkForbidden(text)
    || /(?<!\p{L})не\s+(?:(?:надо|нужно|стоит|хочу)\s+)?(?:открыва\p{L}*|открыть|чита\p{L}*|читать|переходи\p{L}*|переходить|заходи\p{L}*|скачива\p{L}*|загружа\p{L}*)/u.test(text)
    || /без (?:перехода|открытия) (?:по )?ссыл/u.test(text);
}

function namedLocations(text) {
  const domains = [];
  const locations = /(?:^|[\s,(])(?:на|в|с|по(?:\s+(?:версии|мнению|обсуждениям))?|on|in|from)\s+(?:(?:сайте|сайта|платформе)\s+)?((?:[a-z0-9-]{1,63}\.){1,6}[a-z]{2,63}|github|гитхаб[еа]?|гит[еа]|reddit|редд?ит[еа]?)(?![а-яёa-z0-9-]|\.[а-яёa-z0-9-])|(?:^|\s)site:((?:[a-z0-9-]{1,63}\.){1,6}[a-z]{2,63})(?![a-z0-9-]|\.[a-z0-9-])/g;
  let siteQuery = false;
  for (const match of text.matchAll(locations)) {
    siteQuery ||= Boolean(match[2]);
    const name = match[1] || match[2];
    const domain = /^(?:github|гит)/.test(name) && !name.includes('.') ? 'github.com'
      : /^(?:reddit|редд?ит)/.test(name) && !name.includes('.') ? 'reddit.com' : name.replace(/^www\./, '');
    if (domain.length <= 253 && domain.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))
      && !domains.includes(domain)) domains.push(domain);
  }
  return { domains, siteQuery };
}

function webDirective(message) {
  const text = requestText(message);
  const { domains, siteQuery } = namedLocations(text);
  const web = /(?:в (?:интернет[еа]?|сети|вебе|поиске|гугле|яндексе)|по (?:сети|интернету)|на сайте|онлайн|\b(?:web|online|internet)\b)/u;
  const local = /(?:в|на|по|из) (?:\p{L}+ ){0,2}(?:текст|файл|документ|код|письм|таблиц|переписк|чат|истори|сообщени|скрин|фото|картинк|вложени|статье|странице|папке|диске)/u;
  if (networkForbidden(text) || /(?:не ищи ничего|не в (?:интернете|сети)|только (?:по|из|с) (?:этому |этой |данному |присланному |этим |этого )?(?:странице|ссылк[еи]|пост[ау]|видео|материал[ау])|\bwithout searching\b)/u.test(text)) return 'forbidden';
  if (/(?<!\p{L})без (?:поиска|гугла)/u.test(text)) return 'forbidden';
  const action = /(?<!\p{L})(?:(?:по|за|на|про)?гугл(?:и(?:те|ть|шь|м)?|ь|ани|ануть)|поищ(?:и(?:те)?|ешь|ем)|поискать|найди(?:те)?|найдёшь|отыщи|ищи(?:те)?|(?:по)?смотр(?:и(?:те)?|еть|ишь)|глян(?:ь|ьте|уть|ешь)|(?:пере)?провер(?:ь(?:те)?|ить|ишь|яй(?:те)?)|свер(?:ь(?:те)?|ить)|заглян(?:и|уть)|сходи|зайди|почитай|подбери|посоветуй|порекомендуй|покажи|пришли|дай|сравни|search|find|recommend|look up)(?!\p{L})/gu;
  let requested = false;
  for (const match of text.matchAll(action)) {
    const before = text.slice(0, match.index);
    const after = text.slice(match.index + match[0].length);
    const google = match[0].includes('гугл');
    const external = web.test(text) || domains.length > 0;
    const negated = /(?<!\p{L})(?:не(?:\s+(?:надо|нужно|стоит|вздумай|просил|хочу|ничего)){0,2}|запрещаю|do not|don't)\s*$/u.test(before);
    const polite = /(?:ишь|ешь|ёшь)$/u.test(match[0]) || /^\s+ли(?!\p{L})/u.test(after);
    if ((google || external || /^(?:по)?ищ/u.test(match[0])) && ((negated && !polite)
      || /^\s+не (?:надо|нужно|стоит)/u.test(after))) return 'forbidden';
    if (/(?<!\p{L})(?:как|умеешь|учись|слово|фраз[ау]|переведи|научись|зачем|я|сказал[аи]?|написал[аи]?|просил[аи]?|google)\s+$/u.test(before)) continue;
    if (!google && local.test(after) && !/^\s+(?:в (?:интернет|сети)|по интернету|на сайте)/u.test(after)) continue;
    if (!google && !external && (!/^поищ/u.test(match[0]) || /(?:абзац|строчк|фрагмент|опечатк)/u.test(after))) continue;
    requested = true;
  }
  // An offline property of the object ("maps that work offline") isn't a ban.
  if (requested) return 'requested';
  // Named platform follow-ups can omit the search verb.
  if (siteQuery || (domains.length && !local.test(text) &&
    /^(?:(?:сыч|сов[аы]|sych)[, ]+)?(?:ну )?(?:а )?(?:на|в) [^ ]+[?!. ]*$|(?:что|как|где|когда|кто|каки[ех])[^.!?]{0,65}(?:пишут|говорят|советуют|обсуждают|ответили|нашли|думают|отзывы)|(?:есть ли|что там|а что) на /u.test(text))) return 'requested';
  return 'auto';
}

// A stale built-in answer to these questions cannot resolve a present version,
// feature change or live price. Local transformations still take precedence.
function changingFact(message) {
  const text = requestText(message);
  if (/(?:переведи|пошути|придумай|перефразируй|объясни фразу|сформулируй|исправь текст|посчитай|в (?:этом |моём )?(?:тексте|файле|таблице|чате)|на (?:фото|скрине))/u.test(text)) return false;
  const change = /(?:выпилил[аи]?|убрал[аи]?|удалил[аи]?|вернул[аи]?|отключил[аи]?|переименовал[аи]?|перестал[аи]? поддерживать|ещ[её] (?:работает|доступн|поддержива)|уже (?:работает|доступн|поддержива))/.test(text);
  const product = /(?:функци|команд[ауые]|параметр|модел[ьи]|версии|версия|поддержк|тариф|подписк|обновлени|релиз|клиент|приложени|редактор|[a-z]{2,}|--[\w-]+)/.test(text);
  return (change && product && /(?:\?| же(?!\p{L})|разве|правда|[а-яё] ли )/u.test(text))
    || /(?:сколько (?:сейчас |теперь |сегодня )стоит|какая (?:сейчас |сегодня )цена|(?:свежая|актуальная|последняя) версия |(?:вышла|вышел) ли (?:уже )?(?:новая версия|релиз))/u.test(text);
}

// Public queries must be topics, never transcripts, account details or a
// serialized prompt. Shared by planning, conditional repair and follow-ups.
function usableQuery(query, context = {}) {
  if (typeof query !== 'string' || !query.trim() || query.length > 500 || /[\u0000-\u001f]/u.test(query)) return false;
  const normalized = value => String(value || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  const q = normalized(query);
  if (/(?:код|пароль|пин|otp|pin|passcode)\D{0,16}\d{4,8}(?!\d)/iu.test(q)) return false;
  if (q === normalized(context.request) || /(?:^|\s)(?:user|assistant|system):|"(?:request|history|reply)"\s*:|участник[а-я]*\s*#?\s*\d+/iu.test(q)) return false;
  // A public post ID is not a phone number. Only exempt the complete,
  // parameter-free permalink, not arbitrary numbers elsewhere in a query.
  const numbers = q.replace(/(?:^|\s)https:\/\/(?:www\.)?(?:x|twitter)\.com\/\w+\/status\/\d{1,22}(?=\s|$)/gu, ' ');
  if (/(?:\d[\s()+-]*){10,}/u.test(numbers)) return false;
  if (/@[\w.-]+|(?:api[_ -]?key|token|password|пароль)\s*[:=]|https?:\/\/\S+\?|(?:^|\s)(?:sk-[\w-]{15,}|bearer\s+\S+)|(?:t\.me|telegram\.me)\/(?:\+|joinchat|c\/\d+)|(?:паспорт|снилс|инн)\D{0,10}\d/iu.test(q)) return false;
  if (/^(?:(?:сыч|sych)[, ]+)?(?:(?:за|по|про)?гугли|поищи|посмотри|найди)(?: в интернете)?[.?! ]*$/u.test(q)) return false;
  return ![context.reply, context.quote, context.source, context.history, context.material, context.embedded,
    context.priorSearch?.question].some(value =>
    String(value || '').split('\n').some(line => {
    const source = normalized(line.replace(/^(?:(?:user|assistant|сыч)|[^\n]{1,80}\[участник \d+\])(?: \[[^\]\n]*\])*:\s*/iu, ''));
    const quote = source.replace(/^[\s«"'“”]+|[\s»"'“”.,?!]+$/gu, '');
    if (!quote || !q.includes(quote)) return false;
    if (/(?:личн|служебн|пометк|секрет|парол)/u.test(quote)) return true;
    return quote.length >= 16 && quote.split(' ').length >= 2 && (quote.length >= 32 || q !== quote);
  }));
}

// Last resort for an explicit, self-contained command when the classic planner
// fails. Extract only the public subject after the verb. Never append other turns.
function commandTopic(request) {
  const text = String(request || '').trim();
  if (text.length > 240 || /[\n"'«»“”\x60@:=<>]|достоверност|подготовь|отч[её]т|сопоставь|проверь правдивость/iu.test(text)) return null;
  const command = /^(?:(?:сыч|сова|sych)[, !]+)?(?:(?:а |ты |не |сам |ну |пожалуйста,? )*)(?:(?:по|за|на|про)?гугл(?:и(?:те|ть|шь)?|ь|ани)|поищ(?:и(?:те)?|ешь)|найди(?:те)?|ищи|посмотри|глянь|проверь|сверь|сходи|пришли|покажи|find|search|look up)\s+/iu;
  if (!command.test(text)) return null;
  const topic = text.replace(command, '')
    .replace(/^(?:(?:в (?:интернет[еа]?|сети|гугле)|по интернету|на сайте|the web for|пожалуйста|мне|и узнай|узнай|ссылк[уи] на|фотографи[юи]|фото)[, ]+)+/iu, '')
    .replace(/(?:^|\s+)(?:на|в|on) (?:github|редд?ит[еа]?|reddit|гит(?:хаб)?[еа]?)(?!\p{L})/giu, ' ')
    .replace(/[?!., ]+$/u, '').trim();
  if (topic.length < 3 || topic === text || !/^[\p{L}\d +.,%/()#-]+$/u.test(topic)) return null;
  if (/(?<!\p{L})(?:моя?|мой|мне|мо[еёий]|меня|наш\p{L}*|его|ему|е[её]|это\p{L}*|тот|такое|там|тут|личн\p{L}*|чат\p{L}*|пост[ау]?|переписк\p{L}*|правдивость|ссылк\p{L}*|паспорт\p{L}*|ключ\p{L}*|номер\p{L}*|адрес\p{L}*|телефон\p{L}*|парол\p{L}*|token|password|код|данные|в интернете|в сети)(?!\p{L})/iu.test(topic)) return null;
  return usableQuery(topic, { request }) ? topic : null;
}

function searchRequestIntent(userMessage) {
  const text = requestText(userMessage);
  const empty = { explicitSearch: false, output: null, requiredDomains: [], requiredTimeRange: null };
  const directive = webDirective(text);
  if (directive === 'forbidden') return empty;
  const { domains, siteQuery } = namedLocations(text);
  const explicitLocation = directive === 'requested';
  const local = /(?:в|из|по)\s+(?:(?:этом|этой|этих|моем|моём|моей|приложенном|прикрепленном|локальной|локальном)\s+)?(?:коде|тексте|сообщении|документе|файле|папке|каталоге|диалоге|таблице|переписке)|на\s+(?:(?:моём|моем)\s+)?(?:диске|компьютере)/.test(text);
  if (local && /найди|найти|поищи|отыщи|ищи|find|search/.test(text) && !explicitLocation && !siteQuery) return empty;

  const wantsSources = /(?:найди|найти|нагугли|загугли|поищи|дай|покажи|пришли|find).{0,60}(?:ссылк|источник|links|sources)|(?:только|просто|лишь)\s+(?:список|ссылк|источник|результат)|\bonly\s+(?:links|sources|list)\b/.test(text);
  const wantsAnswer = /выбери|выбрать|сравни|сопостав|объясни|объяснить|разбери|проанализируй|оцени|почему|что лучше|\b(?:compare|explain|choose|analy[sz]e)\b/.test(text);
  const windows = [
    ['day', /за\s+сегодня|(?:последние|прошедшие)\s+(?:сутки|24\s+часа)|за\s+(?:последний\s+)?день|\bpast\s+(?:day|24\s+hours)\b/],
    ['week', /за\s+(?:(?:последнюю|прошедшую|эту)\s+)?неделю|(?:последние|последних)\s+7\s+дней|\bpast\s+(?:week|7\s+days)\b/],
    ['month', /за\s+(?:(?:последний|прошедший|этот)\s+)?месяц|(?:последние|последних)\s+30\s+дней|\bpast\s+(?:month|30\s+days)\b/],
    ['year', /за\s+(?:(?:последний|прошедший|этот)\s+)?год|(?:последние|последних)\s+365\s+дней|\bpast\s+(?:year|365\s+days)\b/],
  ].filter(([, pattern]) => pattern.test(text));
  const requiredTimeRange = windows.length === 1 ? windows[0][0] : null;
  const check = isVerificationRequest(text) && !/(?:ты уверен,? (?:что|будто) ты |переведи|шутк|анекдот|перефразируй|исправь (?:текст|фразу)|[а-яё]+ (?:сказал|написал|просил) |(?:учусь|как) гуглить)/u.test(text);
  if (!explicitLocation && !siteQuery && !check && !changingFact(text)) {
    return { ...empty, requiredDomains: domains, requiredTimeRange };
  }
  return { explicitSearch: true, output: wantsSources && !wantsAnswer ? 'sources' : 'answer',
    requiredDomains: domains, requiredTimeRange };
}

function shouldSkipSearchForPrimarySource(message, hasPrimarySource) {
  if (!hasPrimarySource) return false;

  const text = requestText(message);
  if (webDirective(text) === 'forbidden') return true;
  const explicitlyNeedsExternalData = searchRequestIntent(text).explicitSearch || [
    /(?:поищи|найди|проверь|сверь|дополни).{0,50}(?:в интернете|в сети|поиск|актуальн|сегодня|сейчас|новост|рынк)/,
    /(?:сравни|сопоставь).{0,50}(?:рынок|актуальн|интернет|сеть|сегодня|сейчас|новост)/,
    /(?:internet|web search|latest|current news|market data)/,
  ].some(pattern => pattern.test(text));

  return !explicitlyNeedsExternalData;
}

// A conservative compatibility hint when the semantic plan has no sourceUse.
// The current request is authoritative; quoted posts/history are never scanned.
function sourceReadIntent(message, hasLinks) {
  if (!hasLinks) return false;
  if (sourceReadForbidden(message)) return false;
  const text = String(message || '').slice(0, 8000);
  if (/прочит|почита|изуч|откро|откры|перескаж|резюм|суммари|глянь|посмотри|разбер|проанализир|сопостав|сравн|\b(?:read|summari[sz]e|open|review|compare)\b/iu.test(text)) return true;
  if (/провер|подтверди|\b(?:verify|check)\b/iu.test(text) && isVerificationRequest(text)) return true;
  if (!/https?:\/\//i.test(text)) return false;
  return !text.replace(/https?:\/\/\S+/gi, '').replace(/(?<![а-яёa-z])(?:сыч|sych)(?![а-яёa-z])/gi, '').replace(/[\s,.:;!?]+/g, '');
}

module.exports = {
  isHighStakes,
  webDirective,
  instructionText,
  withoutQuotes,
  sourceReadForbidden,
  changingFact,
  usableQuery,
  commandTopic,
  sourceReadIntent,
  shouldSkipSearchForPrimarySource,
  isVerificationRequest,
  searchRequestIntent,
  requiresResearch,
  hasSourceConstraint,
};
