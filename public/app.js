'use strict';

const byId = id => document.getElementById(id);
const deckSelect = byId('deck');
const chapterSelect = byId('chapter');
const dialog = byId('import-dialog');
const importForm = byId('import-form');
const fileInput = byId('import-file');
const nameInput = byId('import-name');
const confirmImport = byId('commit-import');
const previewButton = byId('preview-button');
const pickDialog = byId('pick-dialog');
const pickFilter = byId('pick-filter');
const pickList = byId('pick-list');
const ratingButtons = [...document.querySelectorAll('[data-rating]')];
const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' });
const dueFormat = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
let state = { decks: [] };
let activeRound = null;
let revealed = false;
let busy = false;
let turnTimer;
let previewData;
let importBusy = false;
let pickCards = [];
const picked = new Set();

function message(id, text, error = false) {
  const element = byId(id);
  element.hidden = !text;
  element.textContent = text;
  element.classList.toggle('error', error);
}

async function api(path, body) {
  const response = await fetch(path, body === undefined ? undefined : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
  return result;
}

function render() {
  clearTimeout(turnTimer);
  byId('dashboard').hidden = !!activeRound;
  byId('study').hidden = !activeRound;
  byId('open-import').hidden = !!activeRound;
  byId('empty').hidden = state.decks.length > 0;
  byId('plan').hidden = !state.decks.length;
  byId('today').textContent = dateFormat.format(new Date());
  deckSelect.disabled = chapterSelect.disabled = busy;
  byId('open-pick').disabled = byId('back').disabled = busy;
  const overview = state.overview;
  if (overview && !activeRound) {
    const { due, yesterday, overdue, reviewed, learned, reviewTarget, newLimit,
      newRemaining, available, resumable } = overview;
    byId('review-summary').textContent = `${due} 张已到期 · 今日已复习 ${reviewed}/${reviewTarget} 张`;
    byId('learn-summary').textContent = `${available} 张未学 · 今日已完成 ${learned}/${newLimit} 张`;
    byId('overdue').hidden = !overdue;
    byId('overdue').textContent = `最早的卡片已逾期 ${overdue} 天`;
    byId('overdue').classList.toggle('severe', overdue > 7);
    byId('review-progress').max = Math.max(1, reviewTarget);
    byId('review-progress').value = reviewed;
    byId('learn-progress').max = Math.max(1, newLimit);
    byId('learn-progress').value = learned;
    byId('start-review').disabled = busy || (!due && !resumable.review);
    byId('start-learn').disabled = busy || ((!available || !newRemaining) && !resumable.learn);
    byId('start-yesterday').disabled = busy || (!yesterday && !resumable.yesterday);
    byId('start-review').textContent = resumable.review ? '继续复习' : '开始复习';
    byId('start-learn').textContent = resumable.learn ? '继续新学' : '开始新学';
    byId('start-yesterday').textContent = resumable.yesterday ? '继续复习昨天' : `只复习昨天（${yesterday} 张）`;
    byId('resume-manual').hidden = !resumable.manual;
    byId('resume-manual').disabled = busy;
    byId('extra-new').hidden = !!newRemaining || !available;
    byId('extra-new').disabled = busy;
    byId('learn-note').textContent = `今日还可开始 ${newRemaining} 张新卡，各章节共用额度。`;
    byId('new-limit').disabled = byId('review-limit').disabled = busy;
  }
  if (!busy && (activeRound?.waitingUntil || (!activeRound && overview))) {
    const midnight = new Date();
    midnight.setHours(24, 0, 0, 0);
    const nextCheck = Math.min(midnight.getTime(), activeRound?.waitingUntil ?? overview?.nextDue ?? Infinity);
    turnTimer = setTimeout(() => refresh(), Math.max(500, Math.min(60000, nextCheck - Date.now())));
  }
  if (!activeRound) return;
  const { mode, card, firstPass, total, pending, kind, previews, waitingUntil } = activeRound;
  const label = { learn: '新学', review: '复习', yesterday: '复习昨天', manual: '选卡' }[mode];
  byId('remaining').textContent = `${label} ${firstPass}/${total} · 待重学或巩固 ${pending} 张`;
  byId('study-chapter').textContent = card?.chapter ?? '';
  byId('study-kind').hidden = !card || kind === 'normal';
  byId('study-kind').textContent = kind === 'fuzzy_repeat' ? '复现巩固' : '忘记重学';
  byId('front').textContent = card?.front ?? (waitingUntil ? '还有卡片待重学' : '本轮已完成');
  byId('answer-text').textContent = card?.back || '这张卡没有背面文字。';
  byId('answer').hidden = !card || !revealed;
  byId('reveal').hidden = !card || revealed;
  byId('reveal').disabled = busy;
  byId('ratings').hidden = !card || !revealed;
  byId('known').hidden = !card || !revealed;
  byId('done-next').hidden = !waitingUntil;
  byId('done-next').textContent = waitingUntil ? `${dueFormat.format(waitingUntil)} 后可以继续，页面会自动更新。` : '';
  for (const button of ratingButtons) {
    button.disabled = busy;
    const small = button.querySelector('small');
    if (small) small.textContent = previews[Number(button.dataset.rating) - 1] ?? '';
  }
}

function acceptState(next, chapter) {
  state = next;
  deckSelect.replaceChildren(...next.decks.map(deck => new Option(`${deck.name} · ${deck.size} 张`, deck.id)));
  deckSelect.value = next.deckId ?? '';
  chapterSelect.replaceChildren(new Option('全部章节', ''), ...(next.chapters ?? []).map(item => new Option(item, item)));
  chapterSelect.value = next.chapters?.includes(chapter) ? chapter : '';
  if (next.overview) {
    byId('new-limit').value = next.settings.newLimit;
    byId('review-limit').value = next.overview.reviewTarget;
  }
}

async function readState(deck, chapter) {
  const query = new URLSearchParams({ deck, chapter });
  acceptState(await api(`/api/overview?${query}`), chapter);
}

function acceptRound(next) {
  if (activeRound?.version !== next.version || activeRound?.card?.sourceId !== next.card?.sourceId) revealed = false;
  activeRound = next;
  if (next.card || next.waitingUntil) sessionStorage.setItem('study-round', next.id);
  else sessionStorage.removeItem('study-round');
}

async function readRound(id) {
  acceptRound(await api(`/api/round?${new URLSearchParams({ id })}`));
}

async function refresh(deck = deckSelect.value, chapter = chapterSelect.value) {
  if (busy) return;
  busy = true;
  render();
  try {
    if (activeRound) await readRound(activeRound.id);
    else await readState(deck, chapter);
  } catch (error) {
    if (activeRound && error.status === 404) {
      activeRound = null;
      sessionStorage.removeItem('study-round');
      await readState(deck, chapter).catch(() => {});
    }
    message('notice', error.message || '连接失败，请刷新页面重试。', true);
  } finally {
    busy = false;
    render();
  }
}

deckSelect.addEventListener('change', () => refresh(deckSelect.value, ''));
chapterSelect.addEventListener('change', () => refresh());
async function beginStudy(mode, ids) {
  const next = await api('/api/round', { mode, ids, deckId: state.deckId, chapter: chapterSelect.value });
  revealed = false;
  acceptRound(next);
  message('notice', '');
  render();
  byId('front').focus();
}
for (const [id, mode] of [['start-review', 'review'], ['start-yesterday', 'yesterday'],
  ['start-learn', 'learn'], ['resume-manual', 'manual']]) {
  byId(id).addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    render();
    try { await beginStudy(mode); }
    catch (error) { message('notice', error.message, true); }
    finally { busy = false; render(); }
  });
}
byId('back').addEventListener('click', () => {
  const { deckId, chapter } = activeRound;
  activeRound = null;
  revealed = false;
  sessionStorage.removeItem('study-round');
  message('notice', '');
  refresh(deckId, chapter);
});
byId('reveal').addEventListener('click', () => {
  revealed = true;
  render();
  ratingButtons[0].focus({ preventScroll: true });
});

for (const button of ratingButtons) {
  button.addEventListener('click', async () => {
    if (busy || !revealed || !activeRound?.card) return;
    const rating = button.dataset.rating === 'known' ? 'known' : Number(button.dataset.rating);
    if (rating === 'known' && !confirm('标为熟知后，这张卡会移出学习队列。继续吗？')) return;
    busy = true;
    render();
    let advanced = false;
    try {
      const next = await api('/api/review', {
        roundId: activeRound.id, version: activeRound.version, cardId: activeRound.card.sourceId,
        reps: activeRound.card.reps, rating,
      });
      acceptRound(next);
      advanced = true;
      message('notice', {
        fuzzy_repeat: '已加到本轮末尾，再考一次。',
        relearn: `稍后重学（今日第 ${next.forgetCount}/2 次）。`,
        tomorrow: '这张卡已安排到明天重学。',
        known: '已标为熟知。',
      }[next.action] ?? '');
    } catch (error) {
      message('notice', error.message, true);
      if (error.status === 409) {
        try {
          await readRound(activeRound.id);
          revealed = false;
          advanced = true;
        } catch (refreshError) {
          message('notice', refreshError.message, true);
        }
      }
    } finally {
      busy = false;
      render();
      if (advanced && activeRound) {
        window.scrollTo(0, 0);
        byId('front').focus({ preventScroll: true });
      }
    }
  });
}

async function updateLimits(values) {
  if (busy) return;
  busy = true;
  render();
  const chapter = chapterSelect.value;
  try {
    acceptState(await api('/api/limits', { deckId: state.deckId, chapter, ...values }), chapter);
    message('notice', values.extraNewDelta ? '今天已增加 10 张新学额度。' : '学习设置已保存。');
  } catch (error) {
    acceptState(state, chapter);
    message('notice', error.message, true);
  } finally {
    busy = false;
    render();
  }
}
for (const [id, key] of [['new-limit', 'newLimit'], ['review-limit', 'reviewLimit']]) {
  const input = byId(id);
  input.addEventListener('keydown', event => { if (event.key === 'Enter') input.blur(); });
  input.addEventListener('change', () => {
    if (!Number.isSafeInteger(input.valueAsNumber) || !input.reportValidity()) {
      acceptState(state, chapterSelect.value);
      message('notice', '每日数量须为非负整数。', true);
      return;
    }
    updateLimits({ [key]: input.valueAsNumber });
  });
}
byId('extra-new').addEventListener('click', () => updateLimits({ extraNewDelta: 10 }));

function filteredCards() {
  return pickFilter.value === 'all' ? pickCards : pickCards.filter(card => card.status === pickFilter.value);
}

function updatePickStatus() {
  const available = filteredCards().length;
  byId('pick-status').textContent = `当前筛选 ${available} 张 · 已选 ${picked.size} 张`;
  byId('pick-first').disabled = !available || busy;
  byId('pick-start').disabled = byId('pick-clear').disabled = !picked.size || busy;
}

function renderPickList() {
  const fragment = document.createDocumentFragment();
  for (const card of filteredCards()) {
    const row = document.createElement('label');
    row.className = 'pick-row';
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.value = card.id;
    check.checked = picked.has(card.id);
    const text = document.createElement('span');
    const meta = document.createElement('small');
    meta.textContent = card.chapter;
    const front = document.createElement('span');
    front.className = 'pick-front';
    front.textContent = card.front;
    text.append(meta, front);
    row.append(check, text);
    fragment.append(row);
  }
  pickList.replaceChildren(fragment);
  updatePickStatus();
}

byId('open-pick').addEventListener('click', async () => {
  if (busy) return;
  busy = true;
  picked.clear();
  pickCards = [];
  pickFilter.value = 'new';
  renderPickList();
  byId('pick-status').textContent = '正在读取卡片…';
  byId('pick-scope').textContent = chapterSelect.value || '全部章节';
  message('pick-error', '');
  pickDialog.showModal();
  const query = new URLSearchParams({ deck: state.deckId, chapter: chapterSelect.value });
  try {
    pickCards = await api(`/api/cards?${query}`);
  } catch (error) {
    message('pick-error', error.message, true);
  } finally {
    busy = false;
    renderPickList();
  }
});
byId('close-pick').addEventListener('click', () => { if (!busy) pickDialog.close(); });
pickDialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
pickFilter.addEventListener('change', renderPickList);
pickList.addEventListener('change', event => {
  const { value, checked } = event.target;
  if (checked) picked.add(value);
  else picked.delete(value);
  updatePickStatus();
});
byId('pick-order').addEventListener('submit', event => {
  event.preventDefault();
  if (busy) return;
  picked.clear();
  for (const card of filteredCards().slice(0, byId('pick-count').valueAsNumber)) picked.add(card.id);
  renderPickList();
  pickList.scrollTop = 0;
});
byId('pick-clear').addEventListener('click', () => {
  picked.clear();
  renderPickList();
});
byId('pick-start').addEventListener('click', async () => {
  if (busy || !picked.size) return;
  busy = true;
  updatePickStatus();
  const ids = pickCards.filter(card => picked.has(card.id)).map(card => card.id);
  try {
    await beginStudy('manual', ids);
    pickDialog.close();
    byId('front').focus();
  } catch (error) {
    message('pick-error', error.message, true);
  } finally {
    busy = false;
    updatePickStatus();
    render();
  }
});

function invalidatePreview() {
  previewData = null;
  confirmImport.disabled = true;
  byId('preview').hidden = true;
  message('import-message', '');
}

for (const id of ['open-import', 'empty-import']) byId(id).addEventListener('click', () => dialog.showModal());
byId('close-import').addEventListener('click', () => dialog.close());
dialog.addEventListener('cancel', event => { if (importBusy) event.preventDefault(); });
importForm.addEventListener('input', invalidatePreview);
fileInput.addEventListener('change', () => {
  if (fileInput.files[0] && (!nameInput.value || nameInput.dataset.auto === nameInput.value)) {
    nameInput.value = fileInput.files[0].name.replace(/\.csv$/i, '').slice(0, 120);
    nameInput.dataset.auto = nameInput.value;
  }
});

function setImportBusy(value) {
  importBusy = value;
  for (const input of importForm.querySelectorAll('input')) input.disabled = value;
  byId('close-import').disabled = previewButton.disabled = value;
  confirmImport.disabled = value || !previewData;
}

importForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (importBusy) return;
  invalidatePreview();
  const file = fileInput.files[0];
  if (!file) return;
  if (file.size > 4 * 1024 * 1024) {
    message('import-message', 'CSV 文件超过首版的 4 MB 请求限制。', true);
    return;
  }
  setImportBusy(true);
  try {
    let csv;
    try {
      csv = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    } catch {
      throw new Error('无法按 UTF-8 读取此文件，请选择墨墨原始导出文件。');
    }
    const data = {
      name: nameInput.value, csv,
      options: {
        instructions: byId('instructions').checked,
        emptyBack: byId('empty-back').checked,
        images: byId('images').checked,
      },
    };
    const result = await api('/api/preview', data);
    byId('preview-count').textContent = `读到 ${result.total} 条 · 将导入 ${result.add} 张（${result.chapters} 个章节）`;
    byId('preview-notes').textContent = `使用说明 ${result.instructions} · 空背面 ${result.emptyBack} · 图片占位 ${result.images} · 跳过 ${result.skipped} · 重复 ${result.duplicate}`;
    byId('examples').replaceChildren(...result.examples.map(card => {
      const example = document.createElement('details');
      const front = document.createElement('summary');
      const back = document.createElement('div');
      example.className = 'example';
      front.textContent = card.front;
      back.className = 'example-text';
      back.textContent = card.back || '这张卡没有背面文字。';
      example.append(front, back);
      return example;
    }));
    byId('preview').hidden = false;
    if (result.add) previewData = data;
  } catch (error) {
    message('import-message', error.message, true);
  } finally {
    setImportBusy(false);
  }
});

confirmImport.addEventListener('click', async () => {
  if (importBusy || !previewData) return;
  setImportBusy(true);
  try {
    const result = await api('/api/import', previewData);
    importForm.reset();
    invalidatePreview();
    dialog.close();
    message('notice', `已导入 ${result.added} 张卡片。`);
    await refresh(result.deckId ?? '', '');
  } catch (error) {
    message('import-message', error.message, true);
  } finally {
    setImportBusy(false);
  }
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refresh();
});
async function initialize() {
  await refresh();
  const previous = sessionStorage.getItem('study-round');
  if (!previous) return;
  try { await readRound(previous); render(); }
  catch { sessionStorage.removeItem('study-round'); }
}
initialize();
