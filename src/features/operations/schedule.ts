/**
 * Wall-clock math in an IANA time zone with nothing but `Intl` (no extra deps).
 */

interface Parts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** The wall-clock fields of `at` in `timeZone`. */
export function zonedParts(at: Date, timeZone: string): Parts {
  const out: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(at)) if (p.type !== 'literal') out[p.type] = Number(p.value);
  return { year: out.year!, month: out.month!, day: out.day!, hour: out.hour! % 24, minute: out.minute!, second: out.second! };
}

/** `timeZone`'s UTC offset (ms, east positive) at instant `t`. */
function offsetAt(t: number, timeZone: string): number {
  const p = zonedParts(new Date(t), timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - (t - (t % 1000 + 1000) % 1000);
}

/** `YYYY-MM-DD` of `at` in `timeZone`. */
export function localDate(at: Date, timeZone: string): string {
  const p = zonedParts(at, timeZone);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/**
 * The instant at which the wall clock in `timeZone` reads `date` `HH:MM`.
 * A time skipped by a DST jump resolves to the instant just after the jump
 * (e.g. 02:30 on a spring-forward night → 03:30); a repeated time resolves to
 * its first occurrence.
 */
export function zonedTimeToUtc(date: string, time: string, timeZone: string): Date {
  const [y, mo, d] = date.split('-').map(Number) as [number, number, number];
  const [h, mi] = time.split(':').map(Number) as [number, number];
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  // Try both offsets around the guess; prefer the earliest instant that reads back as the wall time.
  const o1 = offsetAt(wall - 86_400_000 / 2, timeZone);
  const o2 = offsetAt(wall + 86_400_000 / 2, timeZone);
  const candidates = [...new Set([wall - o1, wall - o2])].sort((a, b) => a - b);
  for (const c of candidates) if (c + offsetAt(c, timeZone) === wall) return new Date(c);
  // Skipped wall time (spring forward): the offset before the jump lands just after it.
  return new Date(wall - Math.min(o1, o2));
}

/** Adds `n` calendar days to a `YYYY-MM-DD`. */
export function addDays(date: string, n: number): string {
  const [y, mo, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, mo - 1, d + n)).toISOString().slice(0, 10);
}

/** The first instant strictly after `now` at which the clock in `timeZone` reads `time`. */
export function nextFireTime(now: Date, time: string, timeZone: string): Date {
  const today = localDate(now, timeZone);
  const t = zonedTimeToUtc(today, time, timeZone);
  if (t.getTime() > now.getTime()) return t;
  return zonedTimeToUtc(addDays(today, 1), time, timeZone);
}

/** `YYYY-MM-DD HH:MM` in `timeZone` — for display. */
export function formatLocal(at: Date, timeZone: string): string {
  const p = zonedParts(at, timeZone);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${p.year}-${two(p.month)}-${two(p.day)} ${two(p.hour)}:${two(p.minute)}`;
}

/** Display of an ISO timestamp from Cezar, or the raw text when it does not parse. */
export function formatIso(iso: string, timeZone: string): string {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? formatLocal(new Date(t), timeZone) : iso;
}

/** `3일 4시간`, `2시간 5분`, `7분`. */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d}일 ${h}시간` : h ? `${h}시간 ${m}분` : `${m}분`;
}
