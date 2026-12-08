import { DAY, RELEARN, review } from './srs.mjs';

export function dayKey(now) {
  const date = new Date(now);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${String(date.getDate()).padStart(2, '0')}`;
}

export function dayStart(now, offset = 0) {
  const date = new Date(now);
  date.setDate(date.getDate() + offset);
  return date.setHours(0, 0, 0, 0);
}

export function dailyPlan(deck, chapter, now) {
  const today = dayKey(now);
  const yesterday = dayKey(dayStart(now, -1));
  const settings = { newLimit: 20, reviewLimit: null, ...deck.settings };
  const extra = deck.extraNew?.day === today ? deck.extraNew.count : 0;
  const startedToday = card => !!card.firstReview && dayKey(card.firstReview) === today;
  const finishedToday = card => card.completedDay === today ||
    (card.completedDay === undefined && !!card.reps && dayKey(card.lastReview) === today &&
      card.due - card.lastReview !== RELEARN);
  const started = deck.cards.filter(startedToday).length;
  const learned = deck.cards.filter(card => finishedToday(card) && startedToday(card)).length;
  const reviewed = deck.cards.filter(card => finishedToday(card) && !startedToday(card)).length;
  const pool = deck.cards.filter(card => !card.suspended && (!chapter || card.chapter === chapter));
  const active = pool.filter(card => card.reps);
  const pending = card => card.relearning ?? card.due - card.lastReview === RELEARN;
  const due = active.filter(card => card.due <= now).sort((a, b) =>
    Number(pending(b)) - Number(pending(a)) ||
    dayStart(a.due) - dayStart(b.due) ||
    (b.difficulty ?? 5) - (a.difficulty ?? 5) || a.due - b.due);
  const recent = active.filter(card => dayKey(card.lastReview) === yesterday &&
    (!pending(card) || card.due <= now)).sort((a, b) => (a.stability ?? 0) - (b.stability ?? 0));
  const fresh = pool.filter(card => !card.reps);
  const limit = settings.newLimit + extra;
  const remaining = Math.max(0, limit - started);
  const late = due.reduce((max, card) => Math.max(max, Math.round((dayStart(now) - dayStart(card.due)) / DAY)), 0);
  const nextDue = active.reduce((next, card) => card.due > now && (!next || card.due < next) ? card.due : next, null);
  return { due, recent, fresh, settings, limit, remaining, learned, reviewed, started, late, nextDue };
}

export const queueItem = card => ({ id: card.sourceId, reps: card.reps, kind: 'normal' });

export function roundQueue(round, deck, now, remaining) {
  const byId = new Map(deck.cards.map(card => [card.sourceId, card]));
  return round.queue.filter(item => {
    const card = byId.get(item.id);
    if (!card || card.suspended || card.reps !== item.reps) return false;
    if (item.kind !== 'normal') return true;
    if (card.forgetDay === dayKey(now) && card.forgetCount >= 3 && card.due > now) return false;
    if (card.relearning && card.due > now) return false;
    return round.mode !== 'learn' || remaining > 0;
  });
}

export function nextItem(queue, now) {
  return queue.find(item => item.kind === 'relearn' && item.seen.length >= 3) ??
    queue.find(item => item.kind !== 'relearn') ??
    queue.find(item => item.readyAt <= now);
}

export function gradeCard(card, rating, kind, now) {
  const today = dayKey(now);
  if (rating === 'known') return {
    card: { ...card, firstReview: card.firstReview ?? now, suspended: true, completedDay: today }, action: 'known',
  };
  if (kind === 'fuzzy_repeat' && rating !== 1) return { card, action: 'confirmed' };

  const updated = review(card, rating, now);
  updated.relearning = rating === 1;
  if (rating === 1) {
    updated.completedDay = card.completedDay ??
      (card.reps && dayKey(card.lastReview) === today && card.due - card.lastReview !== RELEARN ? today : '');
    updated.forgetDay = today;
    updated.forgetCount = (card.forgetDay === today ? card.forgetCount : 0) + 1;
    updated.lapses = (card.lapses ?? 0) + 1;
    if (updated.forgetCount >= 3) updated.due = dayStart(now, 1);
    return { card: updated, action: updated.forgetCount < 3 ? 'relearn' : 'tomorrow' };
  }
  updated.completedDay = today;
  if (rating === 2 && card.fuzzyDay !== today) {
    updated.fuzzyDay = today;
    return { card: updated, action: 'fuzzy_repeat' };
  }
  return { card: updated, action: 'done' };
}

export function advanceQueue(queue, item, outcome) {
  const rest = queue.filter(entry => entry !== item).map(entry => {
    if (entry.kind !== 'relearn' || entry.id === item.id || entry.seen.includes(item.id) || entry.seen.length >= 3) return entry;
    return { ...entry, seen: [...entry.seen, item.id] };
  });
  if (outcome.action === 'relearn') {
    rest.push({ id: item.id, reps: outcome.card.reps, kind: 'relearn', readyAt: outcome.card.due, seen: [] });
  } else if (outcome.action === 'fuzzy_repeat') {
    rest.push({ id: item.id, reps: outcome.card.reps, kind: 'fuzzy_repeat' });
  }
  return rest;
}
