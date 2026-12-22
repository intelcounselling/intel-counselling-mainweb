// Which session slots can still be booked. The one place these rules live.
// Dates are 'YYYY-MM-DD', times 'hh:mm AM/PM', both India time.
import { getSetting, setSetting, getTakenTimes, holderId } from './db.js';

export { holderId };

const DEFAULTS = {
  days: [0, 1, 2, 3, 4, 5, 6], // 0 = Sunday
  times: ['09:00 AM', '10:30 AM', '01:00 PM', '02:30 PM', '04:00 PM'],
  blocked: [],
};
const TIME = /^(0[1-9]|1[0-2]):([0-5]\d) (AM|PM)$/;

export const isDate = (d) =>
  /^\d{4}-\d{2}-\d{2}$/.test(String(d)) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) &&
  new Date(`${d}T00:00:00Z`).toISOString().startsWith(d);

const minutes = (t) => {
  const [, h, m, ap] = t.match(TIME);
  return ((Number(h) % 12) + (ap === 'PM' ? 12 : 0)) * 60 + Number(m);
};
const startsAt = (date, time) => Date.parse(`${date}T00:00:00+05:30`) + minutes(time) * 60_000;

export async function getAvailability() {
  const saved = await getSetting('availability');
  return saved ? JSON.parse(saved) : structuredClone(DEFAULTS);
}

export async function saveAvailability({ days, times, blocked } = {}) {
  const valid = (list, ok) => Array.isArray(list) && list.every(ok);
  if (!valid(days, (d) => Number.isInteger(d) && d >= 0 && d <= 6)) throw new Error('Invalid days');
  if (!valid(times, (t) => TIME.test(t))) throw new Error('Times must look like 09:00 AM');
  if (!valid(blocked, isDate)) throw new Error('Invalid blocked date');
  await setSetting('availability', JSON.stringify({
    days: [...new Set(days)].sort(),
    times: [...new Set(times)].sort((a, b) => minutes(a) - minutes(b)),
    blocked: [...new Set(blocked)].sort(),
  }));
}

export async function openSlots(date, now = Date.now(), holder = null) {
  if (!isDate(date)) return [];
  const { days, times, blocked } = await getAvailability();
  if (!days.includes(new Date(`${date}T00:00:00Z`).getUTCDay()) || blocked.includes(date)) return [];
  const taken = new Set(await getTakenTimes(date, now, holder));
  return times.filter((t) => startsAt(date, t) > now && !taken.has(t));
}

// ponytail: in-process queue, so check-then-hold is atomic on one server only.
// Use a unique index on (slot_date, slot_time) if a second instance is added.
let queue = Promise.resolve();
export function withSlotLock(fn) {
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
}
