/**
 * Okno načítání pro rostoucí kolekce (skladové pohyby, bankovní transakce).
 * Výchozích 90 dní drží počet čtení Firestore nízko; uživatel může okno
 * rozšířit na rok a potom na celou historii. null = bez omezení.
 */
export type ReadWindowDays = 90 | 365 | null;

export const DEFAULT_READ_WINDOW_DAYS: ReadWindowDays = 90;

export function nextReadWindow(current: ReadWindowDays): ReadWindowDays {
  if (current === 90) return 365;
  return null;
}

export function readWindowStart(days: ReadWindowDays, now: Date = new Date()): Date | null {
  if (days === null) return null;
  const start = new Date(now.getTime());
  start.setDate(start.getDate() - days);
  start.setHours(0, 0, 0, 0);
  return start;
}

export function readWindowLabel(days: ReadWindowDays): string {
  if (days === null) return 'celá historie';
  if (days === 365) return 'posledních 365 dní';
  return 'posledních 90 dní';
}
