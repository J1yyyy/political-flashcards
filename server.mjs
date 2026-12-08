import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseMarkji, selectImport } from './importer.mjs';
import { DAY, RELEARN, review } from './srs.mjs';
import { advanceQueue, dailyPlan, dayKey, gradeCard, nextItem, queueItem, roundQueue } from './study-queue.mjs';

const directory = process.env.POLITICAL_FLASH_DATA || fileURLToPath(new URL('./data/', import.meta.url));
const dbPath = join(directory, 'db.json');
const tokenPath = join(directory, '.access-token');
const port = Number(process.env.POLITICAL_FLASH_PORT || 7788);
const lan = Object.values(networkInterfaces()).flat().filter(net => net?.family === 'IPv4' && !net.internal);
const addresses = ['127.0.0.1', 'localhost', ...new Set(lan.map(net => net.address))];
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/styles.css', ['styles.css', 'text/css']],
]);

mkdirSync(directory, { recursive: true });
if (!existsSync(tokenPath)) writeFileSync(tokenPath, randomBytes(18).toString('base64url'), { flag: 'wx', mode: 0o600 });
const token = readFileSync(tokenPath, 'utf8').trim();
if (!/^[A-Za-z0-9_-]{24}$/.test(token)) throw new Error('访问口令文件内容无效。');
let db = existsSync(dbPath) ? JSON.parse(readFileSync(dbPath, 'utf8')) : { version: 1, decks: [] };
if (db.version !== 1 || !Array.isArray(db.decks)) throw new Error('无法读取当前卡库版本。');

function localDay(timestamp) {
  const date = new Date(timestamp);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function save(next) {
  const temp = `${dbPath}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(next), { flush: true });
  renameSync(temp, dbPath);
  db = next;
  try {
    const backups = join(directory, 'backups');
    mkdirSync(backups, { recursive: true });
    const today = join(backups, `db-${localDay(Date.now())}.json`);
    if (!existsSync(today)) copyFileSync(dbPath, today);
    const oldest = `db-${localDay(Date.now() - 13 * DAY)}.json`;
    for (const file of readdirSync(backups)) {
      if (/^db-\d{4}-\d{2}-\d{2}\.json$/.test(file) && file < oldest) unlinkSync(join(backups, file));
    }
  } catch (error) {
    console.error('备份失败：', error.message);
  }
}

function scopedCards(deck, chapter) {
  return chapter ? deck.cards.filter(card => card.chapter === chapter) : deck.cards;
}

function stateFor(deckId, chapter, selectedId, now = Date.now()) {
  const decks = db.decks.map(deck => ({
    id: deck.id, name: deck.name, size: deck.cards.length,
  }));
  const deck = db.decks.find(item => item.id === deckId) ?? db.decks[0];
  if (!deck) return { decks };
  const chapters = [...new Set(deck.cards.map(card => card.chapter))];
  const scope = chapters.includes(chapter) ? chapter : '';
  const scoped = scopedCards(deck, scope).filter(card => !card.suspended);
  const plan = dailyPlan(deck, scope, now);
  const activeRounds = roundsForDay(now).filter(round => round.deckId === deck.id && round.chapter === scope);
  const resumable = Object.fromEntries(activeRounds.filter(round =>
    roundQueue(round, deck, now, plan.remaining).length).map(round => [round.mode, round.id]));
  const settings = { newLimit: 20, reviewLimit: null, ...deck.settings };
  const today = localDay(now);
  const startedToday = card => !!card.reps && localDay(card.firstReview) === today;
  const reviewedToday = card => !!card.reps && localDay(card.lastReview) === today;
  const started = deck.cards.filter(startedToday).length;
  const reviewed = deck.cards.filter(card => reviewedToday(card) && !startedToday(card)).length;
  const due = scoped.filter(card => card.reps && card.due <= now).sort((a, b) => a.due - b.due);
  let allowance = settings.reviewLimit === null ? Infinity : Math.max(0, settings.reviewLimit - reviewed);
  const planned = due.filter(card => {
    const retryToday = reviewedToday(card) && card.due - card.lastReview === RELEARN;
    if (retryToday) return true;
    if (!allowance) return false;
    allowance--;
    return true;
  });
  const fresh = scoped.filter(card => !card.reps).slice(0, Math.max(0, settings.newLimit - started));
  const finished = scoped.filter(reviewedToday).length;
  const nextDue = scoped.reduce((next, card) => card.due > now && (!next || card.due < next) ? card.due : next, null);
  return {
    decks, deckId: deck.id, chapters, settings, due: planned.length, deferred: due.length - planned.length,
    fresh: fresh.length, finished, nextDue,
    overview: {
      due: plan.due.length, yesterday: plan.recent.length, overdue: plan.late,
      reviewTarget: plan.settings.reviewLimit ?? 60, reviewed: plan.reviewed,
      available: plan.fresh.length, newLimit: plan.limit, newRemaining: plan.remaining,
      learned: plan.learned, nextDue: plan.nextDue, resumable,
    },
    card: selectedId === undefined ? planned[0] ?? fresh[0] ?? null :
      scoped.find(card => card.sourceId === selectedId) ?? null,
  };
}

function send(response, status, content, mime = 'application/json') {
  response.writeHead(status, {
    'Content-Type': `${mime}; charset=utf-8`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  });
  response.end(mime === 'application/json' ? JSON.stringify(content) : content);
}

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

async function payload(request) {
  if (request.headers['content-type'] !== 'application/json') fail(415, '请求格式有误。');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= 4 * 1024 * 1024) chunks.push(chunk);
  }
  if (size > 4 * 1024 * 1024) fail(413, '文件太大，首版最多支持 4 MB 的导入请求。');
  let result;
  try {
    result = JSON.parse(Buffer.concat(chunks));
  } catch {
    fail(400, '请求内容有误。');
  }
  if (!result || typeof result !== 'object' || Array.isArray(result)) fail(400, '请求内容有误。');
  return result;
}

function importCards(body, commit) {
  if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 120 ||
      typeof body.csv !== 'string') fail(400, '请填写 1–120 字的牌组名称并选取 CSV 文件。');
  const name = body.name.trim();
  const index = db.decks.findIndex(deck => deck.name === name);
  const deck = db.decks[index] ?? { id: randomUUID(), name, cards: [] };
  let cards;
  try {
    cards = parseMarkji(body.csv);
  } catch (error) {
    fail(400, error.message);
  }
  const options = {
    instructions: body.options?.instructions === true,
    emptyBack: body.options?.emptyBack === true,
    images: body.options?.images === true,
  };
  const { counts, selected } = selectImport(cards, deck.cards, options);
  if (!commit) {
    const examples = selected.slice(0, 2);
    const multiline = selected.slice(2).find(card => card.back.includes('\n'));
    if (multiline) examples.push(multiline);
    return {
      ...counts, add: selected.length, chapters: new Set(selected.map(card => card.chapter)).size,
      examples,
    };
  }
  if (selected.length) {
    const decks = [...db.decks];
    decks[index < 0 ? decks.length : index] = {
      ...deck, cards: [...deck.cards, ...selected.map(card => ({ ...card, reps: 0, due: 0 }))],
    };
    save({ ...db, decks });
  }
  return { added: selected.length, deckId: index >= 0 || selected.length ? deck.id : null };
}

function saveLimits(body) {
  const deck = db.decks.find(item => item.id === body.deckId);
  if (!deck) fail(404, '找不到这副牌组。');
  if (body.extraNewDelta !== undefined) {
    const now = Date.now();
    const today = dayKey(now);
    const plan = dailyPlan(deck, '', now);
    if (body.extraNewDelta !== 10 || plan.remaining || !plan.fresh.length) fail(400, '用完额度后才能临时加学。');
    const count = deck.extraNew?.day === today ? deck.extraNew.count : 0;
    const updated = { ...deck, extraNew: { day: today, count: count + 10 } };
    save({ ...db, decks: db.decks.map(item => item === deck ? updated : item) });
    return stateFor(deck.id, body.chapter);
  }
  const previous = { newLimit: 20, reviewLimit: null, ...deck.settings };
  const { newLimit = previous.newLimit, reviewLimit = previous.reviewLimit } = body;
  const validLimit = value => Number.isSafeInteger(value) && value >= 0;
  if (!validLimit(newLimit) || (reviewLimit !== null && !validLimit(reviewLimit))) {
    fail(400, '每日数量须为非负整数。');
  }
  const nextDeck = { ...deck, settings: { newLimit, reviewLimit } };
  save({ ...db, decks: db.decks.map(item => item === deck ? nextDeck : item) });
  return stateFor(deck.id, body.chapter);
}

function saveReview(body) {
  if (body.roundId !== undefined) return gradeRound(body);
  if (![1, 2, 3].includes(body.rating)) fail(400, '请选择有效的评分。');
  const deck = db.decks.find(item => item.id === body.deckId);
  const card = deck?.cards.find(item => item.sourceId === body.cardId);
  if (!card || card.suspended) fail(404, '找不到这张卡。');
  const selected = typeof body.nextCardId === 'string';
  const now = Date.now();
  const state = stateFor(deck.id, body.chapter, selected ? card.sourceId : undefined, now);
  if (card.reps !== body.reps || card !== state.card) fail(409, '学习进度已变化，已重新读取当前卡片。');
  const updated = review(card, body.rating, now);
  const nextDeck = { ...deck, cards: deck.cards.map(item => item === card ? updated : item) };
  save({ ...db, decks: db.decks.map(item => item === deck ? nextDeck : item) });
  return stateFor(deck.id, body.chapter, selected ? body.nextCardId : undefined);
}

function roundsForDay(now) {
  return (db.studyRounds ?? []).filter(round => round.day === dayKey(now));
}

function roundState(round, now, action, forgetCount) {
  const deck = db.decks.find(item => item.id === round.deckId);
  const plan = dailyPlan(deck, round.chapter, now);
  const queue = roundQueue(round, deck, now, plan.remaining);
  const item = nextItem(queue, now);
  const card = item ? deck.cards.find(entry => entry.sourceId === item.id) : null;
  return {
    id: round.id, deckId: deck.id, chapter: round.chapter, mode: round.mode, version: round.version,
    firstPass: round.firstPass, total: round.total, kind: item?.kind, card,
    pending: queue.filter(entry => entry.kind !== 'normal').length,
    waitingUntil: item || !queue.length ? null : Math.min(...queue.map(entry => entry.readyAt)),
    previews: card ? [1, 2, 3].map(rating => {
      const result = gradeCard(card, rating, item.kind, now);
      if (result.action === 'confirmed') return '巩固确认';
      if (result.action === 'tomorrow') return '明天';
      if (result.action === 'relearn') return '本轮重学';
      return `${Math.round((result.card.due - now) / DAY)} 天`;
    }) : [],
    action, forgetCount,
  };
}

function startRound(body) {
  const deck = db.decks.find(item => item.id === body.deckId);
  if (!deck) fail(404, '找不到这副牌组。');
  const { mode } = body;
  if (!['learn', 'review', 'yesterday', 'manual'].includes(mode)) fail(400, '学习模式无效。');
  const chapter = body.chapter || '';
  if (chapter && !deck.cards.some(card => card.chapter === chapter)) fail(400, '章节无效。');
  const now = Date.now();
  const rounds = roundsForDay(now);
  const previous = rounds.find(round => round.deckId === deck.id && round.chapter === chapter && round.mode === mode);
  if (previous && !body.ids) {
    const view = roundState(previous, now);
    if (view.card || view.waitingUntil) return view;
  }
  const plan = dailyPlan(deck, chapter, now);
  let cards;
  if (mode === 'manual') {
    if (!Array.isArray(body.ids) || !body.ids.every(id => typeof id === 'string')) fail(400, '请先选择卡片。');
    const chosen = new Set(body.ids);
    cards = scopedCards(deck, chapter).filter(card => !card.suspended && chosen.has(card.sourceId));
  } else {
    cards = mode === 'learn' ? plan.fresh.slice(0, plan.remaining) : mode === 'yesterday' ? plan.recent : plan.due;
  }
  const repeat = mode === 'manual' && previous ? roundQueue(previous, deck, now, plan.remaining)
    .filter(item => item.kind !== 'normal') : [];
  const continuing = new Set(repeat.map(item => item.id));
  const queue = [...cards.filter(card => !continuing.has(card.sourceId)).map(queueItem), ...repeat];
  const round = {
    id: randomUUID(), day: dayKey(now), deckId: deck.id, chapter, mode, version: 0,
    queue, total: queue.length - repeat.length, firstPass: 0,
  };
  const view = roundState(round, now);
  if (!view.card && !view.waitingUntil) fail(409, '当前没有可背的卡片。');
  save({ ...db, studyRounds: [...rounds.filter(item => item !== previous), round] });
  return view;
}

function gradeRound(body) {
  if (![1, 2, 3, 'known'].includes(body.rating)) fail(400, '请选择有效的评分。');
  const now = Date.now();
  const rounds = roundsForDay(now);
  const round = rounds.find(item => item.id === body.roundId);
  if (!round) fail(404, '本轮学习已结束，请返回首页。');
  const deck = db.decks.find(item => item.id === round.deckId);
  const queue = roundQueue(round, deck, now, dailyPlan(deck, round.chapter, now).remaining);
  const current = nextItem(queue, now);
  if (!current || body.version !== round.version || body.cardId !== current.id || body.reps !== current.reps) {
    fail(409, '学习进度已更新，正在重新读取。');
  }
  const card = deck.cards.find(item => item.sourceId === current.id);
  const outcome = gradeCard(card, body.rating, current.kind, now);
  const updated = {
    ...round, version: round.version + 1, queue: advanceQueue(queue, current, outcome),
    firstPass: round.firstPass + Number(current.kind === 'normal'),
  };
  const nextDeck = { ...deck, cards: deck.cards.map(item => item === card ? outcome.card : item) };
  save({ ...db, decks: db.decks.map(item => item === deck ? nextDeck : item),
    studyRounds: rounds.map(item => item === round ? updated : item) });
  return roundState(updated, now, outcome.action, outcome.card.forgetCount);
}

function matches(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{24}$/.test(value) &&
    timingSafeEqual(Buffer.from(value), Buffer.from(token));
}

const server = createServer(async (request, response) => {
  try {
    const host = request.headers.host;
    const activePort = server.address().port;
    if (!addresses.some(address => host === `${address}:${activePort}`)) fail(400, '请使用启动时显示的访问地址。');
    const origin = `http://${host}`;
    if (!request.url?.startsWith('/') || request.url.startsWith('//')) fail(400, '无效的访问地址。');
    const url = new URL(request.url, origin);
    if (url.origin !== origin) fail(400, '无效的访问地址。');
    const { pathname, searchParams } = url;
    if (request.method === 'GET' && pathname === '/' && matches(searchParams.get('k'))) {
      response.writeHead(302, {
        Location: '/', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
        'Set-Cookie': `political_flash=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`,
      });
      response.end();
      return;
    }
    const cookie = request.headers.cookie?.split(/;\s*/).find(value => value.startsWith('political_flash='));
    if (!matches(cookie?.slice('political_flash='.length))) {
      if (request.method === 'GET' && pathname === '/') {
        send(response, 401, '请使用启动窗口显示的完整访问链接（含访问码）。', 'text/plain');
        return;
      }
      fail(401, '请用含访问码的链接重新打开页面。');
    }
    if (request.method === 'GET') {
      const asset = assets.get(pathname);
      if (asset) {
        const [file, mime] = asset;
        send(response, 200, readFileSync(new URL(`./public/${file}`, import.meta.url)), mime);
        return;
      }
      if (pathname === '/api/state' || pathname === '/api/overview') {
        send(response, 200, stateFor(searchParams.get('deck'), searchParams.get('chapter'), searchParams.get('card') ?? undefined));
        return;
      }
      if (pathname === '/api/round') {
        const now = Date.now();
        const round = roundsForDay(now).find(item => item.id === searchParams.get('id'));
        if (!round) fail(404, '本轮学习已结束，请返回首页。');
        send(response, 200, roundState(round, now));
        return;
      }
      if (pathname === '/api/cards') {
        const deck = db.decks.find(item => item.id === searchParams.get('deck'));
        if (!deck) fail(404, '找不到这副牌组。');
        const now = Date.now();
        send(response, 200, scopedCards(deck, searchParams.get('chapter')).filter(card => !card.suspended).map(card => ({
          id: card.sourceId, front: card.front, chapter: card.chapter,
          status: !card.reps ? 'new' : card.due <= now ? 'due' : 'scheduled',
        })));
        return;
      }
    }
    if (request.method === 'POST') {
      if (request.headers.origin && request.headers.origin !== origin) fail(403, '请求来源有误。');
      if (pathname === '/api/preview' || pathname === '/api/import') {
        send(response, 200, importCards(await payload(request), pathname === '/api/import'));
        return;
      }
      if (pathname === '/api/review') {
        send(response, 200, saveReview(await payload(request)));
        return;
      }
      if (pathname === '/api/round') {
        send(response, 200, startRound(await payload(request)));
        return;
      }
      if (pathname === '/api/limits') {
        send(response, 200, saveLimits(await payload(request)));
        return;
      }
    }
    fail(404, '没有这个页面。');
  } catch (error) {
    if (!error.status) console.error(error);
    if (!response.destroyed) send(response, error.status || 500, { error: error.status ? error.message : '保存或读取失败，请查看启动窗口。' });
  }
});

server.on('error', error => {
  console.error(error.code === 'EADDRINUSE' ? `端口 ${port} 已被占用，请检查是否已经启动。` : error.message);
  process.exitCode = 1;
});
server.listen(port, '0.0.0.0', () => {
  const activePort = server.address().port;
  const url = `http://127.0.0.1:${activePort}/?k=${token}`;
  console.log(`电脑访问：${url}`);
  for (const ip of addresses.slice(2)) console.log(`手机访问： http://${ip}:${activePort}/?k=${token}`);
  if (process.argv.includes('--open')) {
    execFile('rundll32.exe', ['url.dll,FileProtocolHandler', url], error => {
      if (error) console.error('请复制电脑访问链接到浏览器。');
    });
  }
});
