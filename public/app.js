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
const ratingButtons = [...document.querySelectorAll('[data-rating]')];
const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' });
const dueFormat = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
let state = { decks: [] };
let studying = false;
let revealed = false;
let busy = false;
let turnTimer;
let previewData;
let importBusy = false;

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
  byId('dashboard').hidden = studying;
  byId('study').hidden = !studying;
  byId('open-import').hidden = studying;
  byId('empty').hidden = state.decks.length > 0;
  byId('plan').hidden = !state.decks.length;
  byId('today').textContent = dateFormat.format(new Date());
  deckSelect.disabled = chapterSelect.disabled = busy;
  byId('due').textContent = state.due ?? 0;
  byId('fresh').textContent = state.fresh ?? 0;
  byId('finished').textContent = state.finished ?? 0;
  byId('start').disabled = busy || !state.card;
  const nextText = state.nextDue ? `下次复习 ${dueFormat.format(state.nextDue)}` : '';
  byId('overview-next').hidden = !!state.card || !nextText;
  byId('overview-next').textContent = nextText;
  if (state.nextDue && !state.card) {
    turnTimer = setTimeout(() => refresh(), Math.max(500, Math.min(60000, state.nextDue - Date.now())));
  }
  if (!studying) return;
  const card = state.card;
  byId('remaining').textContent = `剩余 ${state.due + state.fresh} 张`;
  byId('study-chapter').textContent = card?.chapter ?? '';
  byId('front').textContent = card?.front ?? '当前章节暂无待背卡片';
  byId('answer-text').textContent = card?.back || '这张卡没有背面文字。';
  byId('answer').hidden = !card || !revealed;
  byId('reveal').hidden = !card || revealed;
  byId('reveal').disabled = busy;
  byId('ratings').hidden = !card || !revealed;
  byId('done-next').hidden = !!card || !nextText;
  byId('done-next').textContent = nextText;
  for (const button of ratingButtons) button.disabled = busy;
}

function acceptState(next, chapter) {
  const sameCard = state.deckId === next.deckId && state.card?.sourceId === next.card?.sourceId &&
    state.card?.reps === next.card?.reps;
  if (!sameCard) revealed = false;
  state = next;
  deckSelect.replaceChildren(...next.decks.map(deck => new Option(`${deck.name} · ${deck.size} 张`, deck.id)));
  deckSelect.value = next.deckId ?? '';
  chapterSelect.replaceChildren(new Option('全部章节', ''), ...(next.chapters ?? []).map(item => new Option(item, item)));
  chapterSelect.value = next.chapters?.includes(chapter) ? chapter : '';
}

async function readState(deck, chapter) {
  const query = new URLSearchParams({ deck, chapter });
  acceptState(await api(`/api/state?${query}`), chapter);
}

async function refresh(deck = deckSelect.value, chapter = chapterSelect.value) {
  if (busy) return;
  busy = true;
  render();
  try {
    await readState(deck, chapter);
  } catch (error) {
    message('notice', error.message || '连接失败，请刷新页面重试。', true);
  } finally {
    busy = false;
    render();
  }
}

deckSelect.addEventListener('change', () => refresh(deckSelect.value, ''));
chapterSelect.addEventListener('change', () => refresh());
byId('start').addEventListener('click', () => {
  studying = true;
  revealed = false;
  message('notice', '');
  render();
  byId('front').focus();
});
byId('back').addEventListener('click', () => {
  studying = false;
  revealed = false;
  render();
  refresh();
});
byId('reveal').addEventListener('click', () => {
  revealed = true;
  render();
  ratingButtons[0].focus({ preventScroll: true });
});

for (const button of ratingButtons) {
  button.addEventListener('click', async () => {
    if (busy || !revealed || !state.card) return;
    busy = true;
    render();
    const chapter = chapterSelect.value;
    let advanced = false;
    try {
      const next = await api('/api/review', {
        deckId: state.deckId, chapter, cardId: state.card.sourceId,
        reps: state.card.reps, rating: Number(button.dataset.rating),
      });
      acceptState(next, chapter);
      advanced = true;
      message('notice', '');
    } catch (error) {
      message('notice', error.message, true);
      if (error.status === 409) {
        try {
          await readState(state.deckId, chapter);
          advanced = true;
        } catch (refreshError) {
          message('notice', refreshError.message, true);
        }
      }
    } finally {
      busy = false;
      render();
      if (advanced && studying) {
        window.scrollTo(0, 0);
        byId('front').focus({ preventScroll: true });
      }
    }
  });
}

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
refresh();
