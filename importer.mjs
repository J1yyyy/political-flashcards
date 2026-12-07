const columns = ['章节', '正面', '背面', '卡片ID'];

export function parseMarkji(text) {
  const source = text.replace(/^\uFEFF/, '');
  const field = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|\n|\r|$)/uy;
  const records = [];
  let row = [];
  let offset = 0;
  while (offset < source.length || row.length) {
    field.lastIndex = offset;
    const match = field.exec(source);
    if (!match) throw new Error(`第 ${records.length + 1} 条 CSV 记录的引号或分隔符有误。`);
    offset = field.lastIndex;
    row.push(match[1]?.replaceAll('""', '"') ?? match[2]);
    if (match[3] === ',') continue;
    if (row.length !== 1 || row[0] !== '') records.push(row);
    row = [];
  }
  const header = records.shift();
  if (header?.length !== columns.length || !columns.every((column, i) => header[i] === column)) {
    throw new Error('请选择墨墨导出的 CSV，表头应为「章节、正面、背面、卡片ID」。');
  }
  const cards = records.map((record, i) => {
    if (record.length !== columns.length) throw new Error(`第 ${i + 1} 张卡的列数有误。`);
    const [chapter, front, back, sourceId] = record;
    if (!front.trim() || !sourceId.trim()) throw new Error(`第 ${i + 1} 张卡缺少正面或卡片 ID。`);
    return { chapter: chapter.trim() || '未分类', front, back, sourceId: sourceId.trim() };
  });
  if (!cards.length) throw new Error('这个 CSV 没有卡片。');
  return cards;
}

export function selectImport(cards, existing, options) {
  const seen = new Set(existing.map(card => card.sourceId));
  const counts = { total: cards.length, instructions: 0, emptyBack: 0, images: 0, skipped: 0, duplicate: 0 };
  const selected = [];
  for (const card of cards) {
    const instructions = card.chapter.includes('卡组使用说明');
    const emptyBack = !card.back.trim();
    const images = card.front.includes('[图片]') || card.back.includes('[图片]');
    counts.instructions += Number(instructions);
    counts.emptyBack += Number(emptyBack);
    counts.images += Number(images);
    if ((instructions && !options.instructions) || (emptyBack && !options.emptyBack) || (images && !options.images)) {
      counts.skipped++;
      continue;
    }
    if (seen.has(card.sourceId)) {
      counts.duplicate++;
      continue;
    }
    seen.add(card.sourceId);
    selected.push(card);
  }
  return { counts, selected };
}
