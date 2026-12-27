const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

function harness(extraDependencies = {}, runtime = {}) {
  const calls = [];
  const notifications = [];
  const config = { geminiKeys: [], searchProvider: 'tavily', mainModel: 'writer', logicModel: 'planner', maxOutputTokens: 1000 };
  const promptsModule = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/core/prompts.js'), 'utf8'), { module: promptsModule, require: () => config });
  const dependencies = {
    '../utils/private-context': require('../src/utils/private-context'),
    '../utils/profile-evidence': require('../src/utils/profile-evidence'),
    './group-chat': require('../src/services/group-chat'),
    './quick-data': { quickData: async () => '' }, '../utils/research-sources': require('../src/utils/research-sources'),
    '@google/generative-ai': {}, '../config': config, '../core/prompts': promptsModule.exports,
    axios: {}, openai: {}, '@tavily/core': {},
    './storage': { initGoogleStats() {}, resetStatsIfNeeded: () => false, incrementStat() {}, incrementGoogleStat() {} },
    '../utils/rich': { sendRich: async (...args) => { notifications.push(args); } }, './youtube': { isYouTubeUrl: () => false }, './youtube-gemini': {},
    '../utils/content-policy': require('../src/utils/content-policy'), './research': require('../src/services/research'),
    '../utils/async': require('../src/utils/async'), '../utils/voice': {}, '../utils/reminders': {},
  };
  const box = { exports: {} };
  Object.assign(dependencies, extraDependencies);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/services/ai.js'), 'utf8'), {
    module: box, require: name => { assert.ok(Object.hasOwn(dependencies, name), name); return dependencies[name]; },
    console: { log() {}, error() {}, warn() {} }, Buffer, setTimeout, clearTimeout, AbortController, ...runtime,
  });
  const ai = box.exports;
  ai.openai = { chat: { completions: { create: async request => { calls.push(request); return { choices: [{ message: { content: 'Ответ Сыча [Источник](https://example.org/countries)' } }] }; } } } };
  ai.runLogicModel = async () => ({ needsSearch: true, searchQuery: 'official countries' });
  ai.performSearch = async () => [{ url: 'https://example.org/countries', title: 'Countries', content: 'Kazakhstan is supported for Claude.ai.' }];
  ai.extractUrl = async () => 'Kazakhstan is supported for Claude.ai.';
  ai.reviewEvidence = async prompt => prompt.includes('ПРОВЕРКА ГОТОВОГО ОТВЕТА') ? { approved: true, addressesQuestion: true } : ({ claims: [{ claim: 'Kazakhstan supported.', status: 'supported', sourceId: 'S1', quote: 'Kazakhstan is supported for Claude.ai.', limitation: 'No guarantee for a card.' }], sufficient: true });
  return { ai, calls, config, notifications };
}

test('creative and explanatory replies use the supplied post text without opening incidental links', async () => {
  for (const text of ['Сыч, расскажи анекдот по этому сюжету',
    'Сыч, а они тогда золотыми не станут? И охлаждение как выводить? Не проще подводные делать?']) {
    const { ai, calls } = harness();
    ai.runLogicModel = async () => ({ needsSearch: false, sourceUse: 'context' });
    ai.extractUrl = async () => assert.fail('An incidental source must not block the current request');
    ai.performSearch = async () => assert.fail('A contextual answer needs no external search');
    const answer = await ai.getResponse([], { sender: 'Тест', text,
      sourceContext: { text: 'Исходный пост: предлагается размещать дата-центры под землёй.', urls: ['https://t.me/+synthetic-invite'] } });
    assert.match(answer, /Ответ Сыча/);
    assert.equal(calls.length, 1);
    assert.ok(Array.isArray(calls[0].messages[1].content));
    assert.match(calls[0].messages[1].content[0].text, /дата-центры под землёй/);
    assert.doesNotMatch(answer, /<details/);
  }
});

test('asking for words after a source-only answer retains the original question without repeating its URL read', async () => {
  const { ai, calls } = harness();
  ai.runLogicModel = async () => ({ needsSearch: false, sourceUse: 'context' });
  ai.extractUrl = async () => assert.fail('Do not loop over the failed URL');
  await ai.getResponse([], { sender: 'Тест', text: 'заебал! буквами отвечай',
    replyText: 'Источники. Не удалось прочитать исходную страницу.',
    sourceContext: { text: 'Пост про подземный ЦОД. Вопрос: как отводить тепло и не станет ли он слишком дорогим?',
      urls: ['https://t.me/synthetic/5010'] } });
  const prompt = calls[0].messages[1].content[0].text;
  assert.match(prompt, /как отводить тепло/);
  assert.match(prompt, /буквами отвечай/);
});

test('a genuine web search can ignore a promotional context link while still reviewing its own sources', async () => {
  const { ai, calls } = harness(); let searches = 0;
  ai.runLogicModel = async () => ({ needsSearch: true, searchQuery: 'official countries', sourceUse: 'context' });
  ai.performSearch = async () => { searches++; return [{ url: 'https://example.org/countries', content: 'Kazakhstan is supported for Claude.ai.' }]; };
  ai.extractUrl = async url => { assert.notEqual(url, 'https://t.me/+promo'); return 'Kazakhstan is supported for Claude.ai.'; };
  await ai.getResponse([], { sender: 'Тест', text: 'Сыч, найди в интернете список поддерживаемых стран',
    sourceContext: { text: 'Пост со ссылкой на подписку.', urls: ['https://t.me/+promo'] } });
  assert.ok(searches > 0);
  assert.match(calls[0].messages[1].content[0].text, /РЕЗУЛЬТАТ ПРОВЕРКИ ИСТОЧНИКОВ/);
});

test('both writers retain the original topic and the bot answer requested for editing', async () => {
  for (const native of [false, true]) {
    const { ai, calls } = harness(); let nativePrompt;
    ai.runLogicModel = async () => ({ needsSearch: false, sourceUse: 'context' });
    ai.extractUrl = async () => assert.fail('Editing does not read the post again');
    if (native) {
      ai.openai = null;
      ai.executeNativeWithRetry = fn => fn();
      ai.nativeModel = { generateContent: async request => {
        nativePrompt = request.contents[0].parts.map(part => part.text || '').join('\n');
        return { response: { text: () => 'Короткое объяснение', candidates: [{}] } };
      } };
    }
    await ai.getResponse([], { sender: 'Тест', text: 'Сократи свой ответ до двух предложений',
      replyText: 'Мой длинный ответ: тепло отводят через жидкостный контур.',
      sourceContext: { text: 'Исходный вопрос о подземном ЦОД.', urls: ['https://example.org/post'] } });
    const prompt = native ? nativePrompt : calls[0].messages[1].content[0].text;
    assert.match(prompt, /Исходный вопрос о подземном ЦОД/);
    assert.match(prompt, /Мой длинный ответ: тепло отводят через жидкостный контур/);
    assert.match(prompt, /Сократи свой ответ до двух предложений/);
  }
});

test('incidental videos stay closed while summaries, fact checks and updates retain their planned work', async () => {
  for (const action of ['context', 'summary', 'verify', 'update']) {
    let transcripts = 0, searches = 0;
    const { ai, calls } = harness({ './youtube': { isYouTubeUrl: () => true,
      selectYoutubeTranscriptMaxChars: () => 1000,
      getYoutubeContext: async () => { transcripts++; return { text: 'Video facts' }; },
      buildYoutubePromptContext: () => 'Video facts',
    } });
    ai.runLogicModel = async () => ({ needsSearch: ['verify', 'update'].includes(action),
      searchQuery: 'official countries', sourceUse: action === 'context' ? 'context' : 'read' });
    ai.performSearch = async () => { searches++; return [{ url: 'https://example.org/countries', content: 'Kazakhstan is supported for Claude.ai.' }]; };
    ai.extractUrl = async url => { assert.equal(url, 'https://example.org/countries'); return 'Kazakhstan is supported for Claude.ai.'; };
    const text = action === 'context' ? 'Придумай диалог по этому сюжету'
      : action === 'summary' ? 'Перескажи видео'
      : action === 'verify' ? 'Проверь правдивость этого видео'
      : 'Какая сейчас версия проекта из этого видео и что изменилось после него?';
    await ai.getResponse([], { sender: 'Тест', text,
      sourceContext: { text: 'Пост с видео.', urls: ['https://www.youtube.com/watch?v=synthetic'] } });
    assert.equal(transcripts, action === 'context' ? 0 : 1);
    assert.equal(searches, ['verify', 'update'].includes(action) ? 1 : 0);
    if (action !== 'context') assert.match(calls[0].messages[1].content[0].text, /Video facts/);
  }
});

test('bare current links still get read after planner failure, unlike incidental inherited links', async () => {
  for (const bare of [false, true]) {
    const { ai } = harness(); const reads = [];
    ai.runLogicModel = async () => null;
    ai.extractUrl = async url => { reads.push(url); return null; };
    await ai.getResponse([], { sender: 'Тест', text: bare ? 'Сыч, https://example.org/page' : 'Напиши по этому сюжету диалог',
      sourceContext: { text: 'Данный сюжет', urls: ['https://example.org/page'] } });
    assert.deepEqual(reads, bare ? ['https://example.org/page'] : []);
  }
});

test('a source-reading prohibition remains actionable when the planner is unavailable', async () => {
  const { ai, calls } = harness();
  ai.runLogicModel = async () => null;
  ai.extractUrl = async () => assert.fail('The current request prohibits opening the inherited link');
  await ai.getResponse([], { sender: 'Тест', text: 'Не открывай ссылки, просто объясни по тексту поста',
    sourceContext: { text: 'Пост про отвод тепла от подземного ЦОД.', urls: ['https://example.org/promo'] } });
  assert.ok(Array.isArray(calls[0].messages[1].content));
  assert.match(calls[0].messages[1].content[0].text, /отвод тепла/);
});

test('strict publishing cannot waive supplied-source coverage through a context-only plan', async () => {
  const { ai } = harness(); const reads = [];
  ai.runLogicModel = async () => ({ needsSearch: false, sourceUse: 'context' });
  ai.extractUrl = async url => { reads.push(url); return null; };
  await assert.rejects(ai.getResponse([], { text: 'Поясни', sender: 'Тест',
    sourceContext: { text: 'Предоставленная статья', urls: ['https://example.org/unread'] } },
    null, undefined, '', null, false, null, '', { failOnUnavailable: true }), /PUBLIC_RESPONSE_UNAVAILABLE/);
  assert.deepEqual(reads, ['https://example.org/unread']);
});

test('all links from the replied post are read even if the planner disables search', async () => {
  const { ai, calls } = harness();
  const urls = ['https://example.org/framework', 'https://example.org/model'];
  const reads = [];
  ai.runLogicModel = async () => ({ needsSearch: false });
  ai.extractUrl = async url => { reads.push(url); return 'The memory project and model are available.'; };
  ai.performSearch = async () => { throw Error('Direct sources should be sufficient'); };
  ai.reviewEvidence = async prompt => prompt.includes('ПРОВЕРКА ГОТОВОГО ОТВЕТА')
    ? { approved: true, addressesQuestion: true }
    : { claims: [{ claim: 'The memory project is available.', status: 'supported', sourceId: 'S1',
      quote: 'The memory project and model are available.' }], sufficient: true, addressesQuestion: true };
  for (const text of ['Сыч глянь все ссылки и дай подробный отчёт', 'Сыч, изучи два документа и сопоставь данные']) {
    reads.length = 0;
    await ai.getResponse([], { sender: 'Тест', text, replyText: `${urls[0]}\n${urls[1]}\n${urls[0]}` });
    assert.deepEqual(reads, urls);
  }
  assert.match(calls[0].messages[1].content[0].text, /memory project is available/);
});

test('a recheck prioritizes the original source context over a wrong previous bot answer', async () => {
  const { ai } = harness();
  let planner;
  const reads = [];
  ai.runLogicModel = async prompt => { planner = prompt; return { needsSearch: false }; };
  ai.extractUrl = async url => { reads.push(url); return 'Original memory framework exists.'; };
  ai.reviewEvidence = async prompt => prompt.includes('ПРОВЕРКА ГОТОВОГО ОТВЕТА')
    ? { approved: true, addressesQuestion: true }
    : { claims: [{ claim: 'Memory framework exists.', status: 'supported', sourceId: 'S1',
      quote: 'Original memory framework exists.' }], sufficient: true, addressesQuestion: true };
  await ai.getResponse([], { sender: 'Тест', text: 'Сыч перепроверь все ссылки', replyText: 'Wrong translator claim.',
    sourceContext: { text: 'Original memory announcement.', urls: ['https://example.org/original'] } });
  assert.match(planner, /Original memory announcement/);
  assert.deepEqual(reads, ['https://example.org/original']);
});

test('a linked-source audit cannot approve a draft about the wrong product or omit unread links', async () => {
  const { ai } = harness();
  const result = { claims: [{ claim: 'The project exists.', url: 'https://example.org/project' }], gaps: [], errors: [],
    requestedSources: [{ url: 'https://example.org/project', status: 'read' }, { url: 'https://example.org/missing', status: 'unavailable' }] };
  ai.reviewEvidence = async () => ({ approved: true, addressesQuestion: false });
  const rejected = await ai.finalizeResearchedAnswer('An unrelated translator.', result);
  assert.doesNotMatch(rejected, /unrelated translator/);
  ai.reviewEvidence = async () => ({ approved: true, addressesQuestion: true });
  const accepted = await ai.finalizeResearchedAnswer('The project exists.', result);
  assert.match(accepted, /example.org\/missing/);
  assert.match(accepted, /прочитать/);
});

test('long original posts keep their initial question in research even with eight long hidden URLs', async () => {
  const { buildSourceContext } = require('../src/utils/source-context');
  const { ai } = harness();
  const sourceContext = buildSourceContext({ from: { id: 1 }, text: 'Сыч, объясни локальный запуск с OpenClaw',
    reply_to_message: { from: { id: 2 }, caption: 'Исходный пост. ' + 'Подробности '.repeat(1100),
      caption_entities: Array.from({ length: 8 }, (_, i) => ({ type: 'text_link', url: `https://example.org/${i}/${'a'.repeat(80)}` })) } });
  const prompts = [];
  ai.runLogicModel = async () => ({ needsSearch: false });
  ai.extractUrl = async () => 'The project supports a local server.';
  ai.reviewEvidence = async prompt => {
    prompts.push(prompt);
    return prompt.includes('ПРОВЕРКА ГОТОВОГО ОТВЕТА') ? { approved: true, addressesQuestion: true }
      : { claims: [{ claim: 'A local server is supported.', status: 'supported', sourceId: 'S1',
        quote: 'The project supports a local server.' }], sufficient: true, addressesQuestion: true };
  };
  await ai.getResponse([], { sender: 'Тест', text: 'Сыч, ты уверен?', sourceContext });
  const evidenceQuestion = JSON.parse(JSON.parse(prompts[0].split('ВОПРОС И КОНТЕКСТ: ')[1].split('\nИСТОЧНИКИ: ')[0]));
  assert.match(evidenceQuestion.reply, /локальный запуск с OpenClaw/);
});

test('a private query supplies both labelled images and the replied text to the main model', async () => {
  const { ai, calls } = harness();
  ai.runLogicModel = async () => ({ needsSearch: false });
  await ai.getResponse([], { text: 'Сравни изображения', sender: 'Тест', replyText: 'Исходное сообщение' }, [
    { buffer: Buffer.from('first'), mimeType: 'image/png', label: 'Текущий запрос' },
    { buffer: Buffer.from('second'), mimeType: 'image/jpeg', label: 'Исходный реплай' },
  ]);
  const content = calls[0].messages[1].content;
  assert.equal(content.filter(item => item.type === 'image_url').length, 2);
  assert.match(content[0].text, /Сравни изображения/);
  assert.match(content[0].text, /Исходное сообщение/);
  assert.equal(content.filter(item => item.type === 'text').slice(1).map(item => item.text).join('|'), 'Текущий запрос|Исходный реплай');
});

test('native fallback retains both images and their labels for a private query', async () => {
  const { ai } = harness();
  ai.runLogicModel = async () => ({ needsSearch: false });
  ai.openai.chat.completions.create = async () => { throw new Error('synthetic unavailable'); };
  ai.keys = ['synthetic'];
  let request;
  ai.nativeModel = { generateContent: async value => {
    request = value;
    return { response: { text: () => 'Сравнение', candidates: [{}] } };
  } };
  await ai.getResponse([], { text: 'Сравни', sender: 'Тест' }, [
    { buffer: Buffer.from('a'), mimeType: 'image/png', label: 'A' },
    { buffer: Buffer.from('b'), mimeType: 'image/jpeg', label: 'B' },
  ]);
  const parts = request.contents[0].parts;
  assert.equal(parts.filter(part => part.inlineData).length, 2);
  assert.equal(parts.filter(part => part.inlineData).map(part => part.inlineData.mimeType).join('|'), 'image/png|image/jpeg');
});

test('private model failures do not send admin messages while public notifications still work', async () => {
  const { runPrivateWork } = require('../src/utils/private-context');
  const { ai, config, notifications } = harness();
  ai.bot = {};
  config.adminId = 999;
  await runPrivateWork(async () => ai.notifyAdmin('synthetic private error'));
  assert.equal(notifications.length, 0);
  ai.notifyAdmin('public status');
  assert.equal(notifications.length, 1);
});

test('private YouTube questions neither read nor populate the shared analysis cache', async () => {
  const { runPrivateWork } = require('../src/utils/private-context');
  let cacheReads = 0;
  const requests = [];
  const { ai } = harness({
    './youtube': { isYouTubeUrl: () => true, selectYoutubeTranscriptMaxChars: () => 1000,
      getYoutubeContext: async () => { throw Error('No subtitles'); } },
    './youtube-gemini': { buildYoutubeGeminiPlan: () => ({ cacheKey: 'synthetic-question' }),
      getCachedYoutubeGeminiAnalysis: () => { cacheReads++; return null; },
      requestYoutubeGeminiAnalysis: async (key, plan, options) => { requests.push(options); return { text: 'Video facts' }; },
      buildYoutubeGeminiPromptContext: () => 'Video facts' },
  });
  ai.keys = ['synthetic'];
  ai.executeNativeWithRetry = fn => fn();
  ai.runLogicModel = async () => ({ needsSearch: false });
  const input = { sender: 'Тест', text: 'Сыч перескажи https://www.youtube.com/watch?v=synthetic' };
  await runPrivateWork(() => ai.getResponse([], input));
  assert.equal(cacheReads, 0);
  assert.equal(requests[0].cache, false);
  await ai.getResponse([], input);
  assert.equal(cacheReads, 1);
  assert.equal(requests[1].cache, true);
});

test('search planning receives the replied claim, even outside the short history', async () => {
  const { ai } = harness();
  let prompt;
  ai.runLogicModel = async p => { prompt = p; return { needsSearch: true, searchQuery: 'Claude supported countries' }; };
  await ai.checkSearchNeeded('А кому из СНГ?', 'unrelated conversation', null, 'Anthropic does not support Kazakhstan.');
  assert.match(prompt, /Anthropic does not support Kazakhstan/);
  assert.match(prompt, /А кому из СНГ/);
});

test('a web answer uses the research model for planning and both reviews and the main model for writing', async () => {
  const { ai, config, calls } = harness();
  config.researchModel = 'research';
  ai.runLogicModel = Object.getPrototypeOf(ai).runLogicModel.bind(ai);
  ai.reviewEvidence = Object.getPrototypeOf(ai).reviewEvidence.bind(ai);
  const draft = 'Kazakhstan supported. [Источник](https://example.org/countries)';
  const responses = [
    JSON.stringify({ needsSearch: true, output: 'answer', searchQuery: 'official supported countries' }),
    JSON.stringify({ claims: [{ claim: 'Kazakhstan supported.', status: 'supported', sourceId: 'S1',
      quote: 'Kazakhstan is supported for Claude.ai.' }], sufficient: true }),
    draft,
    JSON.stringify({ approved: true, addressesQuestion: true }),
  ];
  ai.openai.chat.completions.create = async body => {
    calls.push(body);
    return { choices: [{ finish_reason: 'stop', message: { content: responses.shift() } }] };
  };
  const answer = await ai.getResponse([], { text: 'Сыч, проверь актуальные сведения о доступности в Казахстане', sender: 'Тест' });
  assert.equal(answer.split('\n\n<details>')[0], draft);
  assert.deepEqual(calls.map(body => body.model), ['research', 'research', 'writer', 'research']);
  assert.equal(responses.length, 0);
});

test('explicit verification cannot be skipped when a safe topic is available', async () => {
  const { ai, calls } = harness();
  ai.runLogicModel = async () => ({ needsSearch: false, searchQuery: 'public product status' });
  await ai.getResponse([], { text: 'Сыч, проверь правдивость этого поста', sender: 'Тест' }, null, undefined, '', null, false, null, 'Unverified article claim');
  assert.match(calls[0].messages[1].content[0].text, /РЕЗУЛЬТАТ ПРОВЕРКИ ИСТОЧНИКОВ/);
});

test('a verification with no usable topic never ships an attachment as the query or invents a verdict', async () => {
  const { ai, calls } = harness();
  ai.runLogicModel = async () => ({ needsSearch: false });
  ai.performSearch = async () => assert.fail('No public subject');
  const reply = await ai.getResponse([], { text: 'Проверь правдивость этого поста' }, null, undefined, '',
    null, false, null, 'Private example');
  assert.match(reply, /искать|название/);
  assert.equal(calls.length, 0);
});

test('planner failure still searches an explicit request and labels other current answers as unverified', async () => {
  const { ai, calls } = harness();
  ai.runLogicModel = async () => null;
  const plan = await ai.checkSearchNeeded('Сыч нагугли ссылку', '', null, 'Claim needing verification');
  assert.equal(plan.needsSearch, false);
  assert.equal(plan.searchQuery, null);
  assert.ok(plan.clarification);
  const known = await ai.checkSearchNeeded('Сыч нагугли расписание музея Луны', '', null, 'Claim needing verification');
  assert.equal(known.needsSearch, true);
  assert.equal(known.searchQuery, 'расписание музея Луны');
  await ai.getResponse([], { text: 'Какие цены сейчас?', sender: 'Тест' });
  assert.match(calls[0].messages[1].content[0].text, /подтвердить не удалось/);
});

test('an explicit GitHub request survives planner failure while a local code request stays local', async () => {
  const { ai } = harness();
  ai.runLogicModel = async () => { throw new Error('planner timeout'); };
  const web = await ai.checkSearchNeeded('Сыч, найди Поки на гите под php2shell', '', null);
  assert.equal(web.needsSearch, true);
  assert.deepEqual([...web.requiredDomains], ['github.com']);
  const local = await ai.checkSearchNeeded('Сыч, найди ошибку в этом коде', '', null);
  assert.equal(local.needsSearch, false);
});

test('a link-only request adds one contextual sentence inside the open list', async () => {
  const { ai, config } = harness();
  const urls = Array.from({ length: 5 }, (_, index) => `https://github.com/demo/fixture-${index}`);
  ai.runLogicModel = async () => ({ needsSearch: true, output: 'sources', searchQuery: 'Тестовые проекты' });
  ai.performSearch = async () => urls.map(url => ({ url, title: 'Fixture', content: 'Search snippet' }));
  ai.reviewEvidence = async () => assert.fail('A list of collected links requires no claims');
  const calls = [];
  ai.openai.chat.completions.create = async (body, options) => {
    calls.push({ body, options });
    return { choices: [{ finish_reason: 'stop', message: { content: 'По теме «ТЕМА» я тут кое-что накопал.' } }] };
  };
  const question = 'Сыч, найди ссылки на GitHub про тестовые проекты';
  const answer = await ai.getResponse([{ role: 'user', text: 'Private history' }], { text: question, sender: 'Private sender' });
  assert.match(answer, /^<details open>[\s\S]*<summary>Источники<\/summary>[\s\S]*По теме «Тестовые проекты» я тут кое-что накопал\.[\s\S]*<\/details>$/);
  for (const url of urls) assert.ok(answer.includes(url));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.model, config.mainModel);
  assert.equal(calls[0].options.maxRetries, 0);
  assert.equal(JSON.parse(calls[0].body.messages[1].content).question, question);
  assert.equal(JSON.parse(calls[0].body.messages[1].content).topic, 'Тестовые проекты');
  assert.doesNotMatch(JSON.stringify(calls[0].body), /Search snippet|fixture-0|Private history|Private sender/);
});

test('invalid evidence keeps all links visible and preserves strict publication and billing failure', async () => {
  const { ai, calls } = harness();
  const urls = Array.from({ length: 5 }, (_, index) => `https://example.org/result-${index}`);
  ai.performSearch = async () => urls.map(url => ({ url, title: 'Fixture' }));
  ai.reviewEvidence = async () => { throw Object.assign(new Error('Invalid JSON'), { code: 'EVIDENCE_REVIEW_INVALID' }); };
  const request = { text: 'Сыч, сравни варианты', sender: 'Тест' };
  const answer = await ai.getResponse([], request);
  assert.match(answer, /^<details open>[\s\S]*Проверка источников прервалась\./);
  for (const url of urls) assert.ok(answer.includes(url));
  assert.equal(calls.length, 1);
  assert.match(JSON.parse(calls[0].messages[1].content).status, /проверка источников прервалась/);
  await assert.rejects(ai.getResponse([], request, null, undefined, '', null, false, null, '', { failOnUnavailable: true }),
    /PUBLIC_RESPONSE_UNAVAILABLE/);
  assert.equal(calls.length, 1);
});

test('a failed final audit keeps an open source list without forwarding the draft or source bodies', async () => {
  const { ai } = harness();
  const result = {
    claims: [{ claim: 'Private claim', quote: 'Private source body', url: 'https://example.org/page', status: 'supported' }],
    foundSources: [{ title: 'Page', url: 'https://example.org/page', level: 'page' }],
  };
  ai.reviewEvidence = async () => { throw Error('Audit offline'); };
  const calls = [];
  ai.openai.chat.completions.create = async body => {
    calls.push(body);
    return { choices: [{ finish_reason: 'stop', message: { content: 'Проверка споткнулась, вот что я накопал.' } }] };
  };
  const answer = await ai.finalizeResearchedAnswer('Unverified draft', result, {}, 'Сыч, проверь https://example.org/page');
  assert.match(answer, /^<details open>[\s\S]*Проверка споткнулась, вот что я накопал\.[\s\S]*example\.org\/page/);
  assert.doesNotMatch(answer, /Unverified draft|Private claim/);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(JSON.stringify(calls[0]), /Unverified draft|Private claim|Private source body|https:\/\/example\.org\/page/);
});

test('an invalid source intro cannot insert markup, links, or multiple sentences', async () => {
  const { ai } = harness();
  const result = { foundSources: [{ title: 'Original', url: 'https://example.org/page' }] };
  for (const content of ['<b>Подделка</b>.', 'Вот подделка https://example.com/evil.', 'Подделка. Вот ещё фраза.']) {
    ai.openai.chat.completions.create = async () => ({ choices: [{ finish_reason: 'stop', message: { content } }] });
    const answer = await ai.renderSourceReply(result, 'Сыч, проверь новость', 'evidence');
    assert.match(answer, /^<details open>[\s\S]*Проверка источников прервалась\.[\s\S]*example\.org\/page/);
    assert.doesNotMatch(answer, /подделка|example\.com/i);
  }
});

test('a source intro cannot replace a failed verification with a verdict or promise', async () => {
  const { ai } = harness();
  const result = { foundSources: [{ title: 'Original', url: 'https://example.org/page' }] };
  for (const content of ['Твоя теория верна.', 'Проверка споткнулась, но твоя теория верна.',
    'Проверка зависла, позже перепроверю.', 'Проверка завершена, но страницу открыть не удалось.',
    'Проверка не прервалась, вот ссылки.', 'Проверка не зависла, держи материалы.',
    'Проверка не удалась, но источники подтверждают поддержку PHP 9.',
    'Проверка не удалась и проект гарантированно поддерживает PHP 9.']) {
    ai.openai.chat.completions.create = async () => ({ choices: [{ finish_reason: 'stop', message: { content } }] });
    const answer = await ai.renderSourceReply(result, 'Сыч, проверь мою теорию', 'evidence');
    assert.match(answer, /Проверка источников прервалась\./);
    assert.doesNotMatch(answer, /теория верна|перепроверю|Проверка завершена|не прервалась|не зависла|PHP 9/);
  }
  ai.openai.chat.completions.create = async () => ({ choices: [{ finish_reason: 'stop',
    message: { content: 'Я нашёл подтверждение поддержки PHP 9 в этих источниках.' } }] });
  const links = await ai.renderSourceReply(result, 'Сыч, дай ссылки', 'links');
  assert.match(links, /Накопал ссылки\./);
  assert.doesNotMatch(links, /PHP 9/);
});

test('explicit links plus a recommendation keep Reddit and the requested period in the analysis plan', async () => {
  const { ai } = harness();
  ai.runLogicModel = async () => ({ needsSearch: false, output: 'sources', searchQuery: 'tool recommendations',
    timeRange: 'month', preferredDomains: ['example.org'] });
  const plan = await ai.checkSearchNeeded('Сыч, найди ссылки на Reddit за последнюю неделю и выбери лучшую программу', '', null);
  assert.equal(plan.needsSearch, true);
  assert.equal(plan.output, 'answer');
  assert.deepEqual([...plan.preferredDomains], ['reddit.com']);
  assert.equal(plan.timeRange, 'week');
});

test('a required period never falls back to an unfiltered search', async () => {
  const { ai, config } = harness();
  ai.searchViaNative = async () => assert.fail('This route cannot enforce the requested period');
  const search = Object.getPrototypeOf(ai).performSearch.bind(ai);
  ai.tavilyClient = { search: async (_, opts) => { assert.equal(opts.timeRange, 'week'); return { results: [] }; } };
  assert.equal((await search('tool recommendations', { requiredTimeRange: 'week' })).length, 0);
  ai.tavilyClient.search = async () => { throw new Error('synthetic outage'); };
  await assert.rejects(search('tool recommendations', { requiredTimeRange: 'week' }), /SEARCH_PERIOD_UNAVAILABLE/);
  config.searchProvider = 'perplexity';
  await assert.rejects(search('tool recommendations', { requiredTimeRange: 'week' }), /SEARCH_PERIOD_UNAVAILABLE/);
});

test('a single-value lookup uses one search and one grounded extraction without drafting and auditing', async () => {
  const { ai, calls } = harness();
  const url = 'https://example.org/releases';
  const alternatives = ['https://example.org/other-releases', 'https://example.org/unused'];
  const reads = [];
  let searches = 0;
  let reviews = 0;
  ai.runLogicModel = async () => ({ needsSearch: true, output: 'lookup', searchQuery: 'Node latest release' });
  ai.performSearch = async () => { searches++; return [url, ...alternatives].map(url => ({ url, title: 'Node releases' })); };
  ai.extractUrl = async url => { reads.push(url); return 'The current stable version of my_pkg is 24.7.0.'; };
  ai.reviewEvidence = async prompt => {
    reviews++;
    assert.doesNotMatch(prompt, /ПРОВЕРКА ГОТОВОГО ОТВЕТА/);
    return { claims: [{ claim: 'Стабильная версия my_pkg 24.7.0.', status: 'supported', sourceId: 'S1',
      quote: 'The current stable version of my_pkg is 24.7.0.' }], sufficient: true, addressesQuestion: true };
  };
  const response = await ai.getResponse([], { text: 'Сыч, какая последняя стабильная версия my_pkg?', sender: 'Тест' });
  assert.match(response, /24\.7\.0/);
  assert.ok(response.includes('my\\_pkg'));
  assert.ok(response.includes(url));
  assert.equal(searches, 1);
  assert.deepEqual(reads, [url, alternatives[0]]);
  assert.equal(reviews, 1);
  assert.equal(calls.length, 0);
});

test('an explicit photo request survives a planner refusal and a search with only image results', async () => {
  const { ai, calls } = harness();
  const first = 'https://example.org/one.jpg?a=1&b=2';
  const second = 'https://example.org/two.jpg';
  ai.runLogicModel = async () => ({ needsSearch: false });
  ai.performSearch = Object.getPrototypeOf(ai).performSearch.bind(ai);
  const searchOptions = [];
  ai.tavilyClient = { search: async (_, options) => {
    searchOptions.push(options);
    return { results: [], images: [{ url: first, description: 'Фасад дома Бальо' }, { url: second, description: 'Другой ракурс' }] };
  } };
  ai.extractUrl = async () => assert.fail('Image candidates are not text sources');
  ai.reviewEvidence = async prompt => {
    assert.match(prompt, /^ПРОВЕРКА ГОТОВОГО ОТВЕТА/);
    assert.match(prompt, /Фасад дома Бальо/);
    return { approved: true, addressesQuestion: true, imageIds: ['I2', 'I1', 'I2', 'I9', 'https://unknown.org/x'] };
  };
  const answer = await ai.getResponse([], { text: 'Сыч, пришли фотографию дома Бальо', sender: 'Тест' });
  assert.match(answer, /<tg-slideshow><img src="https:\/\/example\.org\/two\.jpg"\/><img src="https:\/\/example\.org\/one\.jpg\?a=1&amp;b=2"\/><\/tg-slideshow>/);
  assert.doesNotMatch(answer, /unknown\.org|Проверку ответа/);
  assert.equal(searchOptions.length, 1);
  assert.equal(searchOptions[0].includeImages, true);
  assert.equal(searchOptions[0].includeImageDescriptions, true);
  assert.equal(calls.length, 0);
});

test('a normal researched answer uses only images chosen by its existing audit', async () => {
  const { ai } = harness();
  const url = 'https://example.org/building';
  const photo = 'https://example.org/building.jpg';
  ai.runLogicModel = async () => ({ needsSearch: true, searchQuery: 'Casa Batlló', output: 'answer', imageIntent: 'illustrate' });
  ai.performSearch = async (_, options) => {
    assert.equal(options.includeImages, true);
    return { results: [{ url, images: [{ url: photo, description: 'Мозаичный фасад' }] }] };
  };
  const quote = 'The facade of Casa Batlló is covered with mosaics.';
  ai.extractUrl = async () => quote;
  const codeExample = '\x60\x60\x60html\n<img src="example.jpg">\n\x60\x60\x60';
  ai.openai.chat.completions.create = async () => ({ choices: [{ message: { content: 'На фасаде есть мозаика.\n\n![Подпись\nк фото](https://unknown.org/x.jpg)\n\n' + codeExample } }] });
  ai.reviewEvidence = async prompt => {
    if (prompt.startsWith('ПРОВЕРКА ГОТОВОГО ОТВЕТА')) {
      assert.match(prompt, /Мозаичный фасад/);
      assert.doesNotMatch(prompt, /unknown\.org/);
      assert.ok(prompt.includes(JSON.stringify(codeExample).slice(1, -1)));
      return { approved: false, addressesQuestion: true, answer: `Фасад покрыт мозаикой. [Источник](${url})`, imageIds: ['I1'] };
    }
    return { sufficient: true, addressesQuestion: true, claims: [{ claim: 'Фасад покрыт мозаикой.', quote, sourceId: 'S1', status: 'supported' }] };
  };
  const answer = await ai.getResponse([], { text: 'Расскажи об архитектуре дома Бальо', sender: 'Тест' });
  assert.match(answer, /Фасад покрыт мозаикой/);
  assert.ok(answer.includes(`<img src="${photo}"/>`));
  assert.doesNotMatch(answer, /tg-slideshow|unknown\.org/);
});

test('a photo-only reply still needs the auditor to confirm the subject and select a candidate', async () => {
  const { ai } = harness();
  ai.runLogicModel = async () => ({ needsSearch: true, output: 'answer', searchQuery: 'Casa Batlló' });
  ai.performSearch = async () => ({ results: [], images: ['https://example.org/building.jpg'] });
  for (const audit of [
    { approved: false, addressesQuestion: true, imageIds: ['I1'] },
    { approved: true, addressesQuestion: false, imageIds: ['I1'] },
    { approved: true, addressesQuestion: true, imageIds: ['I9'] },
  ]) {
    ai.reviewEvidence = async () => audit;
    const answer = await ai.getResponse([], { text: 'Найди фото дома Бальо', sender: 'Тест' });
    assert.match(answer, /Подходящее фото подтвердить не удалось/);
    assert.doesNotMatch(answer, /<img|building\.jpg/);
  }
});

test('an appearance question requests images and tries once more when only text was found', async () => {
  const { ai } = harness();
  const question = 'Сыч, как выглядит карта 5090?';
  const url = 'https://example.org/rtx-5090';
  const image = 'https://example.org/rtx-5090-front.jpg';
  const quote = 'RTX 5090 Founders Edition has two fans.';
  const searches = [];
  let readCount = 0, reviewCount = 0;
  ai.runLogicModel = async () => ({ needsSearch: true, output: 'lookup', searchQuery: 'RTX 5090 Founders Edition', imageIntent: null });
  ai.performSearch = async (query, options) => {
    searches.push(query);
    assert.equal(options.includeImages, true);
    return searches.length === 1 ? { results: [{ url }] } : { results: [], images: [{ url: image, description: quote }] };
  };
  ai.extractUrl = async () => { readCount++; return quote; };
  ai.openai.chat.completions.create = async request => {
    assert.match(JSON.stringify(request.messages), /Поиск уже нашёл кандидатов/);
    return { choices: [{ message: { content: 'Не могу вставить фото. У Founders Edition два вентилятора.' } }] };
  };
  ai.reviewEvidence = async prompt => {
    if (prompt.startsWith('ПРОВЕРКА ГОТОВОГО ОТВЕТА')) {
      assert.match(prompt, /согласован ли текст с imageIds/);
      return { approved: false, addressesQuestion: true, imageIds: ['I1'],
        answer: `У Founders Edition два вентилятора. [Источник](${url})` };
    }
    reviewCount++;
    return { sufficient: true, addressesQuestion: true, claims: [{ claim: 'Два вентилятора.', quote, sourceId: 'S1', status: 'supported' }] };
  };
  const answer = await ai.getResponse([], { text: question, sender: 'Тест' });
  assert.deepEqual(searches, ['RTX 5090 Founders Edition', 'RTX 5090 Founders Edition photos']);
  assert.equal(readCount, 1);
  assert.equal(reviewCount, 1);
  assert.match(answer, /<img src="https:\/\/example\.org\/rtx-5090-front\.jpg"/);
  assert.doesNotMatch(answer, /не могу/i);
});

test('a request for a code example does not become a mandatory visual search', async () => {
  const { ai } = harness();
  ai.runLogicModel = async () => ({ needsSearch: false });
  for (const text of ['Сыч, как выглядит JSON для вебхука?', 'как выглядит мой код?',
    'как выглядит корректный JSON для вебхука?', 'как выглядит функция main на Python?']) {
    const plan = await ai.checkSearchNeeded(text, [], null);
    assert.equal(plan.needsSearch, false);
    assert.equal(plan.includeImages, false);
  }
  ai.runLogicModel = async () => ({ needsSearch: true, imageIntent: 'requested', output: 'answer' });
  const textOnly = await ai.checkSearchNeeded('Сыч, как выглядит карта 5090? Опиши без фото.', [], null);
  assert.equal(textOnly.includeImages, false);
  const noPictures = await ai.checkSearchNeeded('Как выглядит карта 5090? Не присылай картинки.', [], null);
  assert.equal(noPictures.includeImages, false);
});

test('an auditor repair with its own link appendix is delivered with one source block', async () => {
  const { ai } = harness();
  const url = 'https://example.org/weather';
  const result = { claims: [{ claim: 'Сейчас −1 °C' }], foundSources: [{ url, title: 'Погода' }] };
  ai.reviewEvidence = async () => ({ approved: false, addressesQuestion: true,
    answer: `По [погоде](${url}) сейчас −1 °C.\n\n**Источники**\n1. [Погода](${url})` });
  const answer = await ai.finalizeResearchedAnswer('Черновик', result);
  assert.match(answer, /^По \[погоде\]/);
  assert.equal((answer.match(/Источники/g) || []).length, 1);
  assert.match(answer, /<details><summary>Источники<\/summary>/);
});

test('today for a current lookup does not become a publication filter', async () => {
  const { ai } = harness();
  ai.runLogicModel = async () => ({ needsSearch: true, output: 'lookup', searchQuery: 'PHP RUB', topic: 'finance', timeRange: 'day' });
  const plan = await ai.checkSearchNeeded('Сыч, сколько сегодня 15000 филиппинских песо в рублях?', '', null);
  assert.equal(plan.output, 'lookup');
  assert.equal(plan.timeRange, null);
});

test('a parsed conversion uses its structured provider and the strict request keeps the audit', async () => {
  let directCalls = 0;
  const { ai, calls } = harness({ './quick-data': { quickData: async lookup => {
    directCalls++;
    assert.equal(lookup.base, 'PHP');
    assert.equal(lookup.quote, 'RUB');
    assert.equal(lookup.amount, 15000);
    return '15 000 PHP ≈ 19 478 ₽.';
  } } });
  ai.runLogicModel = async () => ({ needsSearch: true, output: 'lookup', searchQuery: 'PHP RUB',
    lookup: { kind: 'currency', base: 'PHP', quote: 'RUB', amount: 15000 } });
  let searches = 0;
  ai.performSearch = async () => {
    searches++;
    return [{ url: 'https://example.org/countries', title: 'Fixture' }];
  };
  const input = { text: 'Сыч 15000 филипинских пессо это сколько сегодня в рублях?', sender: 'Тест' };
  assert.match(await ai.getResponse([], input), /19 478 ₽/);
  assert.equal(directCalls, 1);
  assert.equal(searches, 0);
  assert.equal(calls.length, 0);
  await ai.getResponse([], input, null, undefined, '', null, false, null, '', { failOnUnavailable: true });
  assert.equal(directCalls, 1);
  assert.equal(searches, 1);
  assert.equal(calls.length, 1);
});

test('a lookup declines a search result without a readable matching page', async () => {
  const { ai, calls } = harness();
  ai.runLogicModel = async () => ({ needsSearch: true, output: 'lookup', searchQuery: 'PHP RUB' });
  ai.performSearch = async () => [{ url: 'https://example.org/xau-idr', content: 'Unrelated provider excerpt' }];
  ai.extractUrl = async () => null;
  ai.reviewEvidence = async () => assert.fail('An unread snippet cannot answer a short lookup');
  const answer = await ai.getResponse([], { text: 'Сыч, сколько песо в рублях?', sender: 'Тест' });
  assert.match(answer, /Подходящих данных/);
  assert.doesNotMatch(answer, /xau-idr|Unrelated/);
  assert.equal(calls.length, 0);
});

test('a short lookup retains a current source value without inventing its observation time', async () => {
  const { ai, calls } = harness();
  const url = 'https://example.org/current-weather';
  const quote = 'Екатеринбург, погода сейчас: 0°, пасмурно, ощущается как −5°.';
  const navigation = 'Погода Екатеринбург сейчас. Другие города, меню и настройки.\n'.repeat(21);
  const forecast = '\nНедельный прогноз и другие данные. '.repeat(135);
  ai.runLogicModel = async () => ({ needsSearch: true, output: 'lookup', searchQuery: 'Погода Екатеринбург сейчас' });
  ai.performSearch = async () => [{ url, title: 'Погода в Екатеринбурге' }];
  ai.extractUrl = async () => navigation + quote + forecast;
  ai.reviewEvidence = async prompt => {
    const [source] = JSON.parse(prompt.split('ИСТОЧНИКИ: ')[1]);
    if (!source.pageText.includes(quote) || !prompt.includes('точного времени обновления')) {
      return { claims: [], sufficient: false, addressesQuestion: true };
    }
    return { claims: [{ claim: 'По данным страницы, в Екатеринбурге около 0 °C и пасмурно, ощущается как −5 °C.',
      status: 'supported', sourceId: 'S1', quote }], sufficient: true, addressesQuestion: true };
  };
  const answer = await ai.getResponse([], { text: 'Сыч, какая погода в екатерибурге?', sender: 'Тест' });
  assert.match(answer, /около 0 °C и пасмурно, ощущается как −5 °C/);
  assert.ok(answer.includes(url));
  assert.equal(calls.length, 0);
});

test('a short weather lookup reviews the first pair again alongside one fresh result', async () => {
  const { ai, calls } = harness();
  const urls = Array.from({ length: 4 }, (_, index) => `https://example.org/weather-${index}`);
  const observation = 'Екатеринбург, 9 ноября 2026, 16:15: −4 °C.';
  const reads = [];
  const packs = [];
  let searches = 0;
  ai.runLogicModel = async () => ({ needsSearch: true, output: 'lookup', searchQuery: 'Погода Екатеринбург сейчас' });
  ai.performSearch = async () => { searches++; return urls.map(url => ({ url, title: 'Погода' })); };
  ai.extractUrl = async url => { reads.push(url); return url === urls[2] ? observation : 'Екатеринбург: температура без времени.'; };
  ai.reviewEvidence = async (prompt, options) => {
    assert.equal(options.lookup, true);
    const pack = JSON.parse(prompt.split('ИСТОЧНИКИ: ')[1]);
    packs.push(pack);
    if (packs.length === 1) return { claims: [], sufficient: false, addressesQuestion: true };
    return { claims: [{ claim: 'В Екатеринбурге в 16:15 было −4 °C.', status: 'supported', sourceId: 'S3',
      quote: observation }], sufficient: true, addressesQuestion: true };
  };
  const answer = await ai.getResponse([], { text: 'Сыч, какая погода в екатерибурге?', sender: 'Тест' });
  assert.match(answer, /16:15 было −4 °C/);
  assert.ok(answer.includes(urls[2]));
  assert.deepEqual(reads, urls.slice(0, 3));
  assert.deepEqual(packs.map(pack => pack.map(row => row.url)), [urls.slice(0, 2), urls.slice(0, 3)]);
  assert.equal(searches, 1);
  assert.equal(calls.length, 0);
});

test('a named rate provider takes precedence over the default currency adapter', async () => {
  const { ai } = harness({ './quick-data': { quickData: async () => assert.fail('The user specified another provider') } });
  ai.runLogicModel = async () => ({ needsSearch: true, output: 'lookup', searchQuery: 'USD RUB CBR',
    lookup: { kind: 'currency', base: 'USD', quote: 'RUB', amount: 1 }, preferredDomains: ['www.cbr.ru'] });
  ai.performSearch = async (_, options) => {
    assert.deepEqual([...options.requiredDomains], ['cbr.ru']);
    return [{ url: 'https://example.org/rate' }, { url: 'https://www.cbr.ru/rate' }];
  };
  ai.extractUrl = async url => { assert.equal(url, 'https://www.cbr.ru/rate'); return 'Доллар США USD 80,00.'; };
  ai.reviewEvidence = async () => ({ claims: [{ claim: 'Один доллар стоит 80,00 ₽.', status: 'supported',
    sourceId: 'S2', quote: 'Доллар США USD 80,00.' }], sufficient: true, addressesQuestion: true });
  const answer = await ai.getResponse([], { text: 'Сыч, проверь курс доллара по данным ЦБ РФ', sender: 'Тест' });
  assert.match(answer, /\[Источник\]\(https:\/\/www\.cbr\.ru\/rate\)/);
  assert.doesNotMatch(answer, /Frankfurter|example\.org/);
});

test('a planner cannot use a quick lookup for an explicit fact check or a comparison', async () => {
  const { ai } = harness();
  ai.runLogicModel = async () => ({ needsSearch: true, output: 'lookup', searchQuery: 'test', lookup: { kind: 'currency' } });
  for (const question of ['Сыч, проверь мою теорию про Anthropic', 'Сыч, сравни тарифы двух банков', 'Сыч, почему упал курс?']) {
    const plan = await ai.checkSearchNeeded(question, '', null);
    assert.equal(plan.output, 'answer', question);
  }
});

test('questions phrased without a search verb still preserve a website and a publication window', async () => {
  const { ai } = harness();
  ai.runLogicModel = async () => ({ needsSearch: true, output: 'lookup', searchQuery: 'quote' });
  const website = await ai.checkSearchNeeded('Сыч, какой сейчас курс USD/RUB на xe.com?', '', null);
  assert.deepEqual([...website.requiredDomains], ['xe.com']);
  ai.runLogicModel = async () => ({ needsSearch: true, output: 'lookup', searchQuery: 'Node releases', timeRange: 'day' });
  const period = await ai.checkSearchNeeded('Сыч, сколько релизов Node вышло за последнюю неделю?', '', null);
  assert.equal(period.requiredTimeRange, 'week');
  assert.equal(period.timeRange, 'week');
});

test('native search keeps links without attaching other sources’ evidence', async () => {
  const { ai } = harness();
  ai.keys = ['synthetic'];
  ai.executeNativeWithRetry = async work => work();
  ai.nativeModel = { generateContent: async () => ({ response: { candidates: [{ groundingMetadata: {
    groundingChunks: [{ web: { uri: 'https://example.org/first' } }, { web: { uri: 'https://example.org/second' } }],
    groundingSupports: [{ groundingChunkIndices: [0], segment: { text: 'First source statement.' } }],
  } }] } }) };
  const results = await ai.searchViaNative('synthetic fixture');
  assert.deepEqual(Array.from(results, row => [row.url, row.content]), [
    ['https://example.org/first', 'First source statement.'], ['https://example.org/second', ''],
  ]);
});

test('banter skips research and keeps original personality and generation temperature', async () => {
  const { ai, calls } = harness();
  ai.runLogicModel = async () => ({ needsSearch: false });
  ai.performSearch = async () => { throw Error('Banter must not research'); };
  await ai.getResponse([], { text: 'Сыч, пошути про свой щебетальник', sender: 'Тест' });
  assert.equal(calls[0].temperature, 0.9);
  assert.match(calls[0].messages[0].content, /можешь и послать \(любя\)/);
  assert.match(calls[0].messages[0].content, /используй сленг, мат/);
  assert.doesNotMatch(calls[0].messages[1].content[0].text, /РЕЗУЛЬТАТ ПРОВЕРКИ/);
});

test('writer fallback preserves gathered evidence and disables a new unreviewed search', async () => {
  const { ai } = harness();
  ai.openai.chat.completions.create = async () => { throw Error('writer offline'); };
  ai.keys = ['test'];
  let nativeRequest;
  ai.nativeModel = { generateContent: async request => {
    nativeRequest = request;
    return { response: { text: () => 'Native answer [Источник](https://example.org/countries)', candidates: [{}] } };
  } };
  const answer = await ai.getResponse([], { text: 'Сыч, антропики продают подписки казахам?', sender: 'Тест' });
  assert.equal(answer.split('\n\n<details>')[0], 'Native answer [Источник](https://example.org/countries)');
  assert.match(answer, /<details>[\s\S]*<summary>Источники<\/summary>/);
  assert.equal(nativeRequest.tools.length, 0);
  assert.match(nativeRequest.contents[0].parts[0].text, /Kazakhstan supported/);
  assert.match(nativeRequest.contents[0].parts[0].text, /No guarantee for a card/);
  assert.equal(nativeRequest.generationConfig.temperature, 0.9);
});

test('search outage reaches both writers as missing evidence, never silently as a normal factual answer', async () => {
  const { ai, calls } = harness();
  ai.performSearch = async () => [];
  const answer = await ai.getResponse([], { text: 'Сыч проверь новость', sender: 'Тест' });
  assert.match(answer, /Подтвердить .*не удалось/);
  assert.equal(calls.length, 0);
});

test('public composition fails privately instead of returning a research error for publication', async () => {
  const { ai, calls } = harness();
  ai.performSearch = async () => [];
  await assert.rejects(ai.getResponse([], { text: 'Сыч проверь новость', sender: 'Сыч' },
    null, undefined, '', null, false, null, '', { failOnUnavailable: true }), /PUBLIC_RESPONSE_UNAVAILABLE/);
  assert.equal(calls.length, 0);
});

test('public composition rejects unavailable verification in both writer paths', async () => {
  const { ai } = harness();
  ai.reviewEvidence = async prompt => prompt.includes('ПРОВЕРКА ГОТОВОГО ОТВЕТА') ? null
    : { claims: [{ claim: 'Kazakhstan supported.', status: 'supported', sourceId: 'S1', quote: 'Kazakhstan is supported for Claude.ai.' }], sufficient: true };
  const input = { text: 'Сыч проверь поддерживаемые страны', sender: 'Сыч' };
  await assert.rejects(ai.getResponse([], input, null, undefined, '', null, false, null, '',
    { failOnUnavailable: true }), /PUBLIC_RESPONSE_UNAVAILABLE/);
  ai.openai.chat.completions.create = async () => { throw Error('Writer offline'); };
  ai.keys = ['synthetic'];
  ai.nativeModel = { generateContent: async () => ({ response: { text: () => 'Draft answer', candidates: [{}] } }) };
  await assert.rejects(ai.getResponse([], input, null, undefined, '', null, false, null, '',
    { failOnUnavailable: true }), /PUBLIC_RESPONSE_UNAVAILABLE/);
});

test('approved researched answers can link to any domain outside the source-page URLs', async () => {
  const { ai } = harness();
  const result = { claims: [{ claim: 'A source reports the project.', status: 'supported', url: 'https://example.org/article' }], gaps: [], errors: [] };
  ai.reviewEvidence = async () => ({ approved: true, addressesQuestion: true });
  for (const url of ['https://t.me/abstractDL', 'https://news.example.net/report', 'https://downloads.example.net/release.zip', 'https://another.example.com/Policy_(service)?version=2#section']) {
    const answer = `Вот найденная ссылка: [Открыть](${url}).`;
    assert.equal(await ai.finalizeResearchedAnswer(answer, result), answer);
  }
});

test('Ouroboros Telegram link survives review when its proof is on a different page', async () => {
  const { ai } = harness();
  const result = { question: 'сыч кто урабороса сделал дай ссылку на телегу', claims: [{
    claim: 'Telegram-канал автора проекта Антона Разжигаева — https://t.me/abstractDL.',
    status: 'supported', sourceId: 'S1', url: 'https://habr.com/ru/companies/airi/articles/1065428',
    quote: 'мой Telegram-канал: <https://t.me/abstractDL>',
  }], gaps: [], errors: [] };
  ai.reviewEvidence = async () => ({ approved: true, addressesQuestion: true, issues: [], answer: '' });
  const answer = 'Канал Антона Разжигаева: [@abstractDL](https://t.me/abstractDL).';
  assert.equal(await ai.finalizeResearchedAnswer(answer, result), answer);
});

test('answer audit can return a repaired answer with links outside source-page URLs', async () => {
  const { ai } = harness();
  const result = { claims: [{ claim: 'A source identifies the author channel.', status: 'supported', url: 'https://example.org/article' }], gaps: [], errors: [] };
  const repaired = 'Вот канал автора: [Открыть](https://t.me/abstractDL).';
  ai.reviewEvidence = async () => ({ approved: false, addressesQuestion: true, answer: repaired });
  assert.equal(await ai.finalizeResearchedAnswer('Wrong draft.', result), repaired);
});

test('failed or invalid answer auditing never releases an unchecked draft', async () => {
  const { ai } = harness();
  const result = { claims: [{ claim: 'Kazakhstan supported.', status: 'supported', url: 'https://example.org/countries' }], gaps: [], errors: [] };
  ai.reviewEvidence = async () => { throw Error('audit offline'); };
  assert.match(await ai.finalizeResearchedAnswer('Definitely banned!', result), /Проверку ответа завершить не удалось/);
  for (const audit of [null, {}, { approved: false, answer: '' }, { approved: 'true' }]) {
    ai.reviewEvidence = async () => audit;
    assert.match(await ai.finalizeResearchedAnswer('Definitely banned!', result), /Проверку ответа завершить не удалось/);
  }
  ai.reviewEvidence = async () => ({ approved: false, addressesQuestion: true, answer: 'Один [пост](https://example.org/countries) — ещё не доказательство.' });
  assert.equal(await ai.finalizeResearchedAnswer('Definitely banned!', result), 'Один [пост](https://example.org/countries) — ещё не доказательство.');
});

function timedHarness() {
  let now = 0, nextId = 0;
  const timers = new Map();
  const setTimer = (fn, delay) => { const id = ++nextId; timers.set(id, { at: now + delay, fn }); return id; };
  const clearTimer = id => timers.delete(id);
  class ClockDate extends Date { static now() { return now; } }
  const asyncBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/utils/async.js'), 'utf8'), {
    module: asyncBox, setTimeout: setTimer, clearTimeout: clearTimer,
  });
  const researchBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/services/research.js'), 'utf8'), {
    module: researchBox, URL, Date: ClockDate, AbortController, setTimeout: setTimer, clearTimeout: clearTimer, console: { log() {} },
    require: name => name === '../utils/async' ? asyncBox.exports
      : name.startsWith('.') ? require(path.join(__dirname, '../src/services', name)) : require(name),
  });
  const groupBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/services/group-chat.js'), 'utf8'), {
    module: groupBox, Date: ClockDate, AbortController, setTimeout: setTimer, clearTimeout: clearTimer, console,
    require: name => name === '../utils/async' ? asyncBox.exports : name === './research' ? researchBox.exports
      : require(path.join(__dirname, '../src/services', name)),
  });
  const context = harness({ '../utils/async': asyncBox.exports, './research': researchBox.exports, './group-chat': groupBox.exports },
    { Date: ClockDate, setTimeout: setTimer, clearTimeout: clearTimer });
  context.ai.reviewEvidence = Object.getPrototypeOf(context.ai).reviewEvidence.bind(context.ai);
  context.ai.keys = ['synthetic'];
  context.ai.executeNativeWithRetry = fn => fn();
  context.events = [];
  context.delay = (ms, signal, value, reject = false) => new Promise((resolve, fail) => {
    const timer = setTimer(() => reject ? fail(new Error('Request timed out.')) : resolve(value), ms);
    signal?.addEventListener('abort', () => { clearTimer(timer); fail(new Error('aborted')); }, { once: true });
  });
  context.clock = () => now;
  context.drive = async work => {
    let complete = false, value, error;
    work.then(v => { complete = true; value = v; }, e => { complete = true; error = e; });
    for (let n = 0; n < 80 && !complete; n++) {
      await new Promise(setImmediate);
      if (complete) break;
      const first = [...timers].sort((a,b) => a[1].at - b[1].at)[0];
      assert.ok(first, 'pending work must have a bounded timer');
      now = first[1].at; timers.delete(first[0]); first[1].fn();
    }
    assert.ok(complete, 'operation must settle within the bounded schedule');
    if (error) throw error;
    return value;
  };
  return context;
}

test('an extra lookup page shares the original deadline and cannot start a late review', async () => {
  const context = timedHarness();
  const { ai, drive, delay } = context;
  const urls = Array.from({ length: 4 }, (_, index) => `https://example.org/weather-${index}`);
  const reads = [];
  let reviews = 0;
  ai.runLogicModel = async () => ({ needsSearch: true, output: 'lookup', searchQuery: 'weather' });
  ai.performSearch = async () => urls.map(url => ({ url, title: 'Weather' }));
  ai.extractUrl = async url => { reads.push(url); return url === urls[2] ? new Promise(() => {}) : 'Weather without a dated value.'; };
  ai.reviewEvidence = async () => {
    reviews++;
    return delay(21000, undefined, { claims: [], sufficient: false, addressesQuestion: true });
  };
  const answer = await drive(ai.getResponse([], { text: 'Сыч, какая сейчас погода?', sender: 'Тест' }));
  assert.equal(context.clock(), 22000);
  assert.deepEqual(reads, urls.slice(0, 3));
  assert.equal(reviews, 1);
  assert.match(answer, /Подходящих данных/);
  assert.ok(urls.some(url => answer.includes(url)));
});

test('a stalled source intro is aborted at five seconds and preserves the open links', async () => {
  const context = timedHarness();
  const { ai, drive, delay } = context;
  const result = { foundSources: [{ title: 'Original', url: 'https://example.org/page' }] };
  let options;
  ai.openai.chat.completions.create = (_, requestOptions) => {
    options = requestOptions;
    return delay(100000, options.signal, null);
  };
  const answer = await drive(ai.renderSourceReply(result, 'Сыч, проверь новость', 'audit'));
  assert.match(answer, /^<details open>[\s\S]*Проверка ответа прервалась\.[\s\S]*example\.org\/page/);
  assert.equal(context.clock(), 5000);
  assert.equal(options.timeout, 5000);
  assert.equal(options.maxRetries, 0);
  assert.equal(options.signal.aborted, true);
});

test('a slow primary reviewer leaves time for native evidence and final-answer auditing', async () => {
  const context = timedHarness();
  const { ai, events, delay, drive } = context;
  ai.openai.chat.completions.create = (body, options) => {
    if (!options) return Promise.resolve({ choices: [{ message: { content: 'Проверенный ответ [Источник](https://example.org/countries)' } }] });
    events.push({ provider: 'primary', at: context.clock(), timeout: options.timeout, signal: options.signal });
    return delay(options.timeout, options.signal, null, true);
  };
  ai.nativeModel = { generateContent: (request, options) => {
    events.push({ provider: 'native', at: context.clock(), timeout: options?.timeout, signal: options?.signal });
    const audit = request.contents[0].parts[0].text.includes('ПРОВЕРКА ГОТОВОГО ОТВЕТА');
    return delay(5000, options?.signal, { response: { candidates: [{ finishReason: 'STOP' }], text: () => JSON.stringify(audit ? { approved: true, addressesQuestion: true } : {
      claims: [{ claim: 'Kazakhstan supported.', status: 'supported', sourceId: 'S1', quote: 'Kazakhstan is supported for Claude.ai.' }], sufficient: true,
    }) } });
  } };
  const answer = await drive(ai.getResponse([], { text: 'Сыч, проверь актуальную информацию', sender: 'Тест' }));
  assert.equal(answer.split('\n\n<details>')[0], 'Проверенный ответ [Источник](https://example.org/countries)');
  assert.match(answer, /<details>[\s\S]*<summary>Источники<\/summary>/);
  assert.equal(events.filter(e => e.provider === 'native').length, 2);
  assert.ok(events.every(e => e.signal instanceof AbortSignal));
  assert.ok(events.filter(e => e.provider === 'native').every(e => e.timeout >= 8000));
  assert.ok(context.clock() <= 80000);
});

test('after an incomplete first review and unavailable native provider, a slow technical retry can still produce the sourced answer', async () => {
  const context = timedHarness();
  const { ai, events, delay, drive } = context;
  const draft = 'Kazakhstan supported. [Источник](https://example.org/countries)';
  const complete = (content, finish_reason = 'stop') => ({ choices: [{ finish_reason, message: { content } }] });
  let evidenceCalls = 0;
  ai.openai.chat.completions.create = (body, options) => {
    if (!options) {
      events.push('writer');
      return Promise.resolve(complete(draft));
    }
    if (!body.response_format) return Promise.resolve(complete('Техническая проверка прервалась.'));
    if (body.messages[1].content.includes('ПРОВЕРКА ГОТОВОГО ОТВЕТА')) {
      events.push('audit');
      return Promise.resolve(complete('{"approved":true,"addressesQuestion":true}'));
    }
    events.push('evidence');
    if (++evidenceCalls === 1) return delay(14700, options.signal, complete('', 'length'));
    return delay(26000, options.signal, complete(JSON.stringify({
      claims: [{ claim: 'Kazakhstan supported.', status: 'supported', sourceId: 'S1',
        quote: 'Kazakhstan is supported for Claude.ai.' }], sufficient: true,
    })));
  };
  ai.nativeModel = { generateContent: (_, options) => {
    events.push('native');
    return delay(44, options.signal, null, true);
  } };

  const answer = await drive(ai.getResponse([], { text: 'Сыч, проверь актуальные сведения о доступности в Казахстане', sender: 'Тест' }));
  assert.equal(answer.split('\n\n<details>')[0], draft);
  assert.match(answer, /<summary>Источники<\/summary>/);
  assert.deepEqual(events, ['evidence', 'native', 'evidence', 'writer', 'audit']);
});

test('review deadlines abort both providers and shortened caller budgets preserve a native reserve', async () => {
  const context = timedHarness();
  const { ai, events, delay, drive } = context;
  ai.openai.chat.completions.create = (_, options) => {
    events.push(options);
    return delay(100000, options.signal, null);
  };
  ai.nativeModel = { generateContent: (_, options = {}) => {
    events.push(options);
    return delay(100000, options.signal, null);
  } };
  await assert.rejects(drive(ai.reviewEvidence('Synthetic evidence', { timeoutMs: 12000 })), /провер|review/i);
  assert.equal(context.clock(), 12000);
  assert.equal(events.length, 2);
  assert.equal(events[0].timeout, 9600);
  assert.equal(events[1].timeout, 2400);
  assert.ok(events.every(e => e.signal?.aborted));
});

function groupScenario(...responses) {
  const h = harness();
  const stats = { searches: [], reads: [], reviews: [], plans: 0 };
  const old = h.ai.reviewEvidence;
  h.ai.reviewEvidence = async (...args) => { stats.reviews.push(args[0]); return { addressesQuestion: true, ...await old(...args) }; };
  h.ai.runLogicModel = async () => { stats.plans++; return { needsSearch: false }; };
  h.ai.openai.chat.completions.create = async (body, options) => {
    h.calls.push({ body, options });
    const row = responses.shift();
    if (row instanceof Error) throw row;
    return { choices: [{ finish_reason: 'stop', message: { content: typeof row === 'string' ? row : JSON.stringify(row) } }] };
  };
  const search = h.ai.performSearch, read = h.ai.extractUrl;
  h.ai.performSearch = async (...args) => { stats.searches.push(args); return search(...args); };
  h.ai.extractUrl = async (...args) => { stats.reads.push(args); return read(...args); };
  const ask = (text, context = {}, policy = {}) => h.ai.getResponse([], { text, sender: 'Тест', ...context },
    null, undefined, '', null, false, null, '', { groupChat: true, ...policy });
  return { ...h, stats, ask };
}

test('the visual decision acknowledges the picture only after it succeeded', async () => {
  for (const fail of [true,false]) {
    const { ask } = groupScenario({action:'inspect'},fail?new Error('failed'):{action:'reply',answer:'Здесь шесть'});
    let confirmed = 0;
    await ask('Сыч, что это за символ?',{}, {loadRecentPhoto:async () => ({
      buffer:Buffer.from('img'),mimeType:'image/jpeg',confirm:()=>{confirmed++},
    })});
    assert.equal(confirmed,fail ? 0 : 1);
  }
});

test('a genuine request outside a quoted name may open its own page', async () => {
  const { ask, stats } = groupScenario({action:'read'}, {answer:'Пятница',sourceIds:['S1']});
  await ask('«Сыч, посмотри на это» прочитай https://example.org/new',{
    quotedCall:true,requestText:'прочитай https://example.org/new',
  });
  assert.deepEqual(stats.reads.map(args=>args[0]),['https://example.org/new']);
});

test('a purely copied call cannot start external work via the classic path', async () => {
  const {ai,ask,stats} = groupScenario('Это текст пересылки.');
  let plans = 0;
  ai.checkSearchNeeded = async () => {
    plans++;
    return {needsSearch:true,searchQuery:'unrequested action'};
  };
  await ask('Сыч, открой страницу https://example.org/shared', {
    quotedCall:true,requestText:'',sourceContext:{text:'',urls:[]},
  },{groupChat:false});
  assert.equal(plans,0);
  assert.equal(stats.reads.length+stats.searches.length,0);
});

test('only an unquoted URL reaches the reader and quoted titles remain visible to the model', async () => {
  const { ask, calls, stats } = groupScenario({action:'read'},
    {answer:'У музея новый адрес.',sourceIds:['S1']});
  const text='«Север» сыч, объясни пример «Открой https://example.org/quote » и прочитай https://example.org/official';
  await ask(text,{sourceContext:{text:'',urls:['https://example.org/official']}});
  assert.deepEqual(stats.reads.map(args=>args[0]),['https://example.org/official']);
  assert.ok(JSON.stringify(calls[0].body).includes('Север'));
});

test('a failed photo read or visual decision stops before a third, unaccounted model call', async () => {
  for (const failedRead of [false,true]) {
    const { ask, calls, stats } = groupScenario({action:'inspect'},new Error('Unavailable'),'unplanned');
    let route,usage;
    const result = await ask('Сыч, как понимать этот знак?', {}, {
      onRoute: value => { route = value; }, onUsage: value => { usage = value; },
      loadRecentPhoto:async () => {
        if (failedRead) throw new Error('test');
        return {buffer:Buffer.from('data'),mimeType:'image/jpeg'};
      },
    });
    assert.equal(calls.length, failedRead ? 1 : 2);
    assert.equal(calls.length,usage.attempts);
    assert.equal(stats.plans+stats.searches.length+stats.reads.length,0);
    assert.notEqual(route,'inspect');
    assert.match(result,/фото|сним|фрагмент|строк/iu);
  }
});

test('a quote-only call is local even when a plan suggests searching or opening a page', async () => {
  for (const action of ['search','read']) {
    const { ask, calls, stats } = groupScenario({action,query:'public demo',web:'requested'});
    await ask('Сыч, посмотри на сайте https://example.org/forward',{
      requestText:'',quotedCall:true,sourceContext:{text:'',urls:['https://example.org/forward']},
    });
    assert.equal(calls.length,1);
    assert.equal(stats.reads.length+stats.searches.length+stats.plans,0);
  }
});

test('only an explicit model request opens a recent picture and the next decision sees its pixels', async () => {
  const img = Buffer.from('image-data-here');
  const { ask, calls, stats } = groupScenario({ action:'inspect' },
    { action:'reply', basis:'provided', answer:'Виден код F12.' });
  let opens = 0, usage;
  const text = await ask('Сыч, а что за значение?', {}, {
    loadRecentPhoto: async () => { opens++; return {buffer:img,mimeType:'image/jpeg'}; },
    onUsage: value => { usage = value; },
  });
  assert.equal(text,'Виден код F12.');
  assert.equal(opens,1);
  assert.equal(calls.length,2);
  assert.equal(usage.attempts,2);
  assert.ok(!JSON.stringify(calls[0].body).includes(img.toString('base64')));
  assert.ok(JSON.stringify(calls[1].body).includes('data:image/jpeg;base64,'+img.toString('base64')));
  assert.deepEqual(stats.searches,[]);
  assert.equal(stats.reviews.length,0);
});

test('with a possible image a self-contained request still takes one call and opens no file', async () => {
  const { ask, calls, stats } = groupScenario({ action:'reply', answer:'Пятница' });
  let opens = 0;
  assert.equal(await ask('Сыч, придумай кличку коту',{}, {loadRecentPhoto:async () => { opens++; }}),'Пятница');
  assert.equal(calls.length,1);
  assert.equal(opens,0);
  assert.equal(stats.plans,0);
});

test('inspection can lead to one scoped lookup, and a correction is not a request for a full review', async () => {
  const { ask, calls, stats } = groupScenario({ action:'inspect' },
    { action:'search', query:'Atlas F12 user guide', basis:'external', check:false },
    { answer:'В инструкции F12 относится к питанию.', sourceIds:['S1'] });
  const result = await ask('Не то имелось в виду', {
    sourceContext:{text:'Сыч, что обозначает F12?', urls:[]}, replyText:'Возможно, время.'
  }, { loadRecentPhoto: async () => ({buffer:Buffer.from('meter'),mimeType:'image/png'}) });
  assert.match(result,/питанию/);
  assert.equal(calls.length,3);
  assert.equal(stats.searches.length,1);
  assert.equal(stats.searches[0][0],'Atlas F12 user guide');
  assert.equal(stats.reviews.length,0);
  assert.equal(stats.plans,0);
  assert.ok(JSON.stringify(calls[1].body).includes('что обозначает F12'));
});

test('failed or repeated photo inspection cannot loop, guess or launch a web search', async () => {
  for (const fail of [true,false]) {
    const { ask, calls, stats } = groupScenario({action:'inspect'}, {action:'inspect'});
    let opens = 0;
    const answer = await ask('Сыч, что за число?',{}, {loadRecentPhoto:async () => {
      opens++;
      return fail ? {error:'Изображение недоступно'} : {buffer:Buffer.from('x'),mimeType:'image/jpeg'};
    }});
    assert.equal(opens,1);
    assert.equal(calls.length,fail?1:2);
    assert.match(answer,fail?/Изображение недоступно/:/фото|сним|фрагмент|строк/iu);
    assert.equal(stats.searches.length+stats.reads.length+stats.plans,0);
  }
});

test('group conversation respects contextual jokes and negation in a single call', async () => {
  for (const text of ['Сыч, а ты уверен, что ты сова?', 'Не ищи в интернете, придумай анекдот']) {
    const { ask, calls, stats } = groupScenario({ action: 'reply', answer: 'По ночам да.' });
    assert.equal(await ask(text, { replyText: 'Сова или филин?' }), 'По ночам да.');
    assert.equal(stats.plans, 0);
    assert.equal(stats.searches.length, 0);
    assert.equal(calls.length, 1);
    assert.match(JSON.stringify(calls[0].body), /Сова или филин/);
    assert.equal(calls[0].options.maxRetries, 0);
    assert.ok(calls[0].options.signal.aborted);
  }
});

test('general web answers use partial search data without a claims gate or a second audit', async () => {
  const { ask, calls, stats } = groupScenario(
    { action: 'search', query: 'example event' },
    { answer: 'Известно место. Дату пока не сообщили.', sourceIds: ['S1'] });
  const result = await ask('Сыч, а что с этим мероприятием?');
  assert.match(result, /Известно место/);
  assert.match(result, /example.org/);
  assert.equal(stats.searches.length, 1);
  assert.equal(stats.reviews.length, 0);
  assert.equal(calls.length, 2);
});

test('a follow-up can escalate to a detailed audited report and reuse both sides of the reply', async () => {
  const { ask, calls, stats } = groupScenario(
    { action: 'verify', query: 'countries', detail: 'detailed' }, 'Развёрнутый ответ');
  const response = await ask('А теперь восстанови всё с самого начала.', {
    sourceContext: { text: 'Исходная история' }, replyText: 'Мой краткий вывод',
  });
  assert.match(response, /Развёрнутый ответ/);
  assert.equal(stats.searches.length, 1);
  assert.equal(stats.reviews.length, 2);
  assert.match(stats.reviews[1], /ПРОВЕРКА ГОТОВОГО ОТВЕТА/);
  for (const value of ['Исходная история', 'Мой краткий вывод']) {
    assert.ok(JSON.stringify(calls[0].body).includes(value));
    assert.ok(stats.reviews[0].includes(value));
  }
  assert.match(JSON.stringify(calls[1].body), /Развёрнутый формат/);
});

test('group reads a supplied page at report length without independent fact checking', async () => {
  const { ask, calls, ai, stats } = groupScenario({ action: 'read', detail: 'detailed' },
    { answer: 'По словам автора, сроки сдвинулись.', sourceIds: ['S1'] });
  ai.extractUrl = async () => 'начало ' + 'а'.repeat(8100) + ' середина ' + 'б'.repeat(8100) + ' конец';
  const result = await ask('Подробно перескажи аргументы автора', { replyText: 'https://example.org/article' });
  assert.match(result, /По словам автора/);
  assert.match(result, /example.org\/article/);
  assert.equal(stats.searches.length, 0);
  assert.equal(stats.reviews.length, 0);
  assert.match(calls[1].body.messages[1].content, /середина/);
  assert.match(calls[1].body.messages[0].content, /Развёрнутый формат/);
});

test('a historical investigation or a consequential recommendation keeps the full verification chain', async () => {
  for (const [text, detail] of [['Восстанови историю событий', 'detailed'], ['Стоит ли брать ипотеку?', 'brief']]) {
    const { ask, stats } = groupScenario({ action: 'search', query: 'example', detail }, 'Разбор');
    await ask(text);
    assert.equal(stats.reviews.length, 2);
    assert.match(stats.reviews[1], /ПРОВЕРКА ГОТОВОГО ОТВЕТА/);
  }
});

test('group response preserves an explicit period and named domain, selecting only returned images and sources', async () => {
  const { ask, ai, calls, stats } = groupScenario(
    { action: 'search', query: 'new projects', period: 'week', imageIntent: 'requested' },
    { answer: 'Вот два кадра', sourceIds: ['S1', 'fake'], imageIds: ['I1', 'I2', 'I3'] });
  ai.performSearch = async (q, opts) => {
    assert.equal(opts.requiredTimeRange, 'week');
    assert.equal(opts.preferredDomains[0], 'github.com');
    assert.equal(opts.quick, true);
    return [
      { url: 'https://github.com/proj/a', rawContent: 'Найденный материал', images: ['https://img.org/a','https://img.org/b'] },
      { url: 'https://other.org/project', rawContent: 'Чужой результат', images: ['https://img.org/c'] },
    ];
  };
  const out = await ask('Найди на GitHub новые проекты за неделю, покажи фотографии');
  assert.match(out, /tg-slideshow/);
  assert.match(out, /github.com\/proj/);
  assert.doesNotMatch(out, /other.org|img.org\/c|fake/);
  assert.match(calls[1].body.messages[1].content, /Найденный материал/);
  assert.doesNotMatch(calls[1].body.messages[0].content, /Найденный материал/);
  assert.doesNotMatch(calls[1].body.messages[1].content, /Чужой результат/);
  assert.equal(stats.reviews.length, 0);
});

test('an offline provider stops a quick search before an ungrounded writer', async () => {
  const { ask, ai, stats, calls } = groupScenario({ action: 'search', query: 'event' },
    { answer: 'Завтра в полдень.', sourceIds: ['S1'] });
  ai.performSearch = async () => { throw Error('offline'); };
  const out = await ask('А когда они играют? И что за игра?');
  assert.match(out, /поиск.*не сработал/iu);
  assert.doesNotMatch(out, /полдень/);
  assert.equal(stats.reviews.length, 0);
  assert.equal(calls.length, 1);
});

test('group source list remains a list, without an extra audit', async () => {
  const { ask, stats } = groupScenario({ action: 'links', query: 'reports' }, 'Вот ссылки.');
  const out = await ask('Только ссылки');
  assert.match(out, /<details open>/);
  assert.match(out, /example.org/);
  assert.equal(stats.reads.length, 0);
  assert.equal(stats.reviews.length, 0);
});

test('group routing never overrides strict delivery and never leaks invalid JSON on a bad plan', async () => {
  const strict = groupScenario('Старый путь');
  assert.equal(await strict.ask('Привет', {}, { failOnUnavailable: true }), 'Старый путь');
  assert.equal(strict.stats.plans, 1);
  const broken = groupScenario('{"action":"bogus"}', 'Ответ без метаданных');
  assert.equal(await broken.ask('Привет'), 'Ответ без метаданных');
  assert.equal(broken.stats.plans, 1);
});

test('unsupported primary JSON mode switches to native under the same deadline', async () => {
  const { ai, ask, stats } = groupScenario(new Error('unsupported'));
  ai.keys = ['mock'];
  let native;
  ai.nativeModel = { generateContent: async (req, opts) => {
    native = { req, opts };
    return { response: { candidates: [{ finishReason: 'STOP' }], text: () => '{"action":"reply","answer":"Слушаю."}' } };
  } };
  assert.equal(await ask('Ты тут?'), 'Слушаю.');
  assert.equal(stats.plans, 0);
  assert.equal(native.req.tools.length, 0);
  assert.ok(native.opts.signal.aborted);
  assert.ok(native.opts.timeout > 0 && native.opts.timeout <= 20000);
});

test('group image question retains media through lookup and synthesis without a separate classifier', async () => {
  const { ai, stats, calls } = groupScenario({ action: 'search', query: 'building' },
    { answer: 'Здание на фото', sourceIds: ['S1'] });
  const result = await ai.getResponse([], { text: 'Как сейчас называется место на фото?', sender: 'Тест' },
    Buffer.from('mock'), 'image/png', '', null, false, null, '', { groupChat: true });
  assert.match(result, /Здание на фото/);
  assert.equal(stats.plans, 0);
  assert.equal(calls.length, 2);
  for (const call of calls) assert.equal(call.body.messages[1].content[1].image_url.url, 'data:image/png;base64,bW9jaw==');
});

test('ordinary web uses one Tavily call with raw page content under a bounded timeout', async () => {
  const { ai, ask, calls, config, stats } = groupScenario({ action: 'search', query: 'fixture' },
    { answer: 'Встречу отменили', sourceIds: ['S1'] });
  delete ai.performSearch;
  let sent;
  config.searchProvider = 'tavily';
  ai.tavilyClient = { search: async (q, opts) => {
    sent = opts;
    return { results: [{ url: 'https://example.org/event', content: 'Старая программа', rawContent: 'Встречу отменили' }] };
  } };
  const out = await ask('Сыч, а встреча будет?');
  assert.equal(sent.includeRawContent, 'text');
  assert.equal(sent.timeout, 7);
  assert.match(calls[1].body.messages[1].content, /Встречу отменили/);
  assert.doesNotMatch(calls[1].body.messages[1].content, /Старая программа/);
  assert.match(out, /example.org\/event/);
  assert.equal(stats.reads.length + stats.reviews.length, 0);
});

test('group renders partial answers and a separate gap without requiring exact claims', async () => {
  for (const answer of ['Начало в 18:30.', '']) {
    const { ask, calls, stats } = groupScenario({ action: 'search', query: 'встреча' },
      { answer: (answer + ' Условия входа не опубликованы.').trim(), gaps: ['правила входа'], sourceIds: ['S1'] });
    const text = await ask('Когда начало и как войти?');
    assert.match(text, /Условия входа не опубликованы/);
    if (answer) assert.ok(text.startsWith(answer));
    assert.doesNotMatch(text, /правила входа/);
    assert.equal(stats.reviews.length, 0);
    assert.equal(calls[1].body.temperature, 0.25);
  }
});

test('checking a statement against one supplied document retains both reviews even with read as the tool', async () => {
  const { ask, stats } = groupScenario({ check: true, action: 'read', detail: 'brief' }, 'Короткий вердикт');
  const text = await ask('Это слух или всё же правда?', { replyText: 'https://example.org/countries' });
  assert.match(text, /Короткий вердикт/);
  assert.equal(stats.reads.length, 1);
  assert.equal(stats.searches.length, 0);
  assert.equal(stats.reviews.length, 2);
});

test('an unidentified subject gets one short clarification, even during a follow-up check', async () => {
  for (const plan of [
    { action: 'clarify', check: true, question: 'Какой музей и город?' },
    { action: 'reply', reference: 'unknown', question: 'Какой музей и город?', answer: 'Начало в полдень.' },
  ]) {
    const { ask, calls, stats } = groupScenario(plan);
    assert.equal(await ask('Когда начинается?', { replyText: 'Фестиваль у нас в музее' }), 'Какой музей и город?');
    assert.equal(calls.length, 1);
    assert.deepEqual(stats, { searches: [], reads: [], reviews: [], plans: 0 });
  }
});

test('missing information never displays a guessed answer as the clarification', async () => {
  const { ask, calls } = groupScenario({ action: 'reply', reference: 'unknown', answer: 'В 12:00.' });
  const result = await ask('А начало когда?');
  assert.match(result, /\?/);
  assert.doesNotMatch(result, /12:00/);
  assert.equal(calls.length, 1);
});

test('the same follow-up uses supplied data directly or looks up missing external facts', async () => {
  const text = 'А начало когда?';
  const supplied = groupScenario({ action: 'reply', basis: 'provided', answer: 'В 18:30.' });
  assert.equal(await supplied.ask(text, { replyText: 'Сбор в 18:30.' }), 'В 18:30.');
  assert.equal(supplied.calls.length, 1);
  const external = groupScenario(
    { action: 'reply', basis: 'external', query: 'Забег Синий огонь', answer: 'В полдень.' },
    { answer: 'Старт в 18:30.', sourceIds: ['S1'] });
  const result = await external.ask(text, { replyText: 'Забег Синий огонь' });
  assert.match(result, /18:30/);
  assert.doesNotMatch(result, /полдень/);
  assert.equal(external.stats.searches.length, 1);
  assert.equal(external.stats.reviews.length, 0);
});

test('unresolved reference takes priority over a vague search query and outside review', async () => {
  const { ask, calls, stats } = groupScenario({
    reference: 'unknown', action: 'verify', query: 'проверить фонд', question: 'Как называется фонд?',
  });
  assert.equal(await ask('Им можно доверять?', { replyText: 'Мне написал какой-то фонд' }), 'Как называется фонд?');
  assert.equal(calls.length, 1);
  assert.equal(stats.searches.length + stats.reviews.length, 0);
});

test('group checking only a supplied source suppresses any external follow-up on weak evidence', async () => {
  for (const action of ['read', 'verify']) {
    const { ask, ai, stats } = groupScenario({ check: true, action, readSources: true, query: '' });
    ai.reviewEvidence = async () => ({ addressesQuestion: true, claims: [], sufficient: false, followUpQuery: 'outside' });
    await ask('Сверь только с этим документом', { replyText: 'https://example.org/countries' });
    assert.equal(stats.reads.length, 1);
    assert.equal(stats.plans, 0);
    assert.equal(stats.searches.length, 0);
  }
});

test('group search preserves requested publication period when the model overlooks it', async () => {
  const { ask, stats } = groupScenario({ action: 'search', query: 'repos' }, { answer: 'Свежие проекты.' });
  await ask('Найди на GitHub новые проекты за неделю');
  assert.equal(stats.searches[0][1].requiredTimeRange, 'week');
});

test('group answer does not present unrelated sources when the model identifies an entirely different topic', async () => {
  for (const sourceIds of [[], ['S999']]) {
    const { ask } = groupScenario({ action: 'search', query: 'unknown' },
      { match: 'unrelated', answer: 'В выдаче ничего подходящего.', sourceIds });
    assert.equal(await ask('Что нашёл?'), 'В выдаче ничего подходящего.');
  }
});

test('a factual gap prevents an invented direct answer but respects an explicit local task', async () => {
  const partial = { action: 'reply', basis: 'provided', gaps: ['время'] };
  const unknown = groupScenario({ ...partial, answer: 'В полдень.' });
  assert.doesNotMatch(await unknown.ask('Во сколько у нас сбор?'), /полдень/);
  const local = groupScenario({ ...partial, localOnly: true, answer: 'У клуба. Время в тексте не указано.' });
  assert.equal(await local.ask('Только по тексту, где и когда сбор?'), 'У клуба. Время в тексте не указано.');
  assert.equal(local.stats.searches.length, 0);
});

test('high stakes advice cannot be treated as ordinary knowledge but a joke stays local', async () => {
  const draft = { action: 'reply', basis: 'knowledge', check: false, query: 'ипотека', answer: 'Однозначно да.' };
  const advice = groupScenario(draft, 'Подробный разбор');
  await advice.ask('Стоит ли брать ипотеку?');
  assert.equal(advice.stats.reviews.length, 2);
  const joke = groupScenario({ ...draft, basis: 'conversation', answer: 'На совятник?' });
  assert.equal(await joke.ask('Пошути про то, стоит ли брать ипотеку'), 'На совятник?');
  assert.equal(joke.calls.length, 1);
});

test('unavailable video keeps a source-only group request inside the supplied material', async () => {
  const { ai } = harness({
    './youtube': { isYouTubeUrl: () => true, selectYoutubeTranscriptMaxChars: () => 1000,
      extractYouTubeVideoId: () => 'abcdefghijk', getYoutubeContext: async () => { throw Error('Unavailable'); } },
  });
  const requests = [];
  ai.performSearch = async query => { requests.push(query); return []; };
  ai.extractUrl = async () => null;
  const responses = [{ action: 'read', localOnly: true }, { answer: 'Не смог открыть видео.', sourceIds: [] }];
  ai.openai.chat.completions.create = async () => ({
    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(responses.shift()) } }],
  });
  const answer = await ai.getResponse([], { text: 'Только по видео', replyText: 'https://youtu.be/abcdefghijk' },
    null, undefined, '', null, false, null, '', { groupChat: true });
  assert.deepEqual(requests, []);
  assert.match(answer, /Не смог открыть видео/);
});

test('missing material with an explicit search restriction never triggers a new planner', async () => {
  const { ask, stats } = groupScenario({ action: 'verify', localOnly: true, query: 'secret' }, 'Обычный ответ');
  assert.match(await ask('Сверь только с приложением'), /\?/);
  assert.equal(stats.plans, 0);
  assert.equal(stats.searches.length, 0);
});

test('direct high stakes advice without a public query asks for context instead of falling back', async () => {
  const { ask, calls, stats } = groupScenario({ action: 'reply', basis: 'knowledge', check: false, answer: 'Да.' }, 'Да.');
  assert.match(await ask('Стоит ли брать ипотеку?'), /\?/);
  assert.equal(stats.plans, 0);
  assert.equal(calls.length, 1);
});

test('a search result for a different object can trigger clarification instead of a false match', async () => {
  const { ask, calls, stats } = groupScenario({ action: 'search', query: 'музей' },
    { reference: 'unknown', question: 'Какой именно музей?', answer: 'В полдень.', sourceIds: ['S1'] });
  const result = await ask('Когда открытие?', { replyText: 'В нашем музее' });
  assert.equal(result, 'Какой именно музей?');
  assert.equal(calls.length, 2);
  assert.equal(stats.reviews.length, 0);
});

test('a name assumed from search results is visibly tentative, while a known name needs no preface', async () => {
  for (const known of [true, false]) {
    const { ask, ai, calls } = groupScenario({ action: 'search', query: 'старт' },
      { subject: 'Синий фонарь', answer: 'Старт в 18:30.', sourceIds: ['S1'] });
    ai.performSearch = async () => [{ url: 'https://example.org/1', title: 'Синий фонарь', content: 'Старт в 18:30' }];
    const out = await ask('Когда начало?', { replyText: known ? 'Фестиваль «Синий фонарь»' : 'Фестиваль у нас' });
    if (known) assert.ok(out.startsWith('Старт'));
    else assert.match(out, /^Если речь про «Синий фонарь»/);
    assert.match(out, /18:30/);
    assert.match(out, /example.org/);
    assert.equal(calls.length, 2);
  }
});

test('a fragment of a word in chat cannot identify the full name of a different subject', async () => {
  const { ask, ai } = groupScenario({ action: 'search', query: 'название' },
    { subject: '«Мир»', answer: 'Открыт.', sourceIds: ['S1'] });
  ai.performSearch = async () => [{ url: 'https://example.org/1', title: 'Мир', content: 'Открыт.' }];
  assert.match(await ask('Работает?', { replyText: 'Мирный' }), /^Если речь про «Мир»,/);
});

test('explicit web requests recover a public query on a mistaken direct answer and search once', async () => {
  for (const text of ['Ну а если погуглить? А новая версия уже умеет такое?', 'Поищи в интернете свежие данные',
    'Сыч, гугли!', 'Проверь в сети, это уже доступно?', 'Как насчёт того, чтобы посмотреть в интернете?']) {
    const { ask, calls, stats } = groupScenario(
      { action: 'reply', basis: 'knowledge', answer: 'Не существует.' },
      { query: 'редактор таблиц новая версия' },
      { answer: 'В свежем выпуске это уже есть.', sourceIds: ['S1'] });
    const answer = await ask(text, { sourceContext: { text: 'Новый редактор таблиц' }, replyText: 'Вроде не умеет. Частная пометка.' });
    assert.match(answer, /В свежем выпуске/);
    assert.match(answer, /example.org/);
    assert.equal(stats.searches.length, 1);
    assert.equal(stats.searches[0][0], 'редактор таблиц новая версия');
    assert.equal(stats.reviews.length + stats.plans, 0);
    assert.match(JSON.stringify(calls[1].body.messages), /Новый редактор таблиц/);
    assert.match(JSON.stringify(calls[2].body.messages), /Новый редактор таблиц/);
  }
});

test('semantic web requirement with an available query needs no extra planner', async () => {
  const { ask, calls, stats } = groupScenario(
    { action: 'reply', web: 'requested', query: 'изменения проекта', answer: 'Не знаю.' },
    { answer: 'Изменились условия.', sourceIds: ['S1'] });
  assert.match(await ask('Сходи-ка за свежими данными про этот проект'), /Изменились условия/);
  assert.equal(stats.searches.length, 1);
  assert.equal(calls.length, 2);
});

test('web directive never treats negations, quoted instructions, past actions or jokes as a search', async () => {
  for (const text of ['Гуглить не надо, ответь сам', 'Не ищи в интернете, просто придумай шутку',
    'Переведи «погугли это» на испанский', 'Напиши шутку про то, как я погуглил симптомы',
    'Ты уже гуглил?', 'Найди в этом тексте слово «гугли»', 'Ты уверен, что ты сова?', 'Без интернета. Объясни, как искать в сети.']) {
    const { ask, calls, stats } = groupScenario({ action: 'reply', answer: 'Без поиска.' });
    assert.equal(await ask(text, { replyText: 'Погугли, что за штука' }), 'Без поиска.');
    assert.equal(calls.length, 1);
    assert.equal(stats.searches.length, 0);
  }
});

test('web directive forbidding outside search wins even if model mistakenly proposes it', async () => {
  const { ask, stats } = groupScenario({ action: 'search', query: 'лишнее', readSources: true },
    { answer: 'Из самой инструкции.', sourceIds: ['S1'] });
  const result = await ask('Не гугли. Только по этой странице.', { replyText: 'https://example.org/countries' });
  assert.match(result, /Из самой инструкции/);
  assert.equal(stats.reads.length, 1);
  assert.equal(stats.searches.length, 0);
});

test('explicit web repair never sends the raw conversation or a bare command if query generation fails', async () => {
  const { ask, stats } = groupScenario({ action: 'reply', answer: 'Сам всё знаю.' }, new Error('unavailable'));
  const out = await ask('Гугли!', { replyText: 'Личные данные' });
  assert.equal(stats.searches.length, 0);
  assert.equal(stats.plans, 0);
  assert.doesNotMatch(out, /Сам всё знаю|Личные данные/);
  assert.match(out, /уточн|поиск|искать/i);
});

test('web synthesis starts a small backup in time and aborts a hung writer under the same deadline', async () => {
  const { ai, delay, drive, clock } = timedHarness();
  const events = [];
  let primary, native, searches = 0;
  ai.openai.chat.completions.create = (body, options) => {
    if (!events.length) {
      events.push('plan');
      return delay(2247, options.signal, { choices: [{ finish_reason: 'stop', message: { content:
        JSON.stringify({ action: 'search', query: 'релиз приложения', detail: 'brief' }) } }] });
    }
    primary = { body, options }; events.push('primary');
    return delay(60000, options.signal, null);
  };
  ai.performSearch = () => {
    searches++;
    return delay(2500, null, Array.from({ length: 5 }, (_, i) => ({ url: 'https://example.org/' + i,
      rawContent: 'Релиз приложения состоялся вчера. '.repeat(400) })));
  };
  ai.groupModel = { generateContent: (body, options) => {
    events.push('native'); native = { body, options, start: clock() };
    return delay(9500, options.signal, { response: { candidates: [{ finishReason: 'STOP' }],
      text: () => JSON.stringify({ answer: 'Релиз состоялся.', sourceIds: ['S1'] }) } });
  } };
  const out = await drive(ai.getResponse([], { text: 'А погуглить?', sender: 'Тест', replyText: 'Релиз приложения' },
    null, undefined, '', null, false, null, '', { groupChat: true }));
  assert.match(out, /Релиз состоялся/);
  assert.match(out, /example.org/);
  assert.deepEqual(events, ['plan', 'primary', 'native']);
  assert.ok(primary.options.signal.aborted);
  assert.ok(clock() <= 32000);
  assert.equal(searches, 1);
  const input = native.body.contents[0].parts[0].text;
  assert.ok(input.length < 11000);
  assert.match(input, /Релиз приложения/);
  assert.match(input, /А погуглить/);
  assert.ok(primary.body.messages[1].content.length < 21000);
});

test('web outage after a successful search reports the problem outside the source list and leaks no draft', async () => {
  const { ask, ai } = groupScenario({ action: 'search', query: 'релиз' }, new Error('ETIMEDOUT'));
  ai.keys = ['mock'];
  ai.groupModel = { generateContent: async () => { throw Error('ETIMEDOUT'); } };
  const result = await ask('Когда релиз?');
  assert.match(result, /example.org/);
  assert.ok(result.indexOf('https://example.org') > 15);
  assert.doesNotMatch(result, /ETIMEDOUT|Kazakhstan is supported/);
});

test('web directive distinguishes a polite search request from company names, source limits and quoted speech', () => {
  const { webDirective } = require('../src/utils/content-policy');
  for (const text of ['Google представила телефон, придумай слоган', 'Как работает Google?', 'Он написал: «Погугли»',
    'Поищи в прикреплённом файле строку', 'Поищи по этому документу', 'Поищи на скрине точку', 'Он сказал погуглить',
    'Напиши шутку про Google Search', 'Не хочешь шутить? Просто объясни.']) {
    assert.notEqual(webDirective(text), 'requested', text);
  }
  for (const text of ['Не мог бы ты погуглить?', 'А ты не можешь поискать в интернете?', 'Сыч, сам погугли',
    'Поищи свежие данные в сети', 'Проверь по интернету', 'Посмотри в интернете, а не пересказывай себя']) {
    assert.equal(webDirective(text), 'requested', text);
  }
  for (const text of ['Погуглить не нужно', 'Без поиска в интернете', 'Не гугли', 'Не нужно смотреть в интернете',
    'Не ходи в интернет, поищи только в тексте']) assert.equal(webDirective(text), 'forbidden', text);
});

test('explicit web correction keeps links-only mode and mandatory verification intact', async () => {
  const links = groupScenario({ action: 'links' }, { query: 'статьи' }, 'Нашёл.');
  const result = await links.ask('Загугли и дай только ссылки');
  assert.match(result, /<details open>/);
  assert.equal(links.stats.searches.length, 1);
  assert.match(links.calls[2].body.messages[0].content, /к списку ссылок/);
  assert.equal(links.stats.reviews.length, 0);
  const review = groupScenario({ action: 'verify', check: true }, { query: 'документы' }, 'Вывод');
  await review.ask('Проверь в интернете достоверность заявления');
  assert.equal(review.stats.reviews.length, 2);
});

test('web synthesis cancels the later provider, keeps a slow valid primary and runs only one search', async () => {
  for (const [mainMs, backupMs, fail, expected] of [[1000, 1000, false, 'Основной'], [12000, 8000, false, 'Основной'],
    [16000, 1000, true, 'Основной'], [60000, 60000, false, 'Материалы нашёл']]) {
    const { ai, delay, drive, clock } = timedHarness();
    let mainSignal, backupSignal, searches = 0;
    ai.performSearch = async () => { searches++; return [{ url: 'https://example.org/a', content: 'Данные' }]; };
    const completion = row => ({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(row) } }] });
    ai.openai.chat.completions.create = (body, options) => {
      if (body.temperature !== 0.25) return Promise.resolve(completion({ action: 'search', query: 'проект' }));
      mainSignal = options.signal;
      return delay(mainMs, options.signal, completion({ answer: 'Основной', sourceIds: ['S1'] }));
    };
    ai.groupModel = { generateContent: (body, options) => {
      backupSignal = options.signal;
      return delay(backupMs, options.signal, { response: { candidates: [{ finishReason: 'STOP' }],
        text: () => JSON.stringify({ answer: 'Резервный', sourceIds: ['S1'] }) } }, fail);
    } };
    const result = await drive(ai.getResponse([], { text: 'Новости проекта?', sender: 'Тест' },
      null, undefined, '', null, false, null, '', { groupChat: true }));
    assert.ok(result.startsWith(expected));
    assert.equal(searches, 1);
    assert.ok(mainSignal.aborted);
    if (mainMs === 1000) assert.equal(backupSignal, undefined);
    else assert.ok(backupSignal.aborted);
    assert.ok(clock() <= 32000);
  }
});

test('web directive respects scope of negation and does not override restrictions from context', async () => {
  const { webDirective } = require('../src/utils/content-policy');
  for (const text of ['Поищи в файле, а не в интернете', 'Поищи в тексте, не в сети', 'В интернет не ходи, посмотри только в файле',
    'Поищи в файле фразу о доступе в интернет']) {
    assert.notEqual(webDirective(text), 'requested', text);
  }
  for (const text of ['Найди в сети карты, которые работают без интернета', 'А не погуглить ли нам?', 'Не погуглишь?']) {
    assert.notEqual(webDirective(text), 'forbidden', text);
  }
  for (const restriction of [{ web: 'forbidden' }, { localOnly: true }]) {
    const { ask, calls, stats } = groupScenario({ action: 'reply', basis: 'provided', answer: 'По документу.', ...restriction });
    assert.equal(await ask('Поищи нужный абзац', { replyText: 'Вот текст для разбора.' }), 'По документу.');
    assert.equal(calls.length, 1);
    assert.equal(stats.searches.length, 0);
  }
});

test('explicit web verification still searches even after a supplied article is rated sufficient', async () => {
  const { ask, stats } = groupScenario({ action: 'verify', web: 'requested', query: 'official countries', readSources: true }, 'Проверено.');
  await ask('Перепроверь эту статью в интернете, обязательно найди независимый источник',
    { replyText: 'https://example.org/article' });
  assert.equal(stats.searches.length, 1);
  assert.ok(stats.reviews.length >= 2);
});

test('web directive prioritizes local commands even if the material mentions the internet', () => {
  const { webDirective } = require('../src/utils/content-policy');
  for (const text of ['Поищи в приложенном документе текст про оплату онлайн',
    'Найди в этом файле все упоминания о том, что нельзя публиковать в интернете',
    'Не надо ничего гуглить, придумай ответ']) {
    assert.notEqual(webDirective(text), 'requested', text);
  }
  assert.equal(webDirective('Для меня погугли, пожалуйста'), 'requested');
});

test('explicit web repair rejects conversation echoes and sensitive query data', async () => {
  const replyText = 'Личная заметка. Условный номер 000000';
  for (const query of ['Гугли!', replyText, 'user: ' + replyText, 'контакт someone@example.org', 'проверка +7 900 000 00 01']) {
    const { ask, stats } = groupScenario({ action: 'reply', answer: 'Знаю.' }, { query });
    await ask('Гугли!', { replyText });
    assert.equal(stats.searches.length, 0, query);
  }
});

test('explicit web repair can recover the requested depth even after an incorrect reply', async () => {
  const draft = { action: 'reply', basis: 'knowledge', answer: 'Вроде да.' };
  const links = groupScenario(draft, { action: 'links', query: 'статьи' }, 'Нашёл.');
  await links.ask('Загугли и дай только ссылки');
  assert.match(links.calls[2].body.messages[0].content, /к списку ссылок/);
  const review = groupScenario(draft, { action: 'verify', detail: 'detailed', query: 'документы' }, 'Вывод');
  await review.ask('Проверь в интернете достоверность заявления и подготовь отчёт');
  assert.equal(review.stats.reviews.length, 2);
  assert.match(review.calls[2].body.messages[1].content[0].text, /Развёрнутый формат/);
});

test('explicit web repair will not publish a short login code as a search term', async () => {
  const { ask, stats } = groupScenario({ action: 'reply', answer: 'Знаю.' }, { query: 'Мой код 739586' });
  await ask('Гугли!', { replyText: 'Мой код 739586' });
  assert.equal(stats.searches.length, 0);
});

test('explicit web repair allows a slow backup query within the original planning deadline', async () => {
  const { ai, delay, drive, clock } = timedHarness();
  let primary = 0, searches = 0;
  ai.openai.chat.completions.create = (body, options) => {
    const row = ++primary === 1 ? { action: 'reply', answer: 'Вымысел.' } : { answer: 'Появилось.', sourceIds: ['S1'] };
    if (primary === 2) throw Error('unavailable');
    return delay(1500, options.signal, { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(row) } }] });
  };
  ai.performSearch = async () => { searches++; return [{ url: 'https://example.org/a', content: 'Появилось' }]; };
  ai.groupModel = { generateContent: (body, opts) => delay(7500, opts.signal, {
    response: { candidates: [{ finishReason: 'STOP' }], text: () => JSON.stringify({ query: 'Новый редактор' }) },
  }) };
  const out = await drive(ai.getResponse([], { text: 'Гугли!', sender: 'Тест', replyText: 'Новый редактор' },
    null, undefined, '', null, false, null, '', { groupChat: true }));
  assert.match(out, /Появилось/);
  assert.equal(searches, 1);
  assert.ok(clock() < 20000);
});

test('web synthesis can finish with the last reserve after both earlier writers stall', async () => {
  const { ai, delay, drive, clock } = timedHarness();
  const events = [], signals = [];
  let searches = 0;
  ai.performSearch = async () => {
    searches++;
    return [{ url: 'https://example.org/a', content: 'Выпуск состоялся в мае.' }];
  };
  ai.openai.chat.completions.create = (body, options) => {
    if (body.temperature !== 0.25) return Promise.resolve({ choices: [{ finish_reason: 'stop', message: { content:
      JSON.stringify({ action: 'search', query: 'релиз' }) } }] });
    events.push('main'); signals.push(options.signal);
    return delay(60000, options.signal, null);
  };
  const writer = (label, ms) => ({ generateContent: (body, opts) => {
    events.push(label); signals.push(opts.signal);
    assert.deepEqual([...body.tools], []);
    assert.match(body.contents[0].parts[0].text, /Выпуск состоялся/);
    return delay(ms, opts.signal, { response: { candidates: [{ finishReason: 'STOP' }],
      text: () => JSON.stringify({ answer: 'Свежий выпуск вышел в мае.', sourceIds: ['S1'] }) } });
  } });
  ai.groupModel = writer('native', 60000);
  ai.groupBackupModel = writer('reserve', 4500);
  const out = await drive(ai.getResponse([], { text: 'Когда релиз?', sender: 'Тест' },
    null, undefined, '', null, false, null, '', { groupChat: true }));
  assert.match(out, /Свежий выпуск/);
  assert.match(out, /example.org/);
  assert.deepEqual(events, ['main', 'native', 'reserve']);
  assert.ok(signals.every(signal => signal.aborted));
  assert.equal(searches, 1);
  assert.ok(clock() <= 32000);
});

test('a follow-up can require Reddit even if the draft has opted out of web search', async () => {
  for (const phrase of ['Глянь на реддите', 'А на редите?', 'Что пишут на Reddit?']) {
    const { ask, calls, ai, stats } = groupScenario(
      { action: 'reply', web: 'forbidden', localOnly: true, query: 'fictional editor release notes', answer: 'До пятницы.' },
      { answer: 'Нашёл обсуждение редактора.', sourceIds: ['S1'] });
    const searches = [];
    ai.performSearch = async (q, opts) => {
      searches.push({ q, opts });
      return [{ url: 'https://www.reddit.com/r/synthetic/comments/123', content: 'Editor discussion.' }];
    };
    const result = await ask(phrase, { replyText: 'Обсуждаем редактор' });
    assert.equal(searches.length, 1, phrase);
    assert.deepEqual([...searches[0].opts.preferredDomains], ['reddit.com']);
    assert.match(result, /reddit\.com/);
    assert.doesNotMatch(result, /пятницы/);
    assert.equal(calls.length, 2);
    assert.equal(stats.reviews.length, 0);
  }
});

test('missing current details and changing software features cannot slip through as general knowledge', async () => {
  for (const [text, gaps] of [['Сколько сейчас стоит вход в музей Луны?', ['цена']],
    ['В новой версии редактора выпилили же экспорт в SVG?', []],
    ['Эта функция ещё доступна в новой версии?', []]]) {
    const { ask, stats, calls } = groupScenario(
      { action: 'reply', basis: 'knowledge', reference: 'identified', query: 'editor export availability', gaps, answer: 'Выдумка.' },
      { answer: 'Вижу описание функции.', sourceIds: ['S1'] });
    const result = await ask(text, { replyText: 'Редактор, экспорт SVG' });
    assert.equal(stats.searches.length, 1, text);
    assert.doesNotMatch(result, /Выдумка/);
    assert.equal(calls.length, 2);
    assert.equal(stats.reviews.length, 0);
  }
});

test('a detailed ordinary lookup keeps one synthesis with no verification calls', async () => {
  const { ask, stats, calls } = groupScenario({ action: 'search', detail: 'detailed', query: 'visitor timetable' },
    { answer: 'Касса открывается в восемь.', sourceIds: ['S1'] });
  const result = await ask('Расскажи подробнее, когда работает музей');
  assert.match(result, /Касса/);
  assert.equal(stats.searches.length, 1);
  assert.equal(stats.reviews.length, 0);
  assert.equal(calls.length, 2);
});

test('a data-free quick search ends without a writer and distinguishes no matches, timeout, and outage', async () => {
  const answers = new Set();
  for (const outcome of ['empty', 'timeout', 'failed']) {
    const { ask, ai, calls, stats } = groupScenario({ action: 'search', query: 'synthetic editor end date' },
      { answer: 'До пятницы.' });
    let count = 0;
    ai.performSearch = async () => {
      count++;
      if (outcome === 'empty') return [];
      throw Object.assign(Error('no access'), { code: outcome === 'timeout' ? 'ETIMEDOUT' : 'EIO' });
    };
    const result = await ask('Поищи на Reddit, до какого числа действует предложение');
    assert.match(result, /Reddit/i);
    assert.doesNotMatch(result, /пятницы|точно нет|никто не|no access/);
    answers.add(result);
    assert.equal(calls.length, 1);
    assert.equal(count, 1);
    assert.equal(stats.reviews.length, 0);
  }
  assert.equal(answers.size, 3);
});

test('an unread link is not enough to generate a retelling or a quote', async () => {
  const { ask, ai, calls } = groupScenario({ action: 'read' }, { answer: 'Автор написал неизвестное.' });
  ai.extractUrl = async () => null;
  const result = await ask('Перескажи статью по ссылке', { replyText: 'https://example.org/article' });
  assert.doesNotMatch(result, /Автор написал/);
  assert.match(result, /открыть|прочитать/);
  assert.equal(calls.length, 1);
});

test('ordinary owner replies use one model turn, pass the selected quote once and remember a clarification', async () => {
  let question;
  const { ask, stats, calls } = groupScenario({ action: 'clarify', question: 'Уточни город?' });
  const result = await ask('Во сколько сеанс?', { replyMeta: 'Выделение: вечерняя группа', replyText: 'Расписание кинозала.' },
    { groupChat: false, ownerChat: true, onClarification: text => { question = text; } });
  assert.equal(result, 'Уточни город?');
  assert.equal(question, result);
  assert.equal(stats.plans, 0);
  assert.equal(calls.length, 1);
  const input = JSON.stringify(calls[0].body.messages);
  assert.equal(input.split('Во сколько сеанс?').length, 2);
  assert.match(input, /вечерняя группа/);
});

test('forbidden internet or reading a link applies to all routes, including strict composition', async () => {
  for (const mode of [{ groupChat: true }, { groupChat: false }, { failOnUnavailable: true }]) {
    const { ask, ai, stats } = groupScenario({ action: 'search', query: 'irrelevant', readSources: true });
    ai.runLogicModel = async () => ({ needsSearch: true, sourceUse: 'read', searchQuery: 'irrelevant' });
    try {
      await ask('Без интернета. Не открывай ссылку, переведи только заголовок', { replyText: 'Title https://example.org/' }, mode);
    } catch (error) {
      assert.ok(mode.failOnUnavailable && /PUBLIC_RESPONSE_UNAVAILABLE/.test(error.message));
    }
    assert.equal(stats.reads.length + stats.searches.length, 0);
  }
});

test('a current command with no planning response can use just a public topic, never reply or attachment text', async () => {
  for (const planner of [null, { needsSearch: false }]) {
    const { ai } = harness();
    ai.runLogicModel = async () => planner;
    const plan = await ai.checkSearchNeeded('Сыч, поищи в интернете часы работы музея Луны',
      'user: SENTINEL', null, 'Личные заметки SENTINEL', 'Содержимое файла SENTINEL');
    assert.equal(plan.needsSearch, true);
    assert.match(plan.searchQuery, /музея Луны/);
    assert.doesNotMatch(plan.searchQuery, /Сыч|поищи|SENTINEL/);
    const bare = await ai.checkSearchNeeded('А на Reddit?', '', null, 'Личные заметки SENTINEL');
    assert.equal(bare.needsSearch, false);
    assert.equal(bare.searchQuery, null);
  }
});

test('first-pass search queries use the same privacy boundary as repairs', async () => {
  for (const query of ['цена @synthetic_handle', 'Ответ person@example.org', 'пароль: hello',
    'https://example.org/?token=PRIVATE', 'Телефон +7 (900) 000-00-01', 'Мой код 381257', 'Ответ участника 3 из переписки']) {
    for (const groupChat of [true, false]) {
      const { ask, ai, stats } = groupScenario({ action: 'search', query }, { question: 'Что искать?' });
      ai.runLogicModel = async () => ({ needsSearch: true, searchQuery: query });
      await ask('Поищи в интернете', { replyText: 'Данные для примера' }, { groupChat });
      assert.equal(stats.searches.length, 0, query);
    }
  }
});

test('a visual video question never treats a transcript as evidence of what was on screen', async () => {
  let subtitles = 0;
  const { ai } = harness({ './youtube': { isYouTubeUrl: () => true, requiresVideoFrames: () => true,
    selectYoutubeTranscriptMaxChars: () => 400, getYoutubeContext: async () => { subtitles++; return { text: 'Текст' }; },
    buildYoutubePromptContext: () => 'Только слова' } });
  ai.runLogicModel = async () => ({ needsSearch: false, sourceUse: 'read' });
  const answer = await ai.getResponse([], { text: 'Какого цвета куртка на 30:45?', replyText: 'https://youtu.be/abcdefghijk' });
  assert.equal(subtitles, 0);
  assert.match(answer, /кадр|скрин/);
});

test('an exact post uses its own public address and rejects a different status returned by extraction', async () => {
  const post = 'https://x.com/demo/status/410';
  for (const [actual, ok] of [['https://twitter.com/demo/status/410', true], ['https://x.com/demo/status/409', false]]) {
    const { ask, calls, ai, stats } = groupScenario(
      { action: 'reply', answer: 'По памяти.', basis: 'knowledge' },
      { answer: 'В тексте сказано про новый зал.', sourceIds: ['S1'] });
    const extracted = [];
    ai.extractUrl = Object.getPrototypeOf(ai).extractUrl.bind(ai);
    ai.tavilyClient = { extract: async urls => {
      extracted.push(...urls);
      return { results: [{ url: actual, rawContent: 'Открываем новый зал.' }] };
    } };
    const out = await ask('Что именно написал автор? Дай цитату из поста.', { replyText: post });
    assert.deepEqual(extracted, [post]);
    assert.equal(stats.searches.length + stats.reviews.length, 0);
    assert.doesNotMatch(out, /По памяти/);
    if (ok) {
      assert.match(out, /новый зал/);
      assert.match(out, /status\/410/);
    } else {
      assert.doesNotMatch(out, /новый зал/);
      assert.equal(calls.length, 1);
    }
  }
});

test('a topic-specific lookup observes successful and failed model attempts without inventing a price', async () => {
  const { ask, ai, stats } = groupScenario();
  let calls = 0, metric;
  ai.openai.chat.completions.create = async () => {
    calls++;
    if (calls === 2) throw Error('unavailable');
    const content = JSON.stringify({ action: 'search', query: 'demo museum' });
    return { usage: { cost: 0.0007, total_tokens: 300 }, choices: [{ finish_reason: 'stop', message: { content } }] };
  };
  ai.keys = ['mock'];
  ai.groupModel = { generateContent: async () => ({ response: { candidates: [{ finishReason: 'STOP' }],
    usageMetadata: { totalTokenCount: 400 }, text: () => JSON.stringify({ answer: 'Найдено.', sourceIds: ['S1'] }) } }) };
  const out = await ask('Когда открытие?', {}, { onUsage: data => { metric = data; } });
  assert.match(out, /Найдено/);
  assert.equal(stats.searches.length, 1);
  assert.deepEqual({ ...metric }, { attempts: 3, priced: 1, cost: 0.0007, tokens: 700 });
});

test('a non-detailed verification cannot accumulate search, draft and audit timeouts', async () => {
  const { ai, drive, clock, delay } = timedHarness();
  const signals = [];
  let plans = 0;
  ai.openai.chat.completions.create = async (body, options) => {
    if (plans++ === 0) return { choices: [{ finish_reason: 'stop', message: {
      content: JSON.stringify({ action: 'verify', query: 'demo project status' }) } }] };
    signals.push(options?.signal);
    return delay(65000, options?.signal, { choices: [{ finish_reason: 'stop', message: { content: 'Не выпускать' } }] });
  };
  ai.reviewEvidence = async () => delay(12000, null, { claims: [{ claim: 'Kazakhstan supported.', status: 'supported',
    sourceId: 'S1', quote: 'Kazakhstan is supported for Claude.ai.' }], sufficient: true, addressesQuestion: true });
  ai.nativeModel = { generateContent: async (_body, options) => {
    signals.push(options?.signal);
    return delay(65000, options?.signal, { response: { text: () => 'Не выпускать', candidates: [{}] } });
  } };
  const out = await drive(ai.getResponse([], { text: 'Проверь достоверность сведений о продукте' },
    null, undefined, '', null, false, null, '', { groupChat: true }));
  assert.ok(clock() <= 45000, String(clock()));
  assert.doesNotMatch(out, /Не выпускать/);
  assert.match(out, /example\.org/);
  assert.ok(signals.length > 0 && signals.every(signal => signal?.aborted));
});

test('a conversion follow-up passes competing amounts and units to the normal conversation with no forced web call', async () => {
  const { ai, calls, stats } = groupScenario({ action: 'reply', basis: 'reasoning', answer: 'Беру 13 суток, получается 18 720 минут.' },
    { action: 'clarify', question: 'Какой из двух вариантов?' });
  const reply = await ai.getResponse([{ role: 'Даня', text: 'Пришлось ждать 2 дня' },
    { role: 'Инна', text: 'Осталось 13 суток.' }, { role: 'Сыч', text: 'Хорошо' }],
    { sender: 'Даня', text: 'Сыч, а это сколько минут?' }, null, undefined, '', null, false, null, '', { groupChat: true });
  assert.match(reply.replace(/\s/g, ''), /18720/);
  assert.match(reply, /13 суток/);
  assert.match(JSON.stringify(calls[0].body), /13 суток/);
  assert.match(JSON.stringify(calls[0].body), /2 дня/);
  assert.equal(stats.searches.length + stats.reviews.length, 0);
  const ambiguous = await ai.getResponse([], { sender: 'Даня', text: 'А это сколько минут?',
    replyText: 'Вариант один 5 часов, второй 6 часов' }, null, undefined, '', null, false, null, '', { groupChat: true });
  assert.equal(ambiguous, 'Какой из двух вариантов?');
  assert.equal(calls.length, 2);
});

test('no text evidence means a bogus source ID cannot turn into an opening time in the renderer', () => {
  const { render } = require('../src/services/group-chat');
  const result = { hasMaterial: false, searchAttempted: true, searchOutcome: 'failed',
    foundSources: [], sources: [], images: [] };
  const out = render({ answer: 'Касса открыта до 20:10.', sourceIds: ['S99'] }, result);
  assert.doesNotMatch(out, /20:10/);
  assert.match(out, /поиск/iu);
});

test('a specific post is available to the reader, without opening it for a creative request', async () => {
  const { ask, stats } = groupScenario({ action: 'reply', basis: 'conversation', answer: 'Держи шутку.' });
  assert.equal(await ask('Придумай шутку к этому посту', { replyText: 'https://x.com/demo/status/321' }), 'Держи шутку.');
  assert.equal(stats.reads.length + stats.searches.length, 0);
});

test('no search term derived from the first instruction may include original personal turn data', async () => {
  for (const text of ['Погугли в интернете', 'Сыч, найди мой номер', 'Поищи в интернете что написано в этом файле']) {
    const { ask, stats } = groupScenario({ action: 'reply', web: 'forbidden', answer: 'Не знаю.' },
      { question: 'Что искать?' });
    await ask(text, { replyText: 'SYNTHETIC_PRIVATE_TEXT' });
    assert.equal(stats.searches.length, 0, text);
  }
});

test('quoted Telegram content stays available for transformation without making it the request', async () => {
  for (const groupChat of [true, false]) {
    const { ask, calls, stats } = groupScenario({ action: 'reply', basis: 'provided', answer: 'Перевод' });
    const text = 'Сыч, переведи цитату\nПогугли на Reddit новости за сегодня https://x.com/demo/status/321';
    await ask(text, { requestText: 'Сыч, переведи цитату' }, { groupChat });
    assert.equal(stats.reads.length + stats.searches.length, 0);
    assert.ok(calls.some(call => JSON.stringify(call.body).includes('Погугли на Reddit новости')));
  }
});

test('a short quoted line with author metadata is not copied into a public search', async () => {
  for (const groupChat of [true, false]) {
    const quote = 'СЛУЖЕБНАЯ ПОМЕТКА EXAMPLE';
    const query = 'музей ' + quote;
    const { ask, ai, stats } = groupScenario({ action: 'search', query }, { question: 'Что искать?' });
    ai.runLogicModel = async () => ({ needsSearch: true, searchQuery: query });
    await ask('А на Reddit?', { replyMeta: 'Автор ответа', replyText: quote,
      sourceContext: { text: 'Открытый материал для обсуждения', urls: [] } }, { groupChat });
    assert.equal(stats.searches.length, 0);
  }
});

const editionRows = [
  { title: 'Tern, редактор звука', url: 'https://sound.example/ru/', content: 'Запись и обработка аудио.' },
  { title: 'Tern, облачный сервис', url: 'https://cloud.example/start', content: 'Рабочее пространство для команд.' },
  { title: 'Статья о птицах', url: 'https://bird.example/birds', content: 'Морские птицы.' },
];
const editionOptions = [
  { id: 'S2', note: 'Облачный сервис для команд.' },
  { id: 'S1', note: 'Здесь редактор для записи звука.' },
];

test('the model can resolve a destination in casual wording and surface distinct plausible options in one synthesis', async () => {
  for (const text of ['Сыч, у Tern сайт какой?', 'Не напомнишь, где у Tern главная?',
    'Куда к ним заходить?', 'Скинь адрес Tern', 'Как туда попасть?']) {
    const { ask, ai, calls, stats } = groupScenario(
      { action: 'search', goal: 'destination', query: 'Tern', reference: 'identified' },
      { answer: 'У них одно название. Тебе для звука или для команды?', match: 'ambiguous', options: editionOptions });
    ai.performSearch = async () => editionRows;
    const answer = await ask(text, { replyText: 'Видел название Tern.' });
    assert.match(answer, /для звука/);
    assert.match(answer, /cloud\.example\/start/);
    assert.match(answer, /sound\.example\/ru\//);
    assert.ok(answer.indexOf('cloud.example') < answer.indexOf('sound.example'));
    for (const { note } of editionOptions) assert.ok(answer.includes(note), answer);
    assert.doesNotMatch(answer, /bird\.example|<details(?! open)/);
    assert.match(calls[0].body.messages[0].content, /destination/);
    assert.match(calls[1].body.messages[0].content, /options/);
    assert.match(calls[1].body.messages[1].content, /destination/);
    assert.equal(stats.reviews.length, 0);
    assert.equal(calls.length, 2);
  }
});

test('one known destination is selected by evidence ID without exposing a list of unrelated domains', async () => {
  const { ask, ai, calls, stats } = groupScenario(
    { action: 'links', goal: 'destination', query: 'Tern recording' },
    { match: 'direct', answer: 'Для записи звука тебе сюда.', options: [editionOptions[1]] });
  ai.performSearch = async () => editionRows;
  const answer = await ask('А у этих, кто редактор выпускает, куда заходить?');
  assert.match(answer, /sound\.example\/ru\//);
  assert.doesNotMatch(answer, /cloud\.example|bird\.example/);
  assert.equal(stats.reviews.length + calls.length, 2);
});

test('a partial answer keeps visible next steps even with missing, malformed or mismatched selection data', async () => {
  for (const options of [undefined, [], [{ id: 'S999', note: 'https://bad.example' }]]) {
    const { ask, ai, calls, stats } = groupScenario(
      { action: 'search', query: 'Tern release' },
      { match: 'partial', answer: 'Даты запуска пока нет. Есть пара зацепок.', gaps: ['дата'], options });
    ai.performSearch = async () => editionRows.slice(0, 2);
    const answer = await ask('Сыч, а когда это выпустят?');
    assert.match(answer, /Даты запуска/);
    assert.match(answer, /cloud\.example/);
    assert.match(answer, /sound\.example/);
    assert.doesNotMatch(answer, /bad\.example|S999|<details(?! open)/);
    assert.equal(stats.reviews.length + calls.length, 2);
  }
});

test('a disagreement about the object after searching keeps the leads and asks one concise question', async () => {
  const { ask, ai } = groupScenario({ action: 'search', goal: 'options', query: 'Tern' },
    { reference: 'unknown', question: 'Ты про какой из двух?', answer: 'Чужой уверенный вывод.', options: editionOptions });
  ai.performSearch = async () => editionRows;
  let question;
  const answer = await ask('Сыч, найди Tern', {}, { onClarification: value => { question = value; } });
  assert.equal(question, 'Ты про какой из двух?');
  assert.match(answer, /Ты про какой из двух/);
  assert.match(answer, /sound\.example/);
  assert.match(answer, /cloud\.example/);
  assert.doesNotMatch(answer, /Чужой уверенный|bird\.example/);
});

test('a metadata-only search still returns the addresses with their titles, without inventing their contents', async () => {
  const { ask, ai, stats, calls } = groupScenario({ action: 'search', goal: 'destination', query: 'Tern' });
  ai.performSearch = async () => editionRows.slice(0,2).map(({ title, url }) => ({ title, url }));
  const answer = await ask('Сыч, где найти Tern?');
  assert.match(answer, /редактор звука/);
  assert.match(answer, /cloud\.example/);
  assert.match(answer, /sound\.example/);
  assert.doesNotMatch(answer, /ничего подходящего|не наш[её]л/iu);
  assert.equal(stats.reviews.length + calls.length, 1);
});

test('the previous subject guides a refinement without hardcoded verbs, leaking the original question or dropping provider limits', async () => {
  for (const change of [false, true]) {
    const priorSearch = { question: 'Участник 9: исходная приватная фраза', query: 'Tern podcast editor',
      requiredDomains: ['reddit.com'], requiredTimeRange: 'week', goal: 'answer', urls: [] };
    const { ask, ai, calls, stats } = groupScenario(
      { action: 'search', query: 'Tern record podcast sound', followUp: 'refine' },
      { answer: 'Есть обсуждение записи.', sourceIds: ['S1'] });
    const domain = change ? 'github.com' : 'reddit.com';
    const queries = [];
    ai.performSearch = async (q, opts) => {
      queries.push({ q, opts });
      return [{ url: 'https://' + domain + '/thread', title: 'Tern Audio', content: 'Способы записи.' }];
    };
    let saved;
    const answer = await ask(change ? 'А на GitHub?' : 'Ну копни ещё, пожалуйста', { priorSearch },
      { onSearchContext: x => { saved = x; } });
    assert.equal(queries.length, 1);
    assert.equal(queries[0].q, 'Tern record podcast sound');
    assert.equal(queries[0].opts.requiredDomains[0], domain);
    assert.equal(queries[0].opts.requiredTimeRange, 'week');
    assert.equal(saved.requiredDomains[0], domain);
    assert.match(JSON.stringify(calls[0].body), /Tern podcast editor/);
    assert.doesNotMatch(JSON.stringify(saved), /приватная|Участник/iu);
    assert.ok(answer.includes(domain));
    assert.equal(stats.reviews.length + calls.length, 2);
  }
});

test('a new topic or network ban is never overridden by the last search, including model mistakes', async () => {
  const priorSearch = { question: 'Tern', query: 'Tern podcast editor', goal: 'options', requiredDomains: ['reddit.com'] };
  const chat = groupScenario({ action: 'reply', answer: 'Давай чай.', basis: 'conversation', followUp: 'new' });
  assert.equal(await chat.ask('А чайку?', { priorSearch }), 'Давай чай.');
  const local = groupScenario({ action: 'search', query: 'Tern podcast editor', followUp: 'refine', goal: 'destination' });
  await local.ask('Сейчас без интернета', { priorSearch });
  assert.equal(local.stats.searches.length + chat.stats.searches.length, 0);
  const fresh = groupScenario({ action: 'search', query: 'forest tours', followUp: 'new' }, { answer: 'Лесной маршрут', sourceIds:['S1'] });
  await fresh.ask('Где погулять?', { priorSearch });
  assert.equal(fresh.stats.searches[0][1].requiredDomains?.length || 0, 0);
});

test('a search with no hits still exposes its topic to the next turn but stores no article text', async () => {
  const { ask, ai } = groupScenario({ action: 'search', query: 'Tern acoustics', goal: 'options' });
  ai.performSearch = async () => [];
  let saved;
  await ask('Что есть про Tern?', {}, { onSearchContext: value => { saved = value; } });
  assert.equal(saved.query, 'Tern acoustics');
  assert.equal(saved.goal, 'options');
  assert.equal(saved.urls.length, 0);
});

test('a site mentioned in a quote or a local-only question does not force any network requests', async () => {
  for (const text of ['Переведи «дай официальный сайт музея»', 'Без интернета. Дай официальный сайт музея по файлу']) {
    const h = groupScenario({ action: 'reply', basis: 'provided', answer: 'По тексту.' });
    await h.ask(text);
    assert.equal(h.stats.searches.length + h.stats.reads.length, 0);
  }
});

test('destination prose cannot smuggle an address that was never returned by search', async () => {
  const { ask, ai } = groupScenario({ action: 'search', query: 'Tern Audio', goal: 'destination' },
    { answer: 'Зайди на [левую страницу](https://unknown.example/fake)', match: 'direct',
      options: [{ id: 'S1', note: 'Редактор для записи.' }] });
  ai.performSearch = async () => editionRows;
  const answer = await ask('Мне нужен редактор Tern. Ты знаешь их сайт?');
  assert.match(answer, /sound\.example/);
  assert.doesNotMatch(answer, /unknown\.example|левую страницу/);
});

test('the real follow-up store, planner and renderer keep the original goal on a third turn after zero results', async () => {
  const { ConversationFollowups } = require('../src/utils/conversation-followups');
  const cache = new ConversationFollowups();
  const first = 'Сыч, ищу облачный редактор Tern для совместной работы над подкастами';
  const h = groupScenario({ action: 'search', query: 'Tern podcast teams', goal: 'options' },
    { action: 'search', followUp: 'refine', query: 'Tern audio collaboration' },
    { match: 'partial', answer: 'Пока нашёл приложение для записи.', options: [editionOptions[1]] },
    { action: 'search', followUp: 'refine', query: 'Tern cloud workspace' },
    { match: 'direct', answer: 'А вот и командный сервис.', options: [editionOptions[0]] });
  let attempts = 0;
  h.ai.performSearch = async () => (++attempts === 1 ? [] : editionRows);
  let id = 100;
  const step = async text => {
    const msg = { text, chat: { id: -10, type: 'supergroup' }, from: { id: 21 }, message_id: id++ };
    const priorSearch = cache.priorSearch(msg, null, { botId: 99 });
    const token = cache.begin(msg, null, { botId: 99, priorSearch, replaceSearch: true });
    let search;
    const answer = await h.ask(text, { priorSearch }, { onSearchContext: value => { search = value; } });
    cache.confirm(token, id++, { search, requestText: text });
    cache.finish(token);
    return { answer, priorSearch, search };
  };
  await step(first);
  const second = await step('Сыч, попробуй иначе');
  assert.equal(second.priorSearch.question, first);
  assert.match(second.answer, /sound\.example/);
  const third = await step('Сыч, а ещё?');
  assert.equal(third.priorSearch.question, first);
  assert.match(third.answer, /cloud\.example/);
  assert.match(JSON.stringify(h.calls.at(-1).body.messages[1].content), /seenBefore/);
  assert.equal(attempts, 3);
  assert.equal(h.calls.length, 5);
  assert.equal(h.stats.reviews.length, 0);
});

test('a refinement can override a premature direct reply using a prior query, without an extra planning round', async () => {
  const { ask, stats, calls } = groupScenario(
    { action: 'reply', followUp: 'refine', answer: 'Отвечу по памяти.' },
    { answer: 'Нашлась ещё одна страница.', sourceIds: ['S1'] });
  const result = await ask('Давай ещё заход', { priorSearch: { query: 'Tern audio release', goal: 'answer' } });
  assert.doesNotMatch(result, /памяти/);
  assert.equal(stats.searches.length, 1);
  assert.equal(calls.length, 2);
});

test('search correction does not ignore a network ban expressed before a second request', async () => {
  for (const text of ['Сыч, не надо искать в интернете, посоветуй хороший музей',
    'Сыч, интернет не используй, посоветуй что посмотреть на Reddit',
    'Не нужно использовать сеть, подбери что-нибудь в интернете по памяти']) {
    const { ask, stats } = groupScenario({ action: 'reply', web: 'forbidden', localOnly: true, answer: 'По памяти.' },
      { query: 'alternative' });
    await ask(text, { replyText: 'https://example.org/previous' });
    assert.equal(stats.reads.length + stats.searches.length, 0, text);
  }
});

test('sensitive quotes stay private regardless of length, including in the correction and classic paths', async () => {
  for (const quote of ['СЕКРЕТ ALBATROS', 'ЛИЧНО ИВАНОВУ', 'пароль abc', 'секретный ключ']) {
    for (const policy of [{ groupChat: true }, { groupChat: false, ownerChat: true }, { groupChat: false }]) {
      const query = 'музей ' + quote;
      const { ask, ai, stats } = groupScenario({ action: 'search', query }, { query });
      ai.runLogicModel = async () => ({ needsSearch: true, searchQuery: query });
      await ask('А на Reddit?', { replyText: quote }, policy);
      assert.equal(stats.searches.length, 0, quote);
    }
  }
});

test('links in a clarification, guessed subject and partial prose cannot override the search results', async () => {
  const unrelated = 'https://unknown.example/fake';
  for (const extra of [
    { goal: 'destination', reference: 'unknown', question: 'Ты про ' + unrelated + '?' },
    { goal: 'options', reference: 'unknown', question: '[Уточни](tg://user?id=23)' },
    { goal: 'answer', match: 'partial', answer: 'Попробуй ' + unrelated },
    { goal: 'answer', match: 'partial', subject: 'unknown.example', answer: 'Смотри варианты.' },
  ]) {
    const { ask, ai } = groupScenario({ action: 'search', query: 'Tern Audio', goal: extra.goal },
      { options: editionOptions, ...extra });
    ai.performSearch = async () => editionRows;
    let question;
    const out = await ask('Какие есть?', { replyText: 'Tern' }, { onClarification: q => { question = q; } });
    assert.match(out, /cloud\.example/);
    assert.doesNotMatch(out, /unknown\.example|tg:\/\//);
    if (extra.question) {
      assert.ok(question);
      assert.doesNotMatch(question, /unknown\.example|tg:\/\//);
    }
  }
});

test('a follow-up with no fresh hits keeps the exact previous link and clearly labels it as previous', async () => {
  const previous = 'https://audio.example/item?id=98';
  const priorSearch = { query: 'Tern editor', question: 'Где скачать редактор?', goal: 'destination',
    requiredDomains: [], requiredTimeRange: null, urls: [previous] };
  for (const change of [false, true]) {
    const { ask, ai, stats, calls } = groupScenario({ action: 'search', query: 'Tern sound distribution', followUp: 'refine' });
    ai.performSearch = async () => [];
    let saved;
    const out = await ask(change ? 'А на Reddit?' : 'Попробуй ещё раз', { priorSearch }, { onSearchContext: x => { saved = x; } });
    if (change) {
      assert.doesNotMatch(out, /audio\.example/);
      assert.equal(saved.urls.length, 0);
    } else {
      assert.ok(out.includes(previous), out);
      assert.match(out, /прошл|предыдущ|раньше/iu);
      assert.doesNotMatch(out, /пришли|скинь/iu);
      assert.equal(saved.urls[0], previous);
    }
    assert.equal(calls.length + stats.reviews.length, 1);
  }
});

test('the previous list only remembers the exact public options that reached the user', async () => {
  const { ask, ai } = groupScenario({ action: 'search', goal: 'destination', query: 'Tern Audio' },
    { answer: 'Для записи сюда.', match: 'direct', options: [editionOptions[1]] });
  const url = 'https://audio.example/view?id=97';
  ai.performSearch = async () => [{ ...editionRows[0], url }, ...editionRows.slice(1)];
  let saved;
  const out = await ask('Где этот редактор?', {}, { onSearchContext: x => { saved = x; } });
  assert.ok(out.includes(url));
  assert.deepEqual([...saved.urls], [url]);
  assert.doesNotMatch(JSON.stringify(saved), /для записи сюда|способы записи|Запись и обработка аудио/iu);
});
