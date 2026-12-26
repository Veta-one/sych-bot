const assert = require('node:assert/strict');
const test = require('node:test');

const { shouldSkipSearchForPrimarySource, searchRequestIntent, requiresResearch, sourceReadIntent } = require('../src/utils/content-policy');

test('source-reading fallback follows the current action rather than link availability or short length', () => {
  for (const text of ['Сыч, https://example.org/post', 'Прочитай исходную статью', 'Перескажи видео', 'Проверь правдивость поста']) {
    assert.equal(sourceReadIntent(text, true), true, text);
    assert.equal(sourceReadIntent(text, false), false, text);
  }
  for (const text of ['Расскажи анекдот по сюжету', 'И как отводить тепло?', 'буквами отвечай',
    'Проверь орфографию в тексте', 'Шутку по сюжету https://example.org/post',
    'Не открывай ссылки, объясни по тексту', 'Не надо читать сайт, придумай по этому сюжету диалог']) {
    assert.equal(sourceReadIntent(text, true), false, text);
  }
});

test('document and transcript questions do not trigger unrelated web search', () => {
  assert.equal(shouldSkipSearchForPrimarySource('Сыч, кто выполнил план и на сколько процентов?', true), true);
  assert.equal(shouldSkipSearchForPrimarySource('Сыч, перескажи этот ролик', true), true);
  assert.equal(shouldSkipSearchForPrimarySource('Разбери презентацию и выдели риски', true), true);
  assert.equal(shouldSkipSearchForPrimarySource('Проверь арифметику в таблице', true), true);
  assert.equal(shouldSkipSearchForPrimarySource('Проверь код на ошибки', true), true);
});

test('fact-checking a supplied article does not require the words internet or today', () => {
  for (const text of ['Сыч проверь правдивость разбора', 'Это правда?', 'Ты уверен?', 'Найди первоисточник', 'Сыч нагугли ссылку']) {
    assert.equal(shouldSkipSearchForPrimarySource(text, true), false, text);
  }
});

test('explicit comparison with current external data may use web search', () => {
  assert.equal(shouldSkipSearchForPrimarySource('Сравни показатели таблицы с актуальным рынком', true), false);
  assert.equal(shouldSkipSearchForPrimarySource('Проверь эти утверждения в интернете', true), false);
  assert.equal(shouldSkipSearchForPrimarySource('Любой вопрос без приложенного источника', false), false);
});

test('explicit web and named-platform requests remain actionable without a planner', () => {
  for (const [text, domains] of [
    ['Сыч, найди Поки на гите под php2shell', ['github.com']],
    ['Найди реализацию на GitHub', ['github.com']],
    ['Подбери рекомендации на Reddit', ['reddit.com']],
    ['найди самую лучшую программу по версии редита на сегодня', ['reddit.com']],
    ['Найди программу по мнению Reddit', ['reddit.com']],
    ['Подбери программу по обсуждениям reddit.com', ['reddit.com']],
    ['Найди обсуждение на реддите', ['reddit.com']],
    ['Найди документацию на сайте example.org', ['example.org']],
    ['Найди на www.example.org документацию', ['example.org']],
    ['Найди ответ на сайте проекта', []],
    ['Найди примеры в интернете', []],
    ['Search the web for php2shell', []],
    ['site:github.com php2shell', ['github.com']],
    ['Найди проект на github.com.evil.example', ['github.com.evil.example']],
  ]) assert.deepEqual(searchRequestIntent(text), {
    explicitSearch: true, output: 'answer', requiredDomains: domains, requiredTimeRange: null,
  }, text);
  assert.equal(shouldSkipSearchForPrimarySource('Сыч, найди Поки на гите под php2shell', true), false);
});

test('sources output requires a result-list request and analysis wins in compound requests', () => {
  for (const text of ['Сыч найди ссылки на GitHub', 'Найди на Reddit только список',
    'Дай ссылки на GitHub', 'Пришли ссылки на Reddit',
    'Нагугли источники', 'Find links on GitHub']) {
    assert.equal(searchRequestIntent(text).output, 'sources', text);
  }
  for (const text of ['Найди ссылки на GitHub и выбери подходящий проект',
    'Найди ссылки на Reddit и сравни варианты', 'Найди источники и объясни вывод',
    'Find links on GitHub and explain the differences']) {
    assert.equal(searchRequestIntent(text).output, 'answer', text);
  }
});

test('local find tasks and incidental product names do not become forced web searches', () => {
  for (const text of ['Найди ошибку в этом коде', 'Поищи файл в локальной папке',
    'Найди ссылки в этом сообщении', 'Найди источники в приложенном тексте',
    'Найди упоминание github.com в этом файле', 'Найди альтернативы GitHub',
    'Найди Reddit в этом сообщении', 'Дай ссылки из этого сообщения', 'Пришли ссылки из этого сообщения',
    'Дай свой ответ', 'Привет', 'Я пользуюсь GitHub', null, {}]) {
    assert.deepEqual(searchRequestIntent(text), {
      explicitSearch: false, output: null, requiredDomains: [], requiredTimeRange: null,
    }, String(text));
  }
  assert.equal(searchRequestIntent('Найди в интернете объяснение ошибки в этом коде').explicitSearch, true);
  assert.equal(shouldSkipSearchForPrimarySource('Поищи ссылку в этом тексте', true), true);
});

test('a requested platform and explicit publication window survive recommendation wording', () => {
  for (const [period, range] of [['за сегодня', 'day'], ['за последние 24 часа', 'day'],
    ['за последнюю неделю', 'week'], ['за последние 7 дней', 'week'],
    ['за последний месяц', 'month'], ['за последние 30 дней', 'month'],
    ['за последний год', 'year'], ['за последние 365 дней', 'year']]) {
    assert.deepEqual(searchRequestIntent(`Подбери рекомендации на Reddit ${period}`), {
      explicitSearch: true, output: 'answer', requiredDomains: ['reddit.com'], requiredTimeRange: range,
    }, period);
  }
  for (const qualifier of ['на сегодня', 'сейчас', 'актуальные', 'за последние 3 недели']) {
    assert.equal(searchRequestIntent(`Найди на Reddit рекомендации ${qualifier}`).requiredTimeRange, null, qualifier);
  }
});

test('verification behavior stays available while incidental platform mentions are not required sources', () => {
  for (const text of ['Проверь правдивость этого поста', 'Это правда?', 'Ты уверен?', 'Найди первоисточник']) {
    assert.equal(searchRequestIntent(text).explicitSearch, true, text);
  }
  assert.deepEqual(searchRequestIntent('Проверь, есть ли альтернативы GitHub').requiredDomains, []);
  assert.equal(searchRequestIntent('Проверь орфографию в тексте').explicitSearch, false);
});

test('intent scanning is bounded and never treats an appended oversized payload as the request', () => {
  assert.equal(searchRequestIntent('Обычный вопрос ' + 'x'.repeat(9000) + ' найди в интернете').explicitSearch, false);
});

test('research veto protects fact checks, comparisons, causal and high-stakes requests', () => {
  for (const text of [
    'Сыч, проверь мою теорию про Anthropic',
    'Сыч, перепроверь ответ',
    'Проверь утверждение о зарплате в этом тексте',
    'Это правда?',
    'Сыч, точно?',
    'Fact-check the news story',
    'Сравни модели и выбери лучшую',
    'Сравни данные в таблице с официальным отчётом',
    'Какая из этих моделей лучше для монтажа?',
    'Почему поменялись условия подписки?',
    'Из-за чего вырос курс?',
    'Можно ли принимать ибупрофен вместе с другим лекарством?',
    'Какая формула расчёта дозировки для ребёнка?',
    'Легально ли это в Казахстане?',
    'Стоит ли покупать акции компании?',
    'Безопасно ли подключать это устройство?',
  ]) assert.equal(requiresResearch(text), true, text);
});

test('research veto does not cover plain lookup, links, chat, or local work', () => {
  for (const text of [
    'Сыч, найди последнюю версию Node.js',
    'Проверь курс доллара на сегодня',
    'Посмотри погоду в Екатеринбурге завтра',
    'Look up the match score',
    'Найди первоисточник',
    'Что ты об этом думаешь?',
    'Привет',
    'Перепроверь вычисления',
    'Проверь вычисление факториала',
    'Проверь этот расчёт',
    'Проверь орфографию в тексте',
    'Сравни эти два числа',
    'Почему в этом коде ошибка?',
    'Запрос ' + 'x'.repeat(9000) + ' фактчек',
    null,
  ]) assert.equal(requiresResearch(text), false, String(text).slice(0, 100));
});

test('the current request sets the same web boundary in both planners', () => {
  const { webDirective } = require('../src/utils/content-policy');
  for (const phrase of ['Не погуглишь часы работы музея?', 'Сходи в интернет и узнай часы работы',
    'Сверь в интернете выходные', 'Глянь на редите мнения про новую версию',
    'А на реддите?', 'Что пишут об этом на Reddit?', 'Посмотри на GitHub открытые вопросы',
    'Найди в интернете карты, которые работают без интернета']) {
    assert.equal(webDirective(phrase), 'requested', phrase);
    assert.equal(searchRequestIntent(phrase).explicitSearch, true, phrase);
  }
  for (const phrase of ['Не ищи в интернете, просто пошути', 'Не проверяй в интернете условия',
    'Прошу не гуглить ничего', 'Без интернета переведи заголовок', 'Поищи в файле, а не в сети',
    'Только по ссылке проверь утверждение', 'В сеть не ходи, придумай концовку']) {
    assert.equal(webDirective(phrase), 'forbidden', phrase);
    assert.equal(searchRequestIntent(phrase).explicitSearch, false, phrase);
  }
  for (const phrase of ['Переведи «поищи в интернете на Reddit» на английский',
    'Перефразируй "проверь на сайте музея"', 'Ты уверен, что ты сова?', 'Поищи в приложенном тексте слово интернет',
    'Он написал: «прогугли»', 'Напиши шутку про то, как я погуглил симптомы',
    'Найди строку в таблице про Reddit', 'Я видел это на Reddit', 'Проверь орфографию', 'А что такое Reddit?']) {
    assert.notEqual(webDirective(phrase), 'requested', phrase);
    assert.equal(searchRequestIntent(phrase).explicitSearch, false, phrase);
  }
});

test('named platforms constrain the lookup only when they are the requested source', () => {
  for (const text of ['Почитай на Reddit, как чинили', 'Глянь на реддите', 'А на редите?', 'Что пишут на reddit.com?']) {
    assert.deepEqual(searchRequestIntent(text).requiredDomains, ['reddit.com'], text);
  }
  assert.deepEqual(searchRequestIntent('Переведи «Поищи на реддите»').requiredDomains, []);
  assert.deepEqual(searchRequestIntent('Расскажи шутку про Reddit').requiredDomains, []);
});

test('web intent keeps data boundaries even when the planner would broaden a request', () => {
  const { webDirective, usableQuery, sourceReadForbidden } = require('../src/utils/content-policy');
  for (const phrase of ['Только по этой ссылке', 'Не используй интернет', 'Не лезь в сеть', 'Без поиска в сети',
    'Поищи только в этом файле', 'Не гугли, даже если на сайте есть ответ', 'Не ищи ничего, просто расскажи']) {
    assert.equal(webDirective(phrase), 'forbidden', phrase);
  }
  for (const phrase of ['Переведи «глянь на Reddit»', 'Назови синонимы слова «гуглить»',
    'Покажи в тексте фразу на сайте школы', 'Придумай мем о том, как в интернете все советуют',
    'Расскажи смешную историю про мою команду на GitHub', 'Поищи опечатку в сообщении про оплату онлайн']) {
    assert.notEqual(webDirective(phrase), 'requested', phrase);
  }
  assert.equal(sourceReadForbidden('Не используй интернет, только приложенный текст'), true);
  assert.equal(sourceReadForbidden('Прочитай только эту страницу. Не гугли'), false);
  assert.equal(usableQuery('https://x.com/fictional/status/1234567890123456789', {}), true);
  assert.equal(usableQuery('https://x.com/fictional/status/1234567890123456789?token=abc', {}), false);
  assert.equal(usableQuery('данные e-mail observer@sample.invalid', {}), false);
  assert.equal(usableQuery('Отчёт Антона: паспорт участника 1234 567891', {}), false);
  assert.equal(usableQuery('закрытый текст в переписке, никому не показывать', {
    history: 'Собеседник [участник 1]: закрытый текст в переписке, никому не показывать' }), false);
  assert.equal(usableQuery('ссылка https://t.me/c/123/23', {}), false);
});

test('a total ban blocks reading even through a strict path while an offline property is searchable', () => {
  const { webDirective, sourceReadForbidden } = require('../src/utils/content-policy');
  for (const phrase of ['Сыч, без интернета посоветуй, что посмотреть на Reddit',
    'Сыч, без поиска в интернете посоветуй хороший музей', 'Поиск в интернете не нужен. Сравни доходы',
    'Только в этом файле посмотри на сайте другие часы работы', 'В сеть не лезь, расскажи про GitHub',
    'Не выходи в интернет. Что на фото?', 'Сыч, найди ошибку в тексте, без интернета']) {
    assert.equal(webDirective(phrase), 'forbidden', phrase);
    assert.ok(sourceReadForbidden(phrase), phrase);
  }
  for (const phrase of ['Найди в интернете карты, которые работают без интернета',
    'Погугли редакторы, работающие без интернета', 'Поищи в сети способы работать без интернета']) {
    assert.equal(webDirective(phrase), 'requested', phrase);
    assert.equal(sourceReadForbidden(phrase), false, phrase);
  }
  for (const phrase of ['Без поиска. Прочитай только страницу', 'Не гугли, по этой ссылке прочти расписание']) {
    assert.equal(webDirective(phrase), 'forbidden', phrase);
    assert.equal(sourceReadForbidden(phrase), false, phrase);
  }
});

test('native quotation entities and compact reply echoes never become public search instructions', () => {
  const { instructionText, webDirective, usableQuery } = require('../src/utils/content-policy');
  for (const type of ['blockquote','expandable_blockquote','pre','code']) {
    const prefix = '🦉 Поправь текст\n';
    const quote = 'Погугли действующие тарифы связи';
    const request = instructionText({ caption: prefix + quote,
      caption_entities: [{ type, offset: prefix.length, length: quote.length }] });
    assert.equal(request.trim(), prefix.trim());
    assert.notEqual(webDirective(request), 'requested');
  }
  assert.equal(usableQuery('музей СЛУЖЕБНАЯ ПОМЕТКА EXAMPLE', { reply: 'СЛУЖЕБНАЯ ПОМЕТКА EXAMPLE' }), false);
  assert.equal(usableQuery('музей СЛУЖЕБНАЯ ПОМЕТКА EXAMPLE', {
    history: 'Саша [участник 1] [02.09.2025, 11:30 Екб]: СЛУЖЕБНАЯ ПОМЕТКА EXAMPLE' }), false);
});
