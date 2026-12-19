export interface SiteConfig {
  id: string;
  name: string;
  /** how many workers every shift needs at this site (default 1). When generating the schedule,
   *  each shift that has fewer slots than this gets extra slots with the same hours. */
  staffPerShift?: number;
  /** how many workers each shift CATEGORY (morning / afternoon / night) needs per day - several
   *  shift types of one category count together (לילה + לילה קנה 2 = 2 at night).
   *  Default: DEFAULT_STAFF_PER_CATEGORY (2), like in the field. */
  staffPerCategory?: number;
}

/**
 * Each site is a completely independent copy of the app's data (employees, shift types,
 * schedules, preferences, audit log) - switching sites swaps out the entire dataset, so nothing
 * from one site can ever leak into or affect the other.
 */
export const SITES: SiteConfig[] = [
  { id: 'sarat-harevacha', name: 'שרת הרווחה' },
  { id: 'hagana-hasviva', name: 'שר הגנת הסביבה' },
  { id: 'sarat-hatikshoret', name: 'שרת התקשורת' },
  { id: 'sar-hachutz', name: 'שר החוץ-2 במשמרת', staffPerShift: 2 },
];

// keep the original default site (not simply the first in the list), so anyone who hasn't picked a
// site yet still lands on the same data as before
export const DEFAULT_SITE_ID = 'hagana-hasviva';

export const CURRENT_SITE_STORAGE_KEY = 'shift-scheduler-current-site';
