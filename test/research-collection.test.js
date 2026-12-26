const test = require('node:test');
const assert = require('node:assert/strict');
const { research, pageExcerpt, writerExcerpt, renderFoundSources, citedSources, exactPostUrls, postKey,
  evidenceContext, answerAuditPrompt, normalizeSources, renderSourceOptions } = require('../src/services/research');

const link = 'https://show.example.org/schedule';
const fact = 'Касса планетария закрывается в 18:47.';
const query = 'касса планетария расписание';
const brief = { action: 'search', output: 'brief', needsSearch: true, requireWeb: true, searchQuery: query };
const full = { ...brief, action: 'verify', output: 'answer' };
const page = { url: link, title: 'Планетарий', content: fact, rawContent: fact };
const accepted = { sufficient: true, addressesQuestion: true,
  claims: [{ sourceId: 'S1', status: 'supported', claim: fact, quote: fact }] };
const collect = fields => research({ question: 'Поищи часы работы кассы', plan: brief, collectOnly: true,
  search: async () => [page], read: async () => null, ...fields });

function insertAt(offset, sentence, filler = 'Раздел. ') {
  const original = filler.repeat(Math.ceil(6000 / filler.length)).slice(0, 6000);
  return original.slice(0, offset) + sentence + original.slice(offset + sentence.length);
}

test('facts matching all or one request term reach both writer sizes in all 60 positions', () => {
  for (const [needle, terms] of [[fact, 'касса планетария закрывается'], ['Касса открыта до 18:47.', 'билеты касса сегодня']]) {
    for (const limit of [2100, 850]) {
      const missing = [];
      for (let offset = 0; offset < 6000; offset += 100) {
        const original = insertAt(offset, needle);
        const excerpt = pageExcerpt(original, terms, limit);
        assert.ok(excerpt.text.length <= limit);
        assert.ok(excerpt.text.startsWith(original.slice(0, 80)));
        assert.ok(excerpt.text.endsWith(original.slice(-80)));
        if (!excerpt.text.includes(needle)) missing.push(offset);
      }
      assert.deepEqual(missing, [], 'lost matches at limit ' + limit);
    }
  }
});

test('a provider excerpt locates a fact even in repetitive pages or a paraphrased query', async () => {
  for (const [content, filler] of [['Начало сеанса в 18:47.', 'Программа. Встречи. '],
    [fact, 'Планетарий. Касса. Расписание. ']]) {
    const result = await collect({ search: async () => [{ ...page, content, rawContent: insertAt(3100, content, filler) }] });
    const [source] = result.sources;
    assert.equal(source.snippet, content);
    for (const limit of [2100, 850]) {
      const data = writerExcerpt(source, query, limit);
      assert.ok(data.text.includes(content), 'the page itself retains the matching passage');
      assert.ok(data.text.length + (data.snippet || '').length <= limit);
    }
  }
});

test('separate snippets do not enter quoted page text or override a short complete page', async () => {
  const separate = 'Перед выходными касса закрывается раньше.';
  const result = await collect({ search: async () => [{ ...page, content: separate,
    rawContent: insertAt(3500, fact) + 'дополнение '.repeat(400) }] });
  for (const limit of [2100, 850]) {
    const packet = writerExcerpt(result.sources[0], query, limit);
    assert.ok(packet.text.includes(fact));
    assert.ok(!packet.text.includes(separate));
    assert.equal(packet.snippet, separate);
    assert.ok(packet.text.length + packet.snippet.length <= limit);
  }
  const short = writerExcerpt({ level: 'page', pageText: fact, snippet: separate }, query, 850);
  assert.equal(short.text, fact);
  assert.ok(!short.snippet);
  const strict = await research({ question: query, plan: full, search: async () => [{ ...page, content: separate }],
    read: async () => fact, review: async () => ({ ...accepted, claims: [{ ...accepted.claims[0], quote: separate }] }) });
  assert.equal(strict.claims.length, 0);
});

test('a restrictive source request cannot be broadened by a generated follow-up', async () => {
  for (const flags of [{ needsSearch: false }, { localOnly: true }, { web: 'forbidden' }, { action: 'read' }]) {
    let count = 0;
    const result = await research({ question: 'Только по этой странице', plan: { ...full, ...flags },
      suppliedUrls: [link], read: async () => fact, search: async () => { count++; return []; },
      review: async () => ({ ...accepted, sufficient: false, followUpQuery: 'elsewhere' }) });
    assert.equal(count, 0);
    assert.equal(result.searchAttempted, false);
    assert.equal(result.searchOutcome, 'not_started');
    assert.equal(result.hasMaterial, true);
    assert.equal(result.hasSearchMaterial, false);
  }
});

test('a rejected follow-up cannot override a safe original query or trigger a second search', async () => {
  const sent = [];
  await research({ question: query, plan: full, allowFollowUp: value => value !== 'private follow-up',
    search: async q => { sent.push(q); return [page]; }, read: async () => fact,
    review: async () => ({ ...accepted, sufficient: false, followUpQuery: 'private follow-up' }) });
  assert.deepEqual(sent, [query]);
});

test('an empty search, a provider outage, a timeout and a link without text are different outcomes', async () => {
  for (const [search, outcome, hasMaterial] of [
    [async () => [], 'empty', false],
    [async () => { throw Error('private payload'); }, 'failed', false],
    [async () => { throw Object.assign(Error('private payload'), { code: 'ETIMEDOUT' }); }, 'timeout', false],
    [async () => [{ url: link, title: 'Афиша' }], 'success', false],
    [async () => [{ url: link, content: fact }], 'success', true],
    [async () => [page], 'success', true],
  ]) {
    const result = await collect({ search });
    assert.equal(result.searchAttempted, true);
    assert.equal(result.searchOutcome, outcome);
    assert.equal(result.hasMaterial, hasMaterial);
    assert.equal(result.hasSearchMaterial, hasMaterial);
    assert.ok(Number.isFinite(result.searchDurationMs) && result.searchDurationMs >= 0);
    assert.doesNotMatch(JSON.stringify(result), /private payload/);
    assert.equal(result.reviewAttempts, 0);
  }
});

test('explicit search starts even when reading the supplied page takes all available time', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  for (const collectOnly of [true, false]) {
    const start = Date.now(), calls = [];
    const result = await research({ question: query, collectOnly, plan: collectOnly ? brief : full,
      budgetMs: 12000, suppliedUrls: ['https://event.example.org/notice'],
      read: async () => { t.mock.timers.setTime(start + 12000); throw Object.assign(Error('timeout'), { code: 'ETIMEDOUT' }); },
      search: async () => { calls.push(Date.now()); return [page]; }, review: async () => accepted });
    assert.deepEqual(calls, [start]);
    assert.equal(result.searchAttempted, true);
    assert.equal(result.searchOutcome, 'success');
    assert.equal(result.hasSearchMaterial, true);
    assert.ok(result.sources.some(row => row.pageText === fact));
    assert.ok(Date.now() - start <= 12000);
  }
});

test('one absolute deadline bounds slow searches and prevents late calls', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  let calls = 0, options;
  const search = async (_, opts) => { calls++; options = opts; return new Promise(() => {}); };
  const work = collect({ search, budgetMs: 12000, deadlineMs: 2500 });
  await new Promise(setImmediate);
  assert.equal(options.timeoutMs, 1500);
  t.mock.timers.tick(1500);
  const result = await work;
  assert.equal(result.searchOutcome, 'timeout');
  assert.equal(result.searchDurationMs, 1500);
  assert.ok(options.signal.aborted);
  const late = await collect({ search, deadlineMs: 2500 });
  assert.equal(late.searchOutcome, 'not_started');
  assert.equal(calls, 1);
});

test('a provider page repairs a failed supplied read, keeping its ID, original URL and coverage', async () => {
  const supplied = link + '?utm_source=original';
  const result = await collect({ suppliedUrls: [supplied], read: async () => null });
  assert.equal(result.sources.length, 1);
  assert.equal(result.sources[0].pageText, fact);
  assert.equal(result.sources[0].id, 'S1');
  assert.equal(result.sources[0].url, supplied);
  assert.equal(result.requestedSources[0].status, 'read');
  assert.equal(result.foundSources[0].readStatus, 'read');
  assert.equal(result.hasSearchMaterial, true);
  const snippet = await collect({ suppliedUrls: [link], search: async () => [{ url: link, content: fact }] });
  assert.equal(snippet.sources[0].level, 'snippet');
  assert.equal(snippet.sources[0].snippet, fact);
  assert.equal(snippet.requestedSources[0].status, 'unavailable');
});

test('tracking copies do not exhaust read slots, meaningful parameters and original destinations survive', async () => {
  const tracked = ['utm_medium=a', 'utm_source=b', 'utm_campaign=c'].map(q => 'https://news.example.org/post?' + q);
  const variants = [link + '?day=1', link + '?day=2'];
  const all = [...tracked, ...variants];
  assert.deepEqual(normalizeSources(all.map(url => ({ url }))).map(v => v.url), [tracked[0], ...variants]);
  const reads = [];
  const result = await research({ question: query, plan: full, search: async () => all.map(url => ({ url })),
    read: async url => { reads.push(url); return url === variants[0] ? fact : 'Спектакль состоится.'; },
    review: async () => ({ ...accepted, claims: [{ ...accepted.claims[0], sourceId: 'S2' }] }) });
  assert.deepEqual(reads, [tracked[0], ...variants]);
  assert.equal(result.claims[0].url, variants[0]);
});

test('the explicit publication period excludes stale and future pages and their pictures, not unknown dates', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-26T13:00:00Z') });
  const result = await collect({ plan: { ...brief, requiredTimeRange: 'week', requiredDomains: ['show.example.org'], includeImages: true },
    search: async () => ['2000-01-01', '2026-12-27', '2026-12-23', null].map((publishedDate, index) =>
      ({ ...page, url: link + index, publishedDate, images: ['https://cdn.example.org/' + index] }))
      .concat({ ...page, url: 'https://outside.example.org/foreign', publishedDate: '2026-12-23' }) });
  assert.deepEqual(result.foundSources.map(row => row.url), [link + 2, link + 3]);
  assert.equal(result.foundSources[0].publishedAt, '2026-12-23');
  assert.equal(result.sources[1].periodUnverified, true);
  assert.deepEqual(result.images.map(image => image.url), ['https://cdn.example.org/2', 'https://cdn.example.org/3']);
  assert.match(renderFoundSources(result), /2026-12-23/);
  assert.match(renderFoundSources(result), /дата публикации/);
});

test('a concrete quotation cannot be taken from a different post by the same author', async () => {
  const target = 'https://example.org/author/status/222';
  const other = 'https://example.org/author/status/111';
  const question = 'Какая точная цитата в публикации ' + target + ' от 26 декабря?';
  let reviews = 0;
  const result = await research({ question, plan: { ...full, searchQuery: target },
    search: async () => [{ ...page, url: other }], read: async () => fact,
    review: async () => { reviews++; return accepted; } });
  assert.equal(reviews, 0);
  assert.deepEqual(result.targetUrls, [target]);
  assert.equal(result.sufficient, false);
  assert.equal(result.claims.length, 0);
  assert.equal(result.hasMaterial, false);
  assert.ok(!renderFoundSources(result).includes(other));
  assert.deepEqual(exactPostUrls('Что изменилось в городе после этой новости? ' + target), []);
  const current = 'https://t.me/observatory/270';
  const next = await collect({ question: JSON.stringify({ request: 'Переведи текст поста ' + current, reply: question }),
    suppliedUrls: [current, target], read: async url => url === current ? fact : 'старый текст' });
  assert.deepEqual(next.targetUrls, [current]);
  assert.deepEqual(next.sources.map(item => item.url), [current]);
});

test('one clock and publication metadata reach both checks and the writer, only cited materials reach the list', async () => {
  const stamp = 'сб, 26.12.2026, 18:25 (UTC+5)';
  const published = '2026-12-24';
  const other = 'https://cafe.example.org/menu';
  let prompt;
  const result = await research({ question: 'Когда сеанс сегодня?', asOf: stamp, plan: full,
    search: async () => [{ ...page, publishedDate: published }, { url: other, title: 'Кафе' }],
    read: async url => url === link ? fact : null, review: async input => { prompt = input; return accepted; } });
  for (const text of [prompt, evidenceContext(result), answerAuditPrompt(fact, result)]) {
    assert.ok(text.includes(stamp));
    assert.ok(text.includes(published));
  }
  assert.deepEqual(citedSources(result, fact).map(s => s.url), [link]);
  assert.deepEqual(citedSources(result, fact, ['invented']).map(s => s.url), []);
});

test('an inherited post is a quotation target, never a constraint for news or mixed external checks', async () => {
  const post = 'https://x.com/museum/status/123456';
  const reply = 'Вчера обещали новый показ. ' + post;
  const ask = request => JSON.stringify({ request, reply });
  assert.deepEqual(exactPostUrls(ask('Сыч, переведи этот пост дословно')), [post]);
  assert.deepEqual(exactPostUrls(ask('Процитируй эту новость')), [post]);
  assert.deepEqual(exactPostUrls(ask('Переведи цитату из этой новости')), [post]);
  assert.deepEqual(exactPostUrls(ask('Прочитай пост и найди последние новости об этом')), []);
  assert.deepEqual(exactPostUrls(ask('Что написал автор и что ответили другие издания?')), []);
  assert.deepEqual(exactPostUrls(ask('Проверь, правда ли это, найди новости')), []);
  assert.deepEqual(exactPostUrls(ask('Переведи цитату и проверь по независимым источникам')), []);
  assert.deepEqual(exactPostUrls(ask('А что написано в этом тексте? https://example.org/article')), []);
  const alias = 'https://twitter.com/museum/status/123456';
  const result = await collect({ question: ask('Какая там точная цитата?'), suppliedUrls: [post],
    search: async () => [{ ...page, url: alias }, { ...page, url: alias + '7' }] });
  assert.deepEqual(result.sources.map(s => s.url), [post]);
  assert.equal(result.requestedSources[0].status, 'read');
  assert.equal(result.sources[0].pageText, fact);
});

test('only the current post is read, and a different post by the same author cannot replace its own text', async () => {
  const post = 'https://x.com/museum/status/123456';
  const old = 'https://x.com/museum/status/123455';
  const read = [];
  const result = await collect({ question: JSON.stringify({ request: 'Переведи текст поста ' + post, reply: 'Старая афиша ' + old }),
    suppliedUrls: [old, post], read: async url => { read.push(url); return fact; },
    search: async () => [{ url: old, content: 'Касса закрывается в 17:00.' }] });
  assert.deepEqual(read, [post]);
  assert.deepEqual(result.sources.map(s => s.pageText), [fact]);
  assert.equal(result.hasMaterial, true);
  assert.equal(result.hasSearchMaterial, false);
  assert.equal(result.searchOutcome, 'empty');
  assert.equal(postKey(post), postKey('https://twitter.com/museum/status/123456'));
  assert.notEqual(postKey('https://t.me/c/1122/222?comment=32'), postKey('https://t.me/c/1122/222?comment=31'));
});

test('a snippet about the right post can be reported but never proves its exact text', async () => {
  const post = 'https://x.com/museum/status/123456';
  const result = await research({ question: 'Что написал автор? Дай точную цитату ' + post, plan: full,
    search: async () => [{ url: post, content: fact }], read: async () => null, review: async () => accepted });
  assert.equal(result.claims[0].status, 'reported');
  assert.equal(result.sufficient, false);
  assert.ok(result.gaps.some(gap => gap.includes('цитат')));
});

test('aliases of the same requested post share one result and never defeat the requested domain', async () => {
  const post = 'https://x.com/museum/status/123456';
  const alias = 'https://twitter.com/museum/status/123456';
  const question = 'Дай точную цитату этой публикации ' + post;
  const search = async () => [{ url: alias, content: fact }, { ...page, url: post }];
  const both = await collect({ question, search });
  assert.deepEqual(both.sources.map(s => s.url), [alias]);
  assert.equal(both.sources[0].pageText, fact);
  const strict = await collect({ question, search, plan: { ...brief, requiredDomains: ['x.com'] } });
  assert.deepEqual(strict.sources.map(s => s.url), [post]);
});

test('an explicit period marks undated supplied pages until the same text receives a provider date', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-26T13:00:00Z') });
  const options = { suppliedUrls: [link], read: async () => fact, plan: { ...brief, requiredTimeRange: 'week' } };
  const unknown = await collect({ ...options, search: async () => [] });
  assert.equal(unknown.sources[0].periodUnverified, true);
  assert.match(renderFoundSources(unknown), /дата публикации/);
  const dated = await collect({ ...options, search: async () => [{ ...page, publishedDate: '2026-12-24' }] });
  assert.equal(dated.sources[0].publishedAt, '2026-12-24');
  assert.ok(!dated.sources[0].periodUnverified);
});

test('same-day requests use the local date, rolling windows still admit a late publication yesterday', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-26T20:20:00Z') }); // 01:20 UTC+5 on the 27th
  const get = request => collect({ question: JSON.stringify({ request, history: 'Старая просьба за сегодня' }),
    plan: { ...brief, requiredTimeRange: 'day' }, search: async () =>
      ['2026-12-26T18:55:00Z', '2026-12-26T19:05:00Z', '2026-12-27', '2000-01-01T04:05:06']
        .map((publishedDate, index) => ({ ...page, publishedDate, url: link + index })) });
  const calendar = await get('Дай публикации за сегодня');
  assert.deepEqual(calendar.sources.map(s => s.url), [link + 1, link + 2]);
  const rolling = await get('Дай публикации за последние сутки');
  assert.deepEqual(rolling.sources.map(s => s.url), [link + 0, link + 1, link + 2]);
});

test('a citation in the final text narrows a larger pool of tentative claims', () => {
  const urls = [link, link + '/archives'];
  const result = { foundSources: urls.map((url, n) => ({ id: 'S' + n, url, readStatus: 'read' })),
    claims: urls.map((url, n) => ({ sourceId: 'S' + n, url })) };
  const text = 'См. [рассказ об истории](https://show.example.org/schedule/archives).';
  assert.deepEqual(citedSources(result, text).map(s => s.url), [urls[1]]);
  assert.deepEqual(citedSources(result, fact).map(s => s.url), urls);
});

test('provider dates enrich a duplicate supplied page without another read or replacing the destination', async () => {
  let reads = 0;
  const publishedDate = '2026-12-24';
  const result = await collect({ suppliedUrls: [link], read: async () => { reads++; return fact; },
    search: async () => [{ ...page, publishedDate, url: link + '?utm_source=social' }] });
  assert.equal(reads, 1);
  assert.equal(result.sources[0].url, link);
  assert.equal(result.sources[0].publishedAt, publishedDate);
  assert.equal(result.hasSearchMaterial, true);
});

function optionSources() {
  return { foundSources: [
    { id: 'S1', url: 'https://t.me/observatory/15', title: 'Время сеансов', publishedAt: '2026-12-24' },
    { id: 'S2', url: 'https://t.me/observatory/16', title: 'Программа выходных', periodUnverified: true },
    { id: 'S3', url: 'https://t.me/observatory/16?utm_source=feed', title: 'Дубликат' },
    { id: 'S4', url: link, title: 'Касса планетария', snippet: 'Сырой непроверенный текст.' },
    { id: 'S5', url: 'https://show.example.org/visit', title: 'Как добраться' },
  ] };
}

test('visible options preserve the requested order, actual URLs, dates and different posts on one host', () => {
  const options = [{ id: 'S2', note: 'Здесь программа на выходные.', url: 'https://outside.example.org/bogus' },
    { id: 'S99', note: 'Придуманное.' }, { id: 'S3', note: 'Дубликат.' },
    { id: 'S1', note: 'Тут указано время сеансов.' }];
  const output = renderSourceOptions(optionSources(), { options });
  assert.match(output, /^1\. \[Программа выходных · t\.me\]\(https:\/\/t\.me\/observatory\/16\)/);
  assert.match(output, /дата публикации не подтверждена/);
  assert.match(output, /Здесь программа на выходные\.[\s\S]*2\. \[Время сеансов · t\.me\]\(https:\/\/t\.me\/observatory\/15\)[\s\S]*2026-12-24[\s\S]*Тут указано время сеансов\./);
  assert.doesNotMatch(output, /S\d|<details|outside|utm_|Дубликат|Придуманное|Касса/);
  assert.equal((output.match(/https:/g) || []).length, 2);
  assert.doesNotMatch(renderSourceOptions(optionSources(), { options, limit: 1 }), /сеансов/);
});

test('missing or unusable suggestions fall back to new titles and domains without copying provider prose', () => {
  for (const options of [undefined, [], null, 'S1', [{ id: 'S999', note: 'Неверный ID.' }]]) {
    const output = renderSourceOptions(optionSources(), { options, previousUrls: ['https://t.me/observatory/15?utm_source=chat'] });
    assert.match(output, /Программа выходных[\s\S]*Касса планетария · show\.example\.org[\s\S]*Как добраться/);
    assert.doesNotMatch(output, /Неверный|Дубликат|Время сеансов|Сырой|<details|Проверено/);
    assert.equal((output.match(/https:/g) || []).length, 3);
  }
  assert.equal(renderSourceOptions(optionSources(), { limit: 0 }), '');
});

test('unread user links, out-of-scope pages, unsafe destinations and service IDs are ineligible even by explicit ID', () => {
  const foundSources = [{ id: 'I1' }, { id: 'S0' }, { id: 'S1', readStatus: 'out_of_scope' },
    { id: 'S2', supplied: true, readStatus: 'unavailable' }, { id: 'S3', supplied: true, readStatus: 'unread' },
    { id: 'S4', readStatus: 'limit' }, { id: 'S5', url: 'http://localhost/private' },
    { id: 'S6', url: 'https://name:password@outside.example.org/' }]
    .map(item => ({ title: 'Не показывать', url: link, ...item }));
  const options = foundSources.map(({ id }) => ({ id, note: 'Не должно быть видно.' }));
  assert.equal(renderSourceOptions({ foundSources }, { options }), '');
  assert.equal(renderSourceOptions({ foundSources }), '');
  const source = { id: 'S7', title: 'Исходная страница', url: link, supplied: true, readStatus: 'read' };
  assert.match(renderSourceOptions({ foundSources: [...foundSources, source] }), /Исходная страница/);
});

test('a valid choice keeps its exact address even when the optional explanation is missing or unsafe', () => {
  for (const note of [undefined, '', null, {}, 'Подмена https://outside.example.org']) {
    const output = renderSourceOptions(optionSources(), { options: [{ id: 'S2', note }] });
    assert.match(output, /Программа выходных · t\.me\]\(https:\/\/t\.me\/observatory\/16\)/);
    assert.doesNotMatch(output, /Касса|сеансов|Подмена|outside|undefined/);
    assert.equal((output.match(/https:/g) || []).length, 1);
  }
});

test('titles and model notes cannot introduce links, Telegram markup or internal IDs', () => {
  const result = optionSources();
  result.foundSources[0].title = '[Подделка](https://bad.example.org) <img src="fake">';
  for (const note of ['См. https://bad.example.org', 'См. чужой.рф', 'Пиши @baddomain', 'Проверь [S27].',
    '<a href="tg://user?id=4">Подмена</a>', '[Подмена](invalid)', 'Открой bad.example.org',
    'См. &lt;script&gt;', 'Открой **жирную** ссылку']) {
    const output = renderSourceOptions(result, { options: [{ id: 'S1', note }] });
    assert.doesNotMatch(output, /Подделка|Подмена|Открой|bad|чужой|S27|img|tg:|script|[<>]/);
    assert.match(output, /https:\/\/t\.me\/observatory\/15/);
  }
});

test('ordinary title separators and dated results with an uncertain publication period stay informative', () => {
  const foundSources = [{ id: 'S1', url: link, title: 'Планетарий | Входные билеты',
    publishedAt: '2026-12-24', periodUnverified: true }];
  const output = renderSourceOptions({ foundSources });
  assert.match(output, /Планетарий.*Входные билеты · show\.example\.org/);
  assert.match(output, /2026-12-24.*период не подтверждён/);
});

test('ordinary Telegram Markdown and plain-text retries both retain provider links', async () => {
  const box = { exports: {} };
  const sent = [];
  require('node:vm').runInNewContext(require('node:fs').readFileSync(require.resolve('../src/utils/rich'), 'utf8'), {
    module: box, console: { error() {} },
    require: name => name === 'axios' ? { post: async () => { throw new Error('Unsupported rich format'); } }
      : name === '../config' ? { telegramToken: 'test' } : name === './quotes' ? require('../src/utils/quotes') : {},
  });
  const result = optionSources();
  const markdown = renderSourceOptions(result);
  const delivery = await box.exports.sendRich({ sendMessage: async (_, text, opts) => {
    sent.push({ text, mode: opts.parse_mode });
    if (opts.parse_mode) throw new Error('Rejected Markdown');
    return { message_id: 1 };
  } }, 1, { markdown });
  assert.equal(delivery.mode, 'fallback');
  assert.deepEqual(sent.map(row => row.mode), ['Markdown', undefined]);
  for (const { text } of sent) for (const index of [0, 1, 3]) assert.ok(text.includes(result.foundSources[index].url));
});

test('the excerpt budget preserves literal unicode and separate context without splitting surrogate pairs', () => {
  const text = '🦉 '.repeat(400) + fact + ' 🌘'.repeat(500);
  for (const limit of [0, 1, 16, 100, 175, 850, 2100]) {
    const { text: part } = pageExcerpt(text, query, limit);
    assert.ok(part.length <= limit);
    assert.equal(Buffer.from(part).toString(), part);
    for (const literal of part.split('\n[...пропуск...]\n')) assert.ok(text.includes(literal));
    if (limit >= 850) assert.ok(part.includes(fact));
  }
});
