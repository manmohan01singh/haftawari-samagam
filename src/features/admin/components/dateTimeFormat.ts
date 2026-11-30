/**
 * Human date/time formatting for the admin DateTimeField (P0-2).
 * One place so the wizard, the Sessions form and the Hosted panel
 * all read the same way: "Sat 6 Dec 2026, 4:00 PM".
 */
export function formatDateTimeHuman(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-IN', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
}

/** "4:00 PM" from an ISO instant (device-local). */
export function formatTimeHumanFromIso(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true });
}

/** "4:00 PM" from an "HH:MM" 24-hour string. */
export function formatTimeHuman(hhmm: string): string {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return hhmm;
  const h = Number(m[1]);
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${m[2]} ${suffix}`;
}

/** Local "HH:MM" for a Date — the recurring-template time format. */
export function toLocalHhMm(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Local YYYY-MM-DD for a Date — the web date input's value format. */
export function toLocalDateKey(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
