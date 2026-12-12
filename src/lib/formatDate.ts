/**
 * Date display helpers for the profile fields (Jacob's idea, Dec 2026).
 *
 * Dates in this app are 'YYYY-MM-DD' strings, never Date objects: the DATE type
 * parser in server/db/index.ts keeps them raw so comparisons against todayIso()
 * stay in the user's own calendar day. Parsing here is only for display, at
 * noon, so a timezone shift can never roll the day back.
 */

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** "2024-09-01" -> "Sep 2024". Empty string for anything unparseable. */
export function formatMonthYear(d: string | null | undefined): string {
  if (!d || !ISO_DAY.test(d)) return '';
  const t = new Date(`${d}T12:00:00`);
  return Number.isNaN(t.getTime()) ? '' : t.toLocaleDateString('en-GB', { month: 'short', year: 'numeric' });
}

/** "2024-09-01" -> "1 Sep 2024". Empty string for anything unparseable. */
export function formatDay(d: string | null | undefined): string {
  if (!d || !ISO_DAY.test(d)) return '';
  const t = new Date(`${d}T12:00:00`);
  return Number.isNaN(t.getTime()) ? '' : t.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}
