export const DAY = 24 * 60 * 60 * 1000;
export const RELEARN = 10 * 60 * 1000;

// FSRS-5 model defaults. The app uses a fixed 10-minute relearning step.
const w = [
  0.40255, 1.18385, 3.173, 15.69105, 7.1949, 0.5345, 1.4604, 0.0046,
  1.54575, 0.1192, 1.01925, 1.9395, 0.11, 0.29605, 2.2698, 0.2315,
  2.9898, 0.51655, 0.6621,
];
const factor = 19 / 81;
const clamp = (value, min, max) => Math.max(min, Math.min(value, max));
const initialDifficulty = rating => clamp(w[4] - Math.exp(w[5] * (rating - 1)) + 1, 1, 10);

export function review(card, rating, now) {
  let stability = w[rating - 1];
  let difficulty = initialDifficulty(rating);
  if (card.reps) {
    const elapsed = Math.max(0, Math.floor((now - card.lastReview) / DAY));
    const oldDifficulty = card.difficulty;
    const oldStability = card.stability;
    const adjustment = -w[6] * (rating - 3) * (10 - oldDifficulty) / 9;
    difficulty = clamp(w[7] * initialDifficulty(4) + (1 - w[7]) * (oldDifficulty + adjustment), 1, 10);
    const recall = (1 + factor * elapsed / oldStability) ** -0.5;
    if (elapsed === 0) {
      stability = oldStability * Math.exp(w[17] * (rating - 3 + w[18]));
    } else if (rating === 1) {
      const forgotten = w[11] * oldDifficulty ** -w[12] *
        ((oldStability + 1) ** w[13] - 1) * Math.exp(w[14] * (1 - recall));
      stability = Math.min(forgotten, oldStability / Math.exp(w[17] * w[18]));
    } else {
      const gain = Math.exp(w[8]) * (11 - oldDifficulty) * oldStability ** -w[9] *
        Math.expm1(w[10] * (1 - recall));
      stability = oldStability * (1 + gain * (rating === 2 ? w[15] : 1));
    }
  }
  stability = clamp(stability, 0.01, 36500);
  // At the default 90% retention, the interval in days equals stability.
  const interval = rating === 1 ? RELEARN : clamp(Math.round(stability), 1, 365) * DAY;
  return {
    ...card, stability, difficulty, due: now + interval, lastReview: now,
    firstReview: card.firstReview ?? now, reps: card.reps + 1,
  };
}
