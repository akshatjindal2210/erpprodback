function todayYmd() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Store as DATE (calendar day). Accepts YYYY-MM-DD, YYYY-MM, or ISO datetime.
 * YYYY-MM → that month's 1st; missing → today's date.
 */
export function normalizeShortageMonth(value, fallbackDate) {
  const pick = (rawIn) => {
    if (rawIn == null) return null;
    if (rawIn instanceof Date && !Number.isNaN(rawIn.getTime())) {
      const y = rawIn.getUTCFullYear();
      const m = String(rawIn.getUTCMonth() + 1).padStart(2, "0");
      const d = String(rawIn.getUTCDate()).padStart(2, "0");
      return `${y}-${m}-${d}`;
    }
    const raw = String(rawIn).trim();
    if (!raw) return null;
    const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
    if (/^\d{4}-\d{2}$/.test(raw)) return `${raw}-01`;
    return null;
  };

  return pick(value) || pick(fallbackDate) || todayYmd();
}

/**
 * true when a shortage month is before the current month (Old Month → violet row on the pages).
 * Example (today Dec 2026): "2026-11-01" → true · "2026-12-01" → false
 */
export function isOldMonth(month) {
  if (!month) return false;
  let text = month;
  if (month instanceof Date) text = month.toISOString();
  return String(text).slice(0, 7) < todayYmd().slice(0, 7);
}
