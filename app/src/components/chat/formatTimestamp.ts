const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export function formatTimestamp(ms: number, locale: string, justNow: string, minutesAgo: (m: number) => string): string {
  const now = Date.now();
  const diff = Math.max(0, now - ms);
  if (diff < 60_000) return justNow;
  if (diff < 3_600_000) return minutesAgo(Math.floor(diff / 60_000));
  const d = new Date(ms);
  const today = new Date(now);
  const isToday =
    d.getDate() === today.getDate() &&
    d.getMonth() === today.getMonth() &&
    d.getFullYear() === today.getFullYear();
  if (isToday) return d.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
  const dayStr = d.toLocaleDateString(locale, diff > WEEK_MS
    ? { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' }
    : { weekday: 'short' });
  const timeStr24 = d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false });
  return `${dayStr} ${timeStr24}`;
}
