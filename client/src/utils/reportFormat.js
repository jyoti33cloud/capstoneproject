// Report days arrive as YYYY-MM-DD. `new Date(text)` would read that as midnight
// UTC, which is the day before anywhere west of it, so the parts are used directly.
export function parseDay(value) {
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  return new Date(year, month - 1, day);
}

// Shown where there is nothing to calculate from, such as a rate of no sessions.
const NONE = '—';
const isMissing = (value) => value === null || value === undefined;

export const formatDay = (value) => (isMissing(value) ? NONE : parseDay(value).toLocaleDateString());
export const formatMonth = (value) =>
  parseDay(value).toLocaleDateString('en-US', { year: 'numeric', month: 'short' });
export const formatPercent = (value) => (isMissing(value) ? NONE : `${value}%`);
export const formatHours = (value, unit = '') =>
  isMissing(value) ? NONE : `${parseFloat(value).toFixed(2)}${unit}`;
