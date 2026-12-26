const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const moduleDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sych-storage-module-'));
process.env.SYCH_DATA_DIR = moduleDataDir;

const {
  StorageService,
  atomicWriteJsonSync,
} = require('../src/services/storage');

const tempDirs = [moduleDataDir];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) {
    const resolved = path.resolve(dir);
    if (resolved.startsWith(path.resolve(os.tmpdir()) + path.sep)) {
      fs.rmSync(resolved, { recursive: true, force: true });
    }
  }
});

test('profile updates retain legacy data and merge only evidence owned by the target user', () => {
  const storage = new StorageService({ dataDir: makeTempDir('sych-profile-evidence-') });
  storage.profiles = { '-100': { 42: { realName: 'Старое имя', location: 'Старый город', facts: 'Старая память', relationship: 50 } } };
  storage._applyProfileUpdates('-100', { 42: {
    realName: 'Выдуманное имя', location: 'Выдуманный город', facts: 'Выдуманные факты', relationship: 0,
    relationshipEvent: { messageId: 11, delta: 1 },
    factEvidence: [
      { userId: '42', messageId: '11', quote: 'Я люблю шахматы.', date: 1790000000 },
      { userId: '77', messageId: '12', quote: 'Я живу на Марсе.' },
    ],
  } });
  const profile = storage.getProfile('-100', 42);
  assert.equal(profile.facts, 'Старая память');
  assert.equal(profile.realName, 'Старое имя');
  assert.equal(profile.location, 'Старый город');
  assert.equal(profile.relationship, 51);
  assert.equal(profile.factEvidence.length, 1);
  assert.equal(profile.factEvidence[0].quote, 'Я люблю шахматы.');
  storage._applyProfileUpdates('-100', { 42: { factEvidence: [
    { userId: '42', messageId: '11', quote: 'Я люблю шахматы.', date: 1790000000 },
    { userId: '42', messageId: '13', quote: 'У меня есть кот.' },
  ] } });
  assert.equal(profile.factEvidence.length, 2);
  storage.saveProfilesDebounced.flush();
  const persisted = JSON.parse(fs.readFileSync(storage.paths.profiles, 'utf8'))['-100']['42'];
  assert.equal(persisted.factEvidence.length, 2);
  assert.equal(persisted.facts, 'Старая память');
});

test('forgetting removes quoted profile evidence from live data and backup snapshots', async () => {
  const storage = new StorageService({ dataDir: makeTempDir('sych-profile-forget-') });
  storage.profiles = { '-100': { 42: { factEvidence: [
    { userId: '42', messageId: '11', quote: 'Личная тестовая информация.' },
  ] } } };
  storage._saveProfilesToFile();
  assert.ok(storage.backupNow());
  await storage.forgetUser(42);
  assert.equal(storage.profiles['-100']?.['42'], undefined);
  for (const backupName of fs.readdirSync(storage.paths.backups)) {
    const file = path.join(storage.paths.backups, backupName, 'profiles.json');
    if (fs.existsSync(file)) assert.equal(fs.readFileSync(file, 'utf8').includes('Личная тестовая информация'), false);
  }
});

test('forget scrubs reminders by quoted author across live memory, restart and backups', async () => {
  const dataDir = makeTempDir('sych-reminder-forget-');
  const storage = new StorageService({ dataDir });
  const time = new Date(Date.now() + 60000).toISOString();
  storage.addReminder(-100, 77, 'Requester', time, 'synthetic-quote', { sourceUserId: 42, sourceMessageId: 11 });
  storage.addReminder(-200, 42, 'Author', time, 'own request', { sourceUserId: 77 });
  storage.addReminder(-200, 77, 'Requester', time, 'synthetic-quote', { sourceUserId: 99 });
  storage.data.reminders.push({ id: 123, userId: 77, text: 'synthetic-quote' });
  storage.forceSave();
  assert.ok(storage.backupNow());
  const result = await storage.forgetUser('42');
  assert.equal(result.remindersRemoved, 2);
  const check = reminders => {
    assert.equal(reminders.length, 2);
    assert.equal(reminders[0].sourceUserId, 99);
    assert.equal(reminders[1].id, 123, 'legacy reminder without an author stays untouched');
  };
  check(storage.data.reminders);
  check(new StorageService({ dataDir }).data.reminders);
  for (const backupName of fs.readdirSync(storage.paths.backups)) {
    const file = path.join(storage.paths.backups, backupName, 'db.json');
    check(JSON.parse(fs.readFileSync(file, 'utf8')).reminders);
  }
});

test('forget cancels a due reminder immediately even while the profile queue is waiting', async () => {
  const storage = new StorageService({ dataDir: makeTempDir('sych-reminder-held-') });
  const time = new Date(Date.now() - 60000).toISOString();
  storage.data.reminders = [
    { id: 1, userId: 77, sourceUserId: '42', time },
    { id: 2, userId: 42, time },
    { id: 3, userId: 77, time },
  ];
  let release;
  storage.profileUpdateQueue = new Promise(resolve => { release = resolve; });
  const forgetting = storage.forgetUser(42);
  const due = storage.getPendingReminders();
  release();
  const result = await forgetting;
  assert.deepEqual(due.map(task => task.id), [3]);
  assert.equal(result.remindersRemoved, 2);
});

test('zero relationship stays zero on a neutral update and rises by only one on a positive update', () => {
  const storage = new StorageService({ dataDir: makeTempDir('sych-profile-zero-') });
  storage.profiles = { '-100': { 42: { relationship: 0 } } };
  storage._applyProfileUpdates('-100', { 42: { relationshipEvent: { messageId: 1, delta: 0 } } });
  assert.equal(storage.getProfile('-100', 42).relationship, 0);
  storage._applyProfileUpdates('-100', { 42: { relationshipEvent: { messageId: 2, delta: 1 } } });
  assert.equal(storage.getProfile('-100', 42).relationship, 1);
  storage.saveProfilesDebounced.flush();
});

test('storage writes valid JSON atomically without leaving temp files', () => {
  const dataDir = makeTempDir('sych-storage-atomic-');
  const storage = new StorageService({ dataDir });

  storage.data.chats['-100'] = { mutedTopics: [], users: { 42: '@tester' } };
  storage.profiles['-100'] = { 42: { facts: 'любит тесты', relationship: 80 } };
  storage._saveToFile();
  storage._saveProfilesToFile();

  assert.equal(JSON.parse(fs.readFileSync(storage.paths.db, 'utf8')).chats['-100'].users['42'], '@tester');
  assert.equal(JSON.parse(fs.readFileSync(storage.paths.profiles, 'utf8'))['-100']['42'].facts, 'любит тесты');
  assert.deepEqual(
    fs.readdirSync(dataDir).filter(name => name.endsWith('.tmp')),
    []
  );
});

test('storage rotates snapshots and restores corrupted JSON from the newest backup', () => {
  const dataDir = makeTempDir('sych-storage-backup-');
  let now = new Date('2026-07-28T10:00:00.000Z');
  const storage = new StorageService({
    dataDir,
    backupRetention: 2,
    clock: () => now,
  });

  storage.profiles = { '-100': { 42: { facts: 'первая версия' } } };
  storage._saveProfilesToFile();
  assert.ok(storage.backupNow());

  now = new Date('2026-07-28T11:00:00.000Z');
  storage.profiles['-100']['42'].facts = 'последняя целая версия';
  storage._saveProfilesToFile();
  assert.ok(storage.backupNow());

  now = new Date('2026-07-28T12:00:00.000Z');
  assert.ok(storage.backupNow());
  assert.equal(fs.readdirSync(storage.paths.backups).length, 2);

  fs.writeFileSync(storage.paths.profiles, '{"оборвано":', 'utf8');
  const recovered = new StorageService({ dataDir, backupRetention: 2 });
  assert.equal(recovered.profiles['-100']['42'].facts, 'последняя целая версия');
  assert.equal(JSON.parse(fs.readFileSync(recovered.paths.profiles, 'utf8'))['-100']['42'].facts, 'последняя целая версия');

  fs.unlinkSync(recovered.paths.profiles);
  const recoveredMissing = new StorageService({ dataDir, backupRetention: 2 });
  assert.equal(recoveredMissing.profiles['-100']['42'].facts, 'последняя целая версия');
});

test('forgetUser removes persistent personal data across chats immediately', async () => {
  const dataDir = makeTempDir('sych-storage-forget-');
  const storage = new StorageService({ dataDir });

  storage.data.chats = {
    '-100': { mutedTopics: [], users: { 42: '@Tester', 77: '@Other' } },
    '-200': { mutedTopics: [], users: { 42: '@Tester' } },
    '42': { chatName: 'Tester', mutedTopics: [], users: { 42: '@Tester' } },
  };
  storage.data.reminders = [
    { id: 1, userId: 42, text: 'секрет' },
    { id: 2, userId: 77, text: 'оставить' },
  ];
  storage.profiles = {
    '-100': { 42: { facts: 'секрет' }, 77: { facts: 'другой' } },
    '-200': { 42: { facts: 'ещё секрет' } },
    '42': { _chatName: 'Tester', 42: { facts: 'приватный секрет' } },
  };
  storage.chatProfiles = {
    '-100': { topic: 'тест', facts: 'Tester любит тесты' },
    '-200': { topic: 'ещё тест' },
    '42': { topic: 'приватный чат Tester' },
    '-300': { topic: 'не затронут' },
  };
  atomicWriteJsonSync(storage.paths.instructions, {
    tester: 'личная инструкция',
    other: 'оставить',
  });
  storage._saveToFile();
  storage._saveProfilesToFile();
  storage._saveChatProfilesToFile();
  assert.ok(storage.backupNow());

  const result = await storage.forgetUser(42, '@Tester');

  assert.deepEqual(result, {
    profilesRemoved: 3,
    chatReferencesRemoved: 3,
    remindersRemoved: 1,
    instructionsRemoved: 1,
    chatProfilesReset: 3,
    backupsScrubbed: 1,
  });
  assert.equal(storage.profiles['-100']['42'], undefined);
  assert.equal(storage.profiles['-100']['77'].facts, 'другой');
  assert.equal(storage.data.chats['-100'].users['42'], undefined);
  assert.equal(storage.data.chats['42'], undefined);
  assert.equal(storage.data.reminders.length, 1);
  assert.equal(storage.chatProfiles['-100'], undefined);
  assert.equal(storage.chatProfiles['42'], undefined);
  assert.equal(storage.chatProfiles['-300'].topic, 'не затронут');
  storage.updateChatProfile('-100', { topic: 'устаревший фоновый анализ' });
  assert.equal(storage.chatProfiles['-100'], undefined);
  assert.deepEqual(JSON.parse(fs.readFileSync(storage.paths.instructions, 'utf8')), { other: 'оставить' });
  assert.equal(JSON.parse(fs.readFileSync(storage.paths.profiles, 'utf8'))['-200']['42'], undefined);

  const backupDir = path.join(storage.paths.backups, fs.readdirSync(storage.paths.backups)[0]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(backupDir, 'profiles.json'), 'utf8'))['-100']['42'], undefined);
  assert.equal(JSON.parse(fs.readFileSync(path.join(backupDir, 'profiles.json'), 'utf8'))['42'], undefined);
  assert.equal(JSON.parse(fs.readFileSync(path.join(backupDir, 'db.json'), 'utf8')).reminders.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(backupDir, 'db.json'), 'utf8')).chats['42'], undefined);
  assert.equal(JSON.parse(fs.readFileSync(path.join(backupDir, 'chatProfiles.json'), 'utf8'))['-100'], undefined);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(backupDir, 'instructions.json'), 'utf8')), { other: 'оставить' });
});
