const botIdentities = new WeakMap();

// Telegram usernames are case-insensitive. Resolve the actual bot identity so
// another installation (or a renamed bot) does not accept Siitch_bot's commands.
async function matchingUsername(bot, name) {
  if (!botIdentities.has(bot)) {
    const identity = Promise.resolve().then(() => bot.getMe());
    botIdentities.set(bot, identity);
    identity.catch(() => botIdentities.delete(bot));
  }

  const me = await botIdentities.get(bot);
  return me.username && name.toLowerCase() === me.username.toLowerCase() ? me.username : null;
}

async function resolveAddressedCommand(bot, text) {
  const match = String(text).trimStart().match(/^\/([a-z0-9_]+)@([a-z0-9_]+)(?=\s|$)/i);
  const username = match && await matchingUsername(bot, match[2]);
  if (!username) return null;

  return { name: `/${match[1].toLowerCase()}`, username };
}

// Match the entire request, not substrings in a quote, a date or an unrelated
// verb ("скинь ссылку", "прикинь"). Leave the original wording for dialogue.
function specialRequest(text, { mention = false } = {}) {
  const request = String(text).trim()
    .replace(mention ? /^@\w+[\s,!:.]+/ : /^(?:сыч|sych)[\s,!:.]+/iu, '')
    .replace(/^пожалуйста[\s,!]+/iu, '').replace(/[,\s]+пожалуйста[.!?\s]*$/iu, '')
    .replace(/\s+/g,' ').trim();
  const plain = request.replace(/[?!. ]+$/u,'');
  if (/^(?:кто я|расскажи (?:про меня|обо мне)|что ты знаешь обо мне|мо[её] досье|мой профиль)(?: кратко| коротко| в двух словах)?$/iu.test(plain)) {
    return { kind: 'self' };
  }
  const topic = request.match(/^этот чат про ([^?!.;\n]+)[.!]?$/iu);
  if (topic && !/(?:,\s*|\sи\s+)(?:но|а|что|как|скажи|помоги|дай|подскажи|ответь|расскажи|подкинь|посоветуй|покажи|найди|объясни|предложи|давай)(?:\s|$)/iu.test(topic[1])) {
    return { kind: 'topic', description: topic[1].trim().slice(0, 1000) };
  }
  const about = plain.match(/^(?:расскажи про|кто так(?:ой|ая)|мнение о|поясни за) (.+)$/iu);
  if (about) return { kind: 'about', name: about[1].trim() };
  const flips = plain.match(/^(?:(?:под)?(?:кинь|брось) )?монет(?:к[уа]|у)(?: (один|два|три|[1-9]|10) раз(?:а)?)?$/iu);
  if (flips) {
    const count = { один: 1, два: 2, три: 3 }[flips[1]?.toLowerCase()] || Number(flips[1] || 1);
    return { kind: 'coin', count };
  }
  const range = plain.match(/^(?:(?:выбери|назови|загадай|дай) )?(?:(?:случайное|рандомное) )?(?:число|рандом) (?:от )?(\d{1,9})(?:\s*[-–]\s*| до )(\d{1,9})$/iu);
  if (range && Number(range[1]) <= Number(range[2])) return { kind: 'number', min:Number(range[1]), max:Number(range[2]) };
  // Keep the familiar "кто из нас покупает пиццу?" game. Requests for facts,
  // past statements or evidence must never pick a person at random.
  if (/^(?:кто|(?:кто|кого) из нас(?: .*)?|выбери (?:кого-нибудь|случайного участника)(?: из нас)?)$/iu.test(plain)
    && !/[?!.;]|(?:^|\s)(?:вчера|раньше|уже|где|почему|когда|сколько|знает|помнит|жив[её]т|родился|работает|учится|искал|ищет|пишет|говорит|предлагает|присылал|прислал|найди|проверь|был[аио]?|[а-яё]{2,}(?:ал|ил|ял|ел|нул)[аои]?)(?:\s|,|$)/iu.test(plain)) {
    return { kind: 'person' };
  }
  return null;
}

module.exports = { resolveAddressedCommand, matchingUsername, specialRequest };
