import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseMarkji } from './importer.mjs';
import { DAY, RELEARN, review } from './srs.mjs';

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

  if (process.env.POLITICAL_FLASH_TEST_CSV) {
    const real = { name: '本机验收', csv: readFileSync(process.env.POLITICAL_FLASH_TEST_CSV, 'utf8') };
    const checked = await (await post('/api/preview', cookie, real)).json();
    assert.deepEqual([checked.total, checked.add, checked.chapters, checked.skipped], [919, 907, 20, 12]);
    assert.equal((await (await post('/api/import', cookie, real)).json()).added, 907);
    assert.equal((await (await post('/api/import', cookie, real)).json()).added, 0);
  }
});
