const assert = require('node:assert/strict');
const test = require('node:test');
const evidence = require('../src/utils/profile-evidence');

const messages = [
  { userId: 1, messageId: 11, name: 'А', text: 'Я люблю шахматы. Маша живёт в Казани.', date: 1791700000 },
  { userId: 2, messageId: 12, name: 'Б', text: 'Я живу в Казани.' },
  { userId: 1, messageId: 13, name: 'А', text: 'Меня зовут Пётр.', isForwarded: true },
];

test('partial evidence retains the whole sentence with negation, conditions and time', () => {
  for (const [source, quote, expected] of [
    ['Я не люблю кофе.', 'люблю кофе', 'Я не люблю кофе.'],
    ['Раньше я жил в Уфе, теперь в Омске.', 'я жил в Уфе', 'Раньше я жил в Уфе, теперь в Омске.'],
    ['Привет! Если всё получится, я поеду в Омск. А ты?', 'я поеду в Омск', 'Если всё получится, я поеду в Омск.'],
    ['Я не\nлюблю кофе.', 'люблю кофе', 'Я не\nлюблю кофе.'],
  ]) {
    const result = evidence.validateProfileUpdates({ 1: { evidence: [{ messageId: 7, quote }] } },
      [{ userId: 1, messageId: 7, text: source, date: 1791700000 }]);
    assert.deepEqual(result[1].factEvidence, [{ userId: '1', messageId: '7', quote: expected, date: 1791700000 }]);
  }
});

test('an ambiguous or overlong sentence cannot become a misleading fragment', () => {
  const proposal = { 1: { evidence: [{ messageId: 7, quote: 'люблю кофе' }] } };
  for (const input of [
    { text: 'Я люблю кофе. А ты говоришь, что я не люблю кофе.' },
    { text: 'Я не люблю кофе. '.repeat(2) },
    { text: 'Я ' + 'очень '.repeat(120) + 'не люблю кофе.' },
    { text: 'Я люблю кофе.', forward_origin: { type: 'user' } },
    { text: 'Я люблю кофе.', forward_from_chat: { id: -10 } },
  ]) {
    assert.deepEqual(evidence.validateProfileUpdates(proposal, [{ userId: 1, messageId: 7, ...input }]), {});
  }
});

test('newer explicit corrections replace conflicting self-reports without erasing unrelated evidence', () => {
  const q = (n, quote) => ({ userId: '1', messageId: String(n), quote });
  const first = [q(20, 'Я живу в Уфе.'), q(21, 'Я люблю кофе.'), q(22, 'Я люблю шахматы.')];
  const corrections = [q(24, 'Уже не живу в Уфе.'), q(25, 'Я больше не люблю кофе.')];
  const merged = evidence.mergeProfileEvidence(first, corrections, 1);
  assert.deepEqual(merged, [first[2], ...corrections]);
  assert.deepEqual(evidence.mergeProfileEvidence(merged, first, 1), merged, 'late older observations must not resurrect stale facts');
  assert.deepEqual(evidence.mergeProfileEvidence([first[0]], [q(29, 'Теперь я живу в Омске.')], 1),
    [q(29, 'Теперь я живу в Омске.')]);
  for (const quote of ['Раньше я жил в Уфе, теперь в Омске.', 'Я переехала в Казань.',
    'Я больше не живу в Уфе, я переехал в Казань.']) {
    assert.deepEqual(evidence.mergeProfileEvidence([first[0]], [q(29, quote)], 1), [q(29, quote)], quote);
  }
  const house = q(19, 'Я живу в доме с садом.');
  assert.deepEqual(evidence.mergeProfileEvidence([house], [first[0]], 1), [house, first[0]]);
  const profile = evidence.profileSourceData({ userId: '1', factEvidence: [...first, ...corrections], location: 'Уфа' });
  assert.deepEqual(profile.selfReports, merged);
  assert.notEqual(profile.unverifiedLegacy.location, 'Уфа');
  for (const neutral of ['Я не живу в Омске.', 'Если я живу в Омске, что с налогами?', 'А я живу в Омске?',
    'Мой друг сказал: «Я живу в Омске».', 'Раньше я жил в Омске.']) {
    const kept = evidence.mergeProfileEvidence(first, [q(30, neutral)], 1);
    assert.ok(kept.some(item => item.messageId === '20'), neutral);
  }
});

test('background events are bound to the author and message, never to model biographies or absolute scores', () => {
  const result = evidence.validateProfileUpdates({
    1: { relationship: 100, events: [{ messageId: 11, delta: 1, attitude: 'Помогает чату' },
      { messageId: 12, delta: -3 }, { messageId: 13, delta: 3 }, { messageId: 999, delta: 3 }] },
    2: { events: [{ messageId: 12, delta: -1 }] },
    999: { events: [{ messageId: 11, delta: 3 }] },
  }, messages);
  assert.deepEqual(result, {
    1: { relationshipEvents: [{ messageId: 11, delta: 1, attitude: 'Помогает чату' }] },
    2: { relationshipEvents: [{ messageId: 12, delta: -1 }] },
  });
});

test('duplicate, private, fractional and oversized background events cannot change reputation', () => {
  const input = [...messages, { userId: 1, messageId: 14, text: 'Личное', reputationEligible: false }];
  assert.deepEqual(evidence.validateProfileUpdates({ 1: { events: [
    { messageId: 11, delta: 1 }, { messageId: 11, delta: -1 },
    { messageId: 14, delta: 3 }, { messageId: 13, delta: 0.5 }, { messageId: 999, delta: 4 },
  ] } }, input), {});
});

test('batch accepts only exact quotations owned by the target and strips invented fields', () => {
  const result = evidence.validateProfileUpdates({
    1: { facts: 'Живёт в Риме.', realName: 'Цезарь', location: 'Рим', relationship: 52, evidence: [
      { messageId: 11, quote: 'Я люблю шахматы.', date: 'invented' },
      { messageId: 11, quote: 'Я люблю покер.' },
      { messageId: 12, quote: 'Я живу в Казани.' },
      { messageId: 13, quote: 'Меня зовут Пётр.' },
      { messageId: 999, quote: 'Пустота' },
    ] },
    999: { relationship: 10, evidence: [{ messageId: 11, quote: 'Я люблю шахматы.' }] },
  }, messages, { 1: { relationship: 50 } });
  assert.deepEqual(result, { 1: { factEvidence: [
    { userId: '1', messageId: '11', quote: 'Я люблю шахматы.', date: 1791700000 },
  ] } });
});

test('ambiguous message IDs, malformed updates and oversized evidence fail closed', () => {
  for (const input of [null, [], 'bad']) assert.deepEqual(evidence.validateProfileUpdates(input, messages, {}), {});
  const duplicateId = [...messages, { userId: 2, messageId: 11, text: 'Я люблю шахматы.' }];
  assert.deepEqual(evidence.validateProfileUpdates({ 1: { evidence: [{ messageId: 11, quote: 'Я люблю шахматы.' }] } }, duplicateId, {}), {});
  const long = 'x'.repeat(601);
  assert.deepEqual(evidence.validateProfileUpdates({ 1: { evidence: [{ messageId: 1, quote: long }] } }, [{ userId: 1, messageId: 1, text: long }], {}), {});
  assert.deepEqual(evidence.normalizeProfileMessages([{ userId: 1, messageId: 1, text: 'x'.repeat(8001) }]), []);
});

test('evidence merging is bounded, deduplicates identity and never changes quotations', () => {
  const first = { userId: '1', messageId: '1', quote: 'Я люблю шахматы.' };
  assert.deepEqual(evidence.mergeProfileEvidence([first], [first, { ...first, userId: '2' }], 1), [first]);
  const entries = Array.from({ length: 60 }, (_, index) => ({ userId: '1', messageId: String(index + 1), quote: `Моё сообщение ${index}` }));
  const bounded = evidence.mergeProfileEvidence([], entries);
  assert.equal(bounded.length, 40);
  assert.equal(bounded.at(-1).messageId, '60');
  assert.deepEqual(evidence.mergeProfileEvidence([], [{ ...first, quote: '' }, { ...first, quote: 'x'.repeat(601) }]), []);
});

test('profile context preserves source ownership while fallback never dumps quotes or unverified biography', () => {
  const profile = { userId: 1, relationship: 0, facts: 'Живёт в Риме.', location: 'Рим', realName: 'Цезарь', factEvidence: [
    { userId: '1', messageId: '11', quote: 'Я люблю шахматы.' },
    { userId: '2', messageId: '12', quote: 'Я космонавт.' },
  ] };
  const context = evidence.profileContext(profile);
  assert.match(context, /НЕПРОВЕРЕННАЯ СТАРАЯ ПАМЯТЬ/);
  assert.match(context, /слова пользователя/);
  assert.match(context, /Живёт в Риме/);
  assert.doesNotMatch(context, /Я космонавт/);
  assert.equal(evidence.profileSourceData(profile).relationship, 0);
  const fallback = evidence.conservativeProfileDescription(profile, 'Тест');
  assert.match(fallback, /0\/100/);
  assert.doesNotMatch(fallback, /Я люблю шахматы|Живёт в Риме|Цезарь|Я космонавт/);
  const failed = evidence.conservativeProfileDescription(profile, 'Тест', 'unavailable');
  assert.match(failed, /0\/100/);
  assert.match(failed, /сбой/);
  assert.doesNotMatch(failed, /Я люблю шахматы|Живёт в Риме|Цезарь|Я космонавт|мало реплик/);
});

test('deterministic profile header preserves zero and safely renders account names', () => {
  const header = evidence.profileDescriptionHeader({ relationship: 0 }, '[Имя](url)\n# Новая строка');
  assert.match(header, /0\/100/);
  assert.ok(header.startsWith('### \\[Имя\\]\\(url\\) \\# Новая строка'));
  assert.equal(header.split('\n').filter(line => line.startsWith('###')).length, 1);
  for (const [score, expected] of [[50, 'нейтрально'], [100, 'свой'], [NaN, 'нейтрально']]) {
    assert.ok(evidence.profileDescriptionHeader({ relationship: score }, 'Имя').includes(expected));
  }
});

test('all five relationship bands agree between the header and ordinary answer context', () => {
  for (const [score, label] of [[0, 'неприязнь'], [19, 'неприязнь'], [20, 'настороженно'], [39, 'настороженно'],
    [40, 'нейтрально'], [59, 'нейтрально'], [60, 'симпатия'], [79, 'симпатия'], [80, 'свой'], [100, 'свой']]) {
    const profile = { relationship: score, attitude: 'Старое впечатление' };
    const before = JSON.stringify(profile);
    assert.ok(evidence.profileDescriptionHeader(profile, 'Тест').includes(`Отношение бота: ${label} (${score}/100)`));
    const data = evidence.profileSourceData(profile);
    assert.equal(data.relationshipStyle.label, label);
    assert.ok(evidence.profileContext(profile).includes(data.relationshipStyle.tone));
    assert.equal(JSON.stringify(profile), before);
  }
});
