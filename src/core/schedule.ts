interface TimeOfDay {
  h: number;
  mi: number;
  s: number;
}

const TIME_OF_DAY_PATTERN = /^(\d{2}):(\d{2}):(\d{2})$/;

function parseTimeOfDayString(raw: string): TimeOfDay | null {
  const m = TIME_OF_DAY_PATTERN.exec(raw.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  const s = Number(m[3]);
  if (h > 23 || mi > 59 || s > 59) return null;
  return { h, mi, s };
}

function compareTimeOfDay(a: TimeOfDay, b: TimeOfDay): number {
  return a.h - b.h || a.mi - b.mi || a.s - b.s;
}

/**
 * Validasi + normalisasi array "HH:MM:SS" dari payload user — di-sort
 * ascending & di-dedupe. Null kalau array-nya kosong atau ada entry yang
 * formatnya/nilainya invalid.
 */
export function parseTimesOfDayArray(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;

  const withParsed: { raw: string; t: TimeOfDay }[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') return null;
    const t = parseTimeOfDayString(item);
    if (!t) return null;
    withParsed.push({ raw: item.trim(), t });
  }

  withParsed.sort((a, b) => compareTimeOfDay(a.t, b.t));

  const seen = new Set<string>();
  const result: string[] = [];
  for (const { raw: r, t } of withParsed) {
    const key = `${t.h}:${t.mi}:${t.s}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(r);
  }
  return result;
}

function wibDayOf(instant: Date): { y: number; mo: number; d: number } {
  const wibShifted = new Date(instant.getTime() + 7 * 60 * 60 * 1000);
  return {
    y: wibShifted.getUTCFullYear(),
    mo: wibShifted.getUTCMonth(),
    d: wibShifted.getUTCDate(),
  };
}

function wibSlotInstant(day: { y: number; mo: number; d: number }, t: TimeOfDay): Date {
  return new Date(Date.UTC(day.y, day.mo, day.d, t.h, t.mi, t.s) - 7 * 60 * 60 * 1000);
}

function addWibDays(day: { y: number; mo: number; d: number }, n: number) {
  const asUtc = new Date(Date.UTC(day.y, day.mo, day.d));
  asUtc.setUTCDate(asUtc.getUTCDate() + n);
  return { y: asUtc.getUTCFullYear(), mo: asUtc.getUTCMonth(), d: asUtc.getUTCDate() };
}

/**
 * Hitung next_run_at berikutnya, dipakai sama persis buat advance normal
 * (afterInstant = next_run_at yang baru trigger) maupun catch-up abis
 * downtime (afterInstant = NOW() aktual) — nggak ada percabangan khusus,
 * dua kasus itu ke-handle otomatis oleh algoritma yang sama:
 *
 * 1. Cari slot di `timesOfDay` pada hari kalender WIB dari `afterInstant`
 *    yang > afterInstant — kalau ketemu, itu jawabannya.
 * 2. Kalau nggak ada (slot terakhir hari itu udah kelewat), lompat ke
 *    hari + `intervalDays`, pakai slot pertama.
 */
export function computeNextRunAt(
  afterInstant: Date,
  timesOfDay: string[],
  intervalDays: number
): Date {
  const parsed = timesOfDay
    .map((s) => parseTimeOfDayString(s))
    .filter((t): t is TimeOfDay => t !== null)
    .sort(compareTimeOfDay);

  if (parsed.length === 0) {
    throw new Error('computeNextRunAt: timesOfDay kosong/invalid');
  }

  const day0 = wibDayOf(afterInstant);
  for (const t of parsed) {
    const candidate = wibSlotInstant(day0, t);
    if (candidate.getTime() > afterInstant.getTime()) return candidate;
  }

  const nextDay = addWibDays(day0, intervalDays);
  return wibSlotInstant(nextDay, parsed[0]);
}
