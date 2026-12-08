import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseMarkji } from './importer.mjs';
import { DAY, RELEARN, review } from './srs.mjs';
import { advanceQueue, dailyPlan, dayKey, dayStart, gradeCard, nextItem, queueItem } from './study-queue.mjs';

const sample = '\uFEFF章节,正面,背面,卡片ID\r\n' +
  '第一章,"示例 ""一"",问","第一行\r\n\r\n第三行",a\r\n' +
  '第二章,第二题,第二答,b\r\n' +
  '卡组使用说明,说明,说明内容,c\r\n' +
  '第二章,图片,[图片],d\r\n' +
  '第二章,空背面,,e';

test('CSV preserves quoted separators, escaped quotes, multiline answers and final records', () => {
  const cards = parseMarkji(sample);
  assert.equal(cards.length, 5);
  assert.deepEqual(cards[0], {
    sourceId: 'a', chapter: '第一章', front: '示例 "一",问', back: '第一行\r\n\r\n第三行',
  });
  assert.equal(cards[4].back, '');
  assert.throws(() => parseMarkji('章节,正面,背面,卡片ID\n一,"未闭合,答,a'), /引号/);
  assert.throws(() => parseMarkji('章节,正面,背面,卡片ID\n一,问题,答案'), /列数/);
});

test('FSRS-5 memory updates use the short-term and long-term models', () => {
  const now = Date.UTC(2026, 11, 7);
  const good = review({ reps: 0 }, 3, now);
  assert.equal(good.stability, 3.173);
  assert.equal(good.due, now + 3 * DAY);
  const forgotten = review(good, 1, now + 3 * DAY);
  assert.equal(forgotten.due, now + 3 * DAY + RELEARN);
  assert.ok(forgotten.stability < good.stability);
  const short = review(forgotten, 3, forgotten.due);
  assert.ok(Math.abs(short.stability - forgotten.stability * 1.40777121) < 1e-7);
  const hard = review(good, 2, good.due);
  assert.ok(hard.stability < review(good, 3, good.due).stability);
  assert.ok(hard.difficulty > good.difficulty);
  const difficult = { ...good, difficulty: 10 };
  for (const rating of [2, 3]) assert.ok(review(difficult, rating, good.due).stability > difficult.stability);
});

test('today plans keep new, due and yesterday card pools independent', () => {
  const now = new Date(2026, 11, 8, 12).getTime();
  const previous = dayStart(now, -1);
  const card = (sourceId, due, lastReview = previous, stability = 2) =>
    ({ sourceId, due, reps: 1, firstReview: previous, lastReview, stability });
  const cards = [
    card('today', now), card('two', now - DAY), card('five', now - 5 * DAY, now - 6 * DAY),
    card('early', now + DAY, previous, 1), { sourceId: 'new', reps: 0 },
    card('later', now + 60_000, now - DAY * 3),
  ];
  const deck = { cards, settings: { newLimit: 1, reviewLimit: 1 }, extraNew: { day: dayKey(now), count: 10 } };
  const plan = dailyPlan(deck, '', now);
  assert.deepEqual(plan.due.map(item => item.sourceId), ['five', 'two', 'today']);
  assert.deepEqual(plan.recent.map(item => item.sourceId), ['early', 'today', 'two']);
  assert.equal(plan.limit, 11);
  assert.equal(dailyPlan(deck, '', dayStart(now, 1)).limit, 1);
  assert.equal(dailyPlan({ ...deck, settings: { newLimit: 0 } }, '', dayStart(now, 1)).remaining, 0);
});

test('forgotten cards wait for three other cards or the short-queue timeout', () => {
  const now = new Date(2026, 11, 8, 12).getTime();
  const first = { sourceId: 'a', reps: 0 };
  const forgotten = gradeCard(first, 1, 'normal', now);
  let queue = ['a', 'b', 'c', 'd', 'e'].map(sourceId => queueItem({ sourceId, reps: 0 }));
  queue = advanceQueue(queue, queue[0], forgotten);
  for (const id of ['b', 'c', 'd']) {
    const item = nextItem(queue, now);
    assert.equal(item.id, id);
    queue = advanceQueue(queue, item, { action: 'done' });
  }
  assert.deepEqual([nextItem(queue, now).id, nextItem(queue, now).kind], ['a', 'relearn']);
  const onlyItem = queueItem(first);
  const short = advanceQueue([onlyItem], onlyItem, forgotten);
  assert.equal(nextItem(short, now), undefined);
  assert.equal(nextItem(short, now + RELEARN).id, 'a');
  const second = gradeCard(forgotten.card, 1, 'relearn', now + 1);
  const third = gradeCard(second.card, 1, 'relearn', now + 2);
  assert.equal(second.action, 'relearn');
  assert.equal(third.action, 'tomorrow');
  assert.equal(third.card.due, dayStart(now, 1));
  assert.equal(gradeCard(third.card, 1, 'normal', third.card.due).card.forgetCount, 1);
});

test('fuzzy confirmation makes no second card or interval update', () => {
  const now = Date.now();
  const hard = gradeCard({ sourceId: 'a', reps: 0 }, 2, 'normal', now);
  assert.equal(hard.action, 'fuzzy_repeat');
  const confirmed = gradeCard(hard.card, 3, 'fuzzy_repeat', now + 1);
  assert.equal(confirmed.card, hard.card);
  assert.equal(gradeCard(hard.card, 2, 'normal', now + 1).action, 'done');
  assert.equal(gradeCard(hard.card, 1, 'fuzzy_repeat', now + 1).action, 'relearn');
});

test('real HTTP service imports, rejects stale reviews and persists progress across sessions', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'political-flash-test-'));
  let child;
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const closed = once(child, 'exit');
    child.kill();
    await closed;
  }
  t.after(async () => {
    await stop();
    rmSync(directory, { recursive: true, force: true });
  });
  async function start() {
    child = spawn(process.execPath, ['server.mjs'], {
      cwd: new URL('.', import.meta.url),
      env: { ...process.env, POLITICAL_FLASH_DATA: directory, POLITICAL_FLASH_PORT: '0' },
    });
    const [output] = await Promise.race([once(child.stdout, 'data'), once(child, 'exit')]);
    const address = output?.toString().match(/http:\/\/127\.0\.0\.1:\d+\/\?k=[\w-]+/);
    assert.ok(address, 'server must report the assigned local address');
    return new URL(address[0]);
  }
  let url = await start();
  async function login(address) {
    const result = await fetch(address, { redirect: 'manual' });
    assert.equal(result.status, 302);
    const cookie = result.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly; SameSite=Strict/);
    return cookie.split(';')[0];
  }
  async function get(path, cookie) {
    const result = await fetch(new URL(path, url), { headers: { cookie } });
    assert.equal(result.status, 200);
    return result.json();
  }
  function post(path, cookie, body) {
    return fetch(new URL(path, url), {
      method: 'POST', headers: { cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
  for (const path of ['/', '/api/state']) assert.equal((await fetch(new URL(path, url))).status, 401);
  const desktop = await login(url);
  const phone = await login(url);
  assert.equal((await fetch(new URL('/data/db.json', url), { headers: { cookie: desktop } })).status, 404);
  const importData = { name: '自编牌组', csv: sample };
  const preview = await (await post('/api/preview', desktop, importData)).json();
  assert.deepEqual([preview.total, preview.add, preview.skipped], [5, 2, 3]);
  const imported = await (await post('/api/import', desktop, importData)).json();
  assert.equal(imported.added, 2);
  const chapter = await get('/api/state?chapter=' + encodeURIComponent('第二章'), phone);
  assert.equal(chapter.card.sourceId, 'b');
  const activity = { deckId: imported.deckId, cardId: 'a', reps: 0, rating: 1 };
  const results = await Promise.all([post('/api/review', desktop, activity), post('/api/review', phone, activity)]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const state = await get('/api/state', phone);
  assert.equal(state.card.sourceId, 'b');
  assert.equal(state.due, 0);
  assert.equal(state.finished, 1);
  assert.ok(state.nextDue - Date.now() > RELEARN - 5000);
  const duplicate = await (await post('/api/import', desktop, importData)).json();
  assert.equal(duplicate.added, 0);
  const stored = JSON.parse(readFileSync(join(directory, 'db.json'), 'utf8'));
  assert.equal(stored.decks[0].cards[0].reps, 1);
  assert.equal(readdirSync(join(directory, 'backups')).length, 1);
  await stop();
  url = await start();
  let cookie = await login(url);
  const reopened = await get('/api/state', cookie);
  assert.equal(reopened.finished, 1);
  assert.deepEqual(reopened.settings, { newLimit: 20, reviewLimit: null });
  assert.deepEqual(JSON.parse(readFileSync(join(directory, 'db.json'), 'utf8')), stored);

  const deckId = imported.deckId;
  const listed = await get('/api/cards?deck=' + deckId, cookie);
  assert.deepEqual(listed.map(card => [card.id, card.status]), [['a', 'scheduled'], ['b', 'new']]);
  const scoped = await get('/api/cards?deck=' + deckId + '&chapter=' + encodeURIComponent('第二章'), cookie);
  assert.deepEqual(scoped.map(card => card.id), ['b']);
  assert.equal(Object.hasOwn(listed[0], 'back'), false);
  const limits = { deckId, newLimit: 0, reviewLimit: 1 };
  assert.equal((await post('/api/limits', cookie, { ...limits, newLimit: -1 })).status, 400);
  const savedLimits = await post('/api/limits', cookie, limits);
  assert.equal(savedLimits.status, 200);
  assert.equal((await savedLimits.json()).fresh, 0);
  assert.equal((await get('/api/state?deck=' + deckId + '&card=b', cookie)).card.sourceId, 'b');
  assert.equal((await post('/api/review', cookie, { deckId, cardId: 'b', reps: 0, rating: 3 })).status, 409);
  const manual = await post('/api/review', cookie, { deckId, cardId: 'b', reps: 0, rating: 3, nextCardId: '' });
  assert.equal(manual.status, 200);
  const completed = await manual.json();
  assert.equal(completed.finished, 2);
  assert.equal(completed.card, null);

  await stop();
  const dbFile = join(directory, 'db.json');
  const db = JSON.parse(readFileSync(dbFile, 'utf8'));
  const yesterday = Date.now() - DAY;
  for (const card of db.decks[0].cards) {
    card.firstReview = card.lastReview = yesterday;
    card.due = yesterday + RELEARN;
  }
  writeFileSync(dbFile, JSON.stringify(db));
  url = await start();
  cookie = await login(url);
  const planned = await get('/api/state', cookie);
  assert.deepEqual(planned.settings, { newLimit: 0, reviewLimit: 1 });
  assert.deepEqual([planned.due, planned.deferred], [1, 1]);
  const first = await (await post('/api/review', cookie, { deckId, cardId: 'a', reps: 1, rating: 3 })).json();
  assert.deepEqual([first.due, first.deferred, first.finished], [0, 1, 1]);
  const deferred = await post('/api/review', cookie, { deckId, cardId: 'b', reps: 1, rating: 3, nextCardId: '' });
  assert.equal(deferred.status, 200);
  assert.equal((await deferred.json()).finished, 2);

  const bigCsv = '章节,正面,背面,卡片ID\n' + Array.from({ length: 100 }, (_, index) =>
    `一,题${index},答${index},n${index}`).join('\n');
  const bigDeck = await (await post('/api/import', cookie, { name: '顺选验收', csv: bigCsv })).json();
  const studyDeck = bigDeck.deckId;
  const openRound = (mode, ids) => post('/api/round', cookie, { deckId: studyDeck, mode, ids });
  const settings = { deckId: studyDeck, newLimit: 1, reviewLimit: 0 };
  assert.equal((await post('/api/limits', cookie, settings)).status, 200);
  let round = await (await openRound('learn')).json();
  async function rate(rating) {
    const result = await post('/api/review', cookie, {
      roundId: round.id, version: round.version, cardId: round.card.sourceId, reps: round.card.reps, rating,
    });
    assert.equal(result.status, 200);
    round = await result.json();
  }
  await rate(1);
  assert.equal(round.pending, 1);
  assert.ok(round.waitingUntil > Date.now());
  const overview = await get('/api/overview?deck=' + studyDeck, cookie);
  assert.deepEqual([overview.overview.learned, overview.overview.newRemaining], [0, 0]);
  assert.equal(overview.overview.resumable.learn, round.id);
  const expanded = await (await post('/api/limits', cookie, { deckId: studyDeck, extraNewDelta: 10 })).json();
  assert.equal(expanded.overview.newRemaining, 10);
  assert.equal(expanded.settings.newLimit, 1);

  const other = await (await post('/api/import', cookie, { name: '满百顺选', csv: bigCsv })).json();
  round = await (await post('/api/round', cookie, {
    deckId: other.deckId, mode: 'manual', ids: Array.from({ length: 100 }, (_, index) => 'n' + index),
  })).json();
  assert.equal(round.total, 100);
  await rate(1);
  for (const id of ['n1', 'n2', 'n3']) {
    assert.equal(round.card.sourceId, id);
    await rate(3);
  }
  assert.deepEqual([round.card.sourceId, round.kind, round.firstPass], ['n0', 'relearn', 4]);
  await rate(3);
  while (round.card) await rate(3);
  assert.deepEqual([round.firstPass, round.pending, round.waitingUntil], [100, 0, null]);

  if (process.env.POLITICAL_FLASH_TEST_CSV) {
    const real = { name: '本机验收', csv: readFileSync(process.env.POLITICAL_FLASH_TEST_CSV, 'utf8') };
    const checked = await (await post('/api/preview', cookie, real)).json();
    assert.deepEqual([checked.total, checked.add, checked.chapters, checked.skipped], [919, 907, 20, 12]);
    assert.equal((await (await post('/api/import', cookie, real)).json()).added, 907);
    assert.equal((await (await post('/api/import', cookie, real)).json()).added, 0);
  }
});
