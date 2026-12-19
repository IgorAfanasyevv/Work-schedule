import type {
  Category,
  Employee,
  ShiftInstance,
  ShiftType,
  Eligibility,
  ReplacementOption,
} from './types';

/* ---------------------------------------------------------------------- */
/*  time helpers                                                          */
/* ---------------------------------------------------------------------- */

export function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

export function durationHours(start: string, end: string): number {
  const s = toMinutes(start);
  let e = toMinutes(end);
  if (e <= s) e += 1440;
  return +((e - s) / 60).toFixed(2);
}

/** shifts a "HH:MM" time by N hours (can be negative), wrapping correctly around midnight */
export function addHoursToTime(time: string, hours: number): string {
  let total = toMinutes(time) + hours * 60;
  total = ((total % 1440) + 1440) % 1440;
  const hh = String(Math.floor(total / 60)).padStart(2, '0');
  const mm = String(total % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

/** absolute [start,end] range in minutes-since-week-start, handling overnight wrap */
export function shiftAbsRange(dayIdx: number, start: string, end: string): [number, number] {
  const sMin = toMinutes(start);
  const eMin = toMinutes(end);
  const s = dayIdx * 1440 + sMin;
  const e = eMin <= sMin ? dayIdx * 1440 + eMin + 1440 : dayIdx * 1440 + eMin;
  return [s, e];
}

export function overlaps(a: [number, number], b: [number, number]): boolean {
  return a[0] < b[1] && b[0] < a[1];
}

/** minimum rest required between the end of one shift and the start of the next, in hours -
 *  a person can't be scheduled back-to-back with only a token gap (e.g. finishing a night shift
 *  at 06:00 and starting another at 07:00 is not physically reasonable, even though it doesn't
 *  literally overlap in minutes). Set just below the default shift set's own night-end-to-
 *  afternoon-start gap (21:45–06:00 night, then 13:45 afternoon start = 7h45m) so that normal,
 *  already-expected same-day handover keeps working, while still catching anything meaningfully
 *  tighter than that. */
export const MIN_REST_HOURS = 7;

/** true if two shifts either overlap outright, or don't leave the minimum required rest gap
 *  between them */
export function conflictsWithRestRequirement(a: [number, number], b: [number, number]): boolean {
  if (overlaps(a, b)) return true;
  const gapMinutes = a[0] >= b[1] ? a[0] - b[1] : b[0] - a[1];
  return gapMinutes < MIN_REST_HOURS * 60;
}

/* ---------------------------------------------------------------------- */
/*  ids / instance factory                                                */
/* ---------------------------------------------------------------------- */

export function uid(): string {
  return 'x' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

export function makeInstance(
  day: number,
  st: Pick<ShiftType, 'id' | 'name' | 'start' | 'end' | 'category'>,
  extra?: Partial<ShiftInstance>
): ShiftInstance {
  return {
    id: uid(),
    day,
    shiftTypeId: st.id,
    name: st.name,
    start: st.start,
    end: st.end,
    category: st.category,
    durationHours: durationHours(st.start, st.end),
    employeeId: null,
    tempWorkerName: null,
    manual: false,
    exception: false,
    ...extra,
  };
}

/**
 * Friday & Saturday get reinforced (2-person) coverage automatically, since that's the weekend
 * shift for a security team: every Saturday slot, and every Friday slot except the morning one
 * (which ends before the weekend reinforcement window starts), gets a second slot from the start
 * so the manager never has to remember to click "+ הוסף עובד שני" for the weekend.
 */
export function buildTemplateInstances(shiftTypes: ShiftType[], weekendReinforcement = true): ShiftInstance[] {
  const FRIDAY = 5;
  const SATURDAY = 6;
  const list: ShiftInstance[] = [];
  for (let d = 0; d < 7; d++) {
    shiftTypes.forEach((st) => {
      list.push(makeInstance(d, st));
      // NOTE: 'night' is deliberately excluded here. Every day already has TWO separate night-type
      // shift definitions (לילה + לילה קנה 2, same hours), each needing its own person - that's
      // already "2 people covering the night" without any doubling. Doubling night on top of that
      // demanded 4 different people for Friday/Saturday nights alone, which - combined with the
      // max-3-nights/max-2-consecutive rule - left far more of the week structurally unfillable
      // than intended. Morning/afternoon/other categories still get reinforced on the weekend.
      const needsWeekendReinforcement =
        weekendReinforcement &&
        st.category !== 'night' && (d === SATURDAY || (d === FRIDAY && st.category !== 'morning'));
      if (needsWeekendReinforcement) {
        // the second person works the same hours as the first (like קנה 2)
        list.push(makeInstance(d, st));
      }
    });
  }
  return list;
}

/* ---------------------------------------------------------------------- */
/*  assignee helpers (regular employee OR one-off "מתגבר" reinforcement)  */
/* ---------------------------------------------------------------------- */

/**
 * For sites that need several workers on every shift: makes sure each shift type has at least
 * `staffPerShift` slots on every day, adding empty slots with the shift type's regular hours where
 * there are fewer. Existing slots (and whoever is in them) are kept as they are.
 */
export function ensureMinStaffPerShift(
  instances: ShiftInstance[],
  shiftTypes: ShiftType[],
  staffPerShift: number
): ShiftInstance[] {
  if (staffPerShift <= 1) return instances;
  const result = [...instances];
  for (let d = 0; d < 7; d++) {
    for (const st of shiftTypes) {
      const count = instances.filter((i) => i.day === d && i.shiftTypeId === st.id).length;
      for (let k = count; k < staffPerShift; k++) result.push(makeInstance(d, st));
    }
  }
  // same array back when nothing was missing, so callers can cheaply tell whether anything changed
  return result.length === instances.length ? instances : result;
}

/** default number of workers per shift (morning / afternoon / night), like in the field */
export const DEFAULT_STAFF_PER_CATEGORY = 2;

/** the category a slot belongs to in the regular template (a slot stretched to 12h may have been
 *  re-categorized, e.g. an afternoon slot turned into a 17:45–06:00 night) */
export function baseCategory(inst: ShiftInstance): Category {
  return inst.twelveHour?.originalCategory ?? inst.category;
}

/**
 * Makes sure every regular shift category (morning / afternoon / night) has at least `perCategory`
 * slots on every day. Several shift types of the same category on one day count together - the
 * default set already has two night types (לילה + לילה קנה 2), which IS the night's two people, so
 * nothing is added there. Missing positions get another slot of the category's first shift type
 * at its regular hours. 'other' (ad-hoc) shifts are left alone. Existing slots are kept as they are.
 */
export function ensureMinStaffPerCategory(
  instances: ShiftInstance[],
  shiftTypes: ShiftType[],
  perCategory: number = DEFAULT_STAFF_PER_CATEGORY
): ShiftInstance[] {
  if (perCategory <= 1) return instances;
  const result = [...instances];
  const categories = Array.from(new Set(shiftTypes.map((st) => st.category))).filter((c) => c !== 'other');
  for (let d = 0; d < 7; d++) {
    for (const c of categories) {
      const first = shiftTypes.find((st) => st.category === c)!;
      const count = instances.filter((i) => i.day === d && baseCategory(i) === c).length;
      for (let k = count; k < perCategory; k++) result.push(makeInstance(d, first));
    }
  }
  return result.length === instances.length ? instances : result;
}

export function isAssigned(inst: ShiftInstance): boolean {
  return !!(inst.employeeId || inst.tempWorkerName);
}

/** an instance genuinely needs someone: it's unassigned AND not already covered by someone
 *  else's 12h+ shift that day */
export function needsAttention(instances: ShiftInstance[], inst: ShiftInstance): boolean {
  return !isAssigned(inst) && !isSlotCovered(instances, inst);
}

export function assigneeLabel(inst: ShiftInstance, employees: Employee[]): string | null {
  if (inst.employeeId) {
    const e = employees.find((x) => x.id === inst.employeeId);
    return e ? e.name : '—';
  }
  if (inst.tempWorkerName) return inst.tempWorkerName;
  return null;
}

export type InstanceStatus = 'empty' | 'temp' | 'warn' | 'manual' | 'filled';

export function instanceStatus(inst: ShiftInstance): InstanceStatus {
  if (!isAssigned(inst)) return 'empty';
  if (inst.tempWorkerName) return 'temp';
  if (inst.exception) return 'warn';
  if (inst.manual) return 'manual';
  return 'filled';
}

/* ---------------------------------------------------------------------- */
/*  eligibility / hard constraints                                        */
/* ---------------------------------------------------------------------- */

function isBlocked(employee: Employee, instance: ShiftInstance, weekStartDate: string): boolean {
  return (employee.blocks || []).some((b) => {
    // week-scoped blocks (from the weekly availability grid) only apply to the week they were set for
    if (b.weekStartDate && b.weekStartDate !== weekStartDate) return false;
    if (b.scope === 'day') return b.day === instance.day;
    if (b.scope === 'category')
      return (b.day === 'all' || b.day === instance.day) && b.category === instance.category;
    if (b.scope === 'shift') return b.day === instance.day && b.shiftTypeId === instance.shiftTypeId;
    return false;
  });
}

/**
 * @param weekStartDate ISO date (Sunday) of the week currently being scheduled/edited — required so
 *   week-scoped availability blocks (see EmployeeBlock.weekStartDate) only apply to their own week.
 * @param capField which field on the employee acts as the hard ceiling for shift count.
 *   'maxShifts'    -> used for manual assignment / replacement search (the true hard cap)
 *   'desiredShifts'-> used by the automatic engine, which must never push someone past what they asked for
 */
export function getEligibility(
  employee: Employee,
  instance: ShiftInstance,
  instances: ShiftInstance[],
  weekStartDate: string,
  ignoreInstanceId?: string | null,
  capField: 'maxShifts' | 'desiredShifts' = 'maxShifts',
  /**
   * Instances from the PREVIOUS week's Saturday (already re-tagged to day=-1 by the caller) that
   * could still conflict with this week's Sunday shifts - e.g. a Saturday-night shift ending
   * Sunday morning, too close to a Sunday-morning shift to leave proper rest. Weeks are stored
   * completely independently, so without this the engine has no way to know someone was working
   * until 6/7am Sunday if that shift lives in last week's data. Only ever used for the
   * overlap/rest check - never counted toward this week's shift/night quotas.
   */
  carryOverFromPreviousWeek: ShiftInstance[] = []
): Eligibility {
  const reasons: Eligibility['reasons'] = [];

  if (isBlocked(employee, instance, weekStartDate)) reasons.push({ type: 'blocked' });

  const mine = instances.filter(
    (i) => i.employeeId === employee.id && i.id !== instance.id && i.id !== ignoreInstanceId
  );
  const rangeA = shiftAbsRange(instance.day, instance.start, instance.end);
  const conflicts = mine.filter((i) => conflictsWithRestRequirement(rangeA, shiftAbsRange(i.day, i.start, i.end)));
  const carryOverConflicts = carryOverFromPreviousWeek.filter(
    (i) => i.employeeId === employee.id && conflictsWithRestRequirement(rangeA, shiftAbsRange(i.day, i.start, i.end))
  );
  const allConflicts = [...conflicts, ...carryOverConflicts];
  if (allConflicts.length) reasons.push({ type: 'overlap', conflicts: allConflicts });

  // A person can't work two shifts that both START on the same calendar day — e.g. a morning
  // shift followed by a night shift starting later that same day. This is stricter than pure
  // time-overlap: those two might not literally overlap in minutes, but the person still can't
  // physically do both. The one explicit exception this must NOT block: a night shift that
  // started the PREVIOUS day and only *ends* this morning — that one has day === yesterday, so
  // it doesn't count here, and the person can still pick up e.g. an afternoon shift today.
  const sameStartDay = mine.filter((i) => i.day === instance.day);
  if (sameStartDay.length) reasons.push({ type: 'sameDayShift', conflicts: sameStartDay });

  const currentCount = instances.filter((i) => i.employeeId === employee.id && i.id !== instance.id).length;
  const cap = employee[capField];
  if (currentCount >= cap) {
    reasons.push({ type: capField === 'desiredShifts' ? 'maxDesired' : 'maxShifts', currentCount, cap });
  }

  if (instance.category === 'night') {
    const nightList = instances.filter(
      (i) => i.employeeId === employee.id && i.category === 'night' && i.id !== instance.id
    );
    if (nightList.length >= 3) reasons.push({ type: 'maxNights', count: nightList.length });

    const nightDays = new Set(nightList.map((i) => i.day));
    nightDays.add(instance.day);
    let consecutive = false;
    for (let d = 0; d <= 4; d++) {
      if (nightDays.has(d) && nightDays.has(d + 1) && nightDays.has(d + 2)) consecutive = true;
    }
    if (consecutive) reasons.push({ type: 'consecutiveNights' });
  }

  return { eligible: reasons.length === 0, reasons, conflicts };
}

/* ---------------------------------------------------------------------- */
/*  fairness scoring (lower = better candidate)                           */
/* ---------------------------------------------------------------------- */

/**
 * Lower score = better candidate for this slot.
 *
 * This is a PROPORTIONAL fairness model, not just "who's furthest from their own target":
 * for every shift category (morning/afternoon/night/other), each employee has a "fair share" of
 * that category's total slots this week, proportional to how much they want to work overall
 * (desiredShifts) relative to the whole team. Someone who opened up more availability (a higher
 * desiredShifts) is expected to - and will - absorb proportionally more of every category,
 * nights included, which is exactly what lets a flexible person relieve less-available
 * coworkers instead of the algorithm just splitting things evenly head-count-wise.
 *
 * Without this, two equally-available people could end up with very different night counts
 * purely because of processing order: once someone hits their own overall target they stop being
 * prioritized for anything else, even if their personal night count is still low compared to
 * peers who are equally free to work nights.
 */
export function fairnessScore(
  employee: Employee,
  instance: ShiftInstance,
  instances: ShiftInstance[],
  employees: Employee[]
): number {
  const mine = instances.filter((i) => i.employeeId === employee.id);
  const count = mine.length;

  // RATIOS, not raw counts - this is the key fix. With raw counts, someone who simply asked for a
  // much bigger number of shifts than everyone else would have a numerically huge "deficit" that
  // swamped every other consideration (category variety, streak prevention), causing them to
  // dominate one single shift type across the whole week instead of getting a fair mix. Using
  // "how full is my own target" as a 0..1-ish ratio keeps everyone on the same scale regardless of
  // how big their personal desiredShifts is, while still correctly letting someone with a bigger
  // target keep absorbing more shifts for longer after less-available coworkers fill up.
  const overallRatio = employee.desiredShifts > 0 ? count / employee.desiredShifts : 1;

  const totalDesired = employees.reduce((sum, e) => sum + e.desiredShifts, 0) || 1;
  const teamShare = employee.desiredShifts / totalDesired;

  // same idea per shift category (morning/afternoon/night/other): each employee's fair share of a
  // category is proportional to their share of the whole team's desired workload, and we compare
  // their current count against that share as a ratio - the main lever for balancing e.g. night
  // counts fairly regardless of how big anyone's overall target is
  const totalOfThisCategory = instances.filter((i) => i.category === instance.category).length;
  const categoryCount = mine.filter((i) => i.category === instance.category).length;
  const fairShareOfCategory = teamShare * totalOfThisCategory;
  const categoryRatio = fairShareOfCategory > 0 ? categoryCount / fairShareOfCategory : categoryCount > 0 ? 2 : 0;

  // same for weekend shifts specifically
  const totalWeekendSlots = instances.filter((i) => i.day === 5 || i.day === 6).length;
  const weekendCount = mine.filter((i) => i.day === 5 || i.day === 6).length;
  const fairShareOfWeekend = teamShare * totalWeekendSlots;
  const weekendRatio = fairShareOfWeekend > 0 ? weekendCount / fairShareOfWeekend : weekendCount > 0 ? 2 : 0;

  const twelveHr = mine.filter((i) => i.durationHours >= 11.5).length;

  // Strongly discourage doing the SAME shift category (morning/afternoon/night) on the day right
  // before or right after this one - this is what stops someone from ending up on "morning" five
  // days in a row. It's a soft penalty, not a hard rule: still allowed if nobody else can fill the
  // slot, just deprioritized against anyone who'd bring more variety.
  const sameCategoryAdjacentDay = mine.filter(
    (i) => i.category === instance.category && Math.abs(i.day - instance.day) === 1
  ).length;

  return overallRatio * 100 + categoryRatio * 40 + weekendRatio * 15 + twelveHr * 1 + sameCategoryAdjacentDay * 14;
}

/** among several candidates tied for the best (lowest) fairness score, pick one at random instead
 *  of always the same one - a fully deterministic tie-break is what made one person systematically
 *  "win" every tied slot and dominate a shift type across the week. */
export function pickAmongBest<T>(scored: { item: T; score: number }[]): T {
  const sorted = [...scored].sort((a, b) => a.score - b.score);
  const bestScore = sorted[0].score;
  const tied = sorted.filter((x) => x.score === bestScore);
  return tied[Math.floor(Math.random() * tied.length)].item;
}

/* ---------------------------------------------------------------------- */
/*  full generation (Constraint Satisfaction, MRV heuristic + fairness)   */
/* ---------------------------------------------------------------------- */

/** builds the "day -1" carry-over set from the PREVIOUS week's raw instances - only Saturday
 *  night shifts matter, since that's the only case that can bleed into the following week's
 *  Sunday (a night shift on any other day of the week ends within that same week). */
export function buildCarryOverFromPreviousWeek(previousWeekInstances: ShiftInstance[]): ShiftInstance[] {
  return previousWeekInstances
    .filter((i) => i.day === 6 && i.category === 'night' && i.employeeId)
    .map((i) => ({ ...i, day: -1 }));
}

export function generateFullSchedule(
  employees: Employee[],
  template: ShiftInstance[],
  weekStartDate: string,
  carryOverFromPreviousWeek: ShiftInstance[] = []
): ShiftInstance[] {
  // 12h shifts from a previous run are not part of the template - start from regular hours again
  const instances: ShiftInstance[] = template.map((i) => ({
    ...resetAutoTwelveHour(i),
    employeeId: null,
    tempWorkerName: null,
    manual: false,
    exception: false,
  }));
  let remaining = instances.map((i) => i.id);

  while (remaining.length) {
    let bestId: string | null = null;
    let bestList: Employee[] | null = null;

    for (const id of remaining) {
      const inst = instances.find((i) => i.id === id)!;
      const elig = employees.filter(
        (e) => getEligibility(e, inst, instances, weekStartDate, null, 'desiredShifts', carryOverFromPreviousWeek).eligible
      );
      if (bestList === null || elig.length < bestList.length) {
        bestId = id;
        bestList = elig;
        if (elig.length === 0) break;
      }
    }

    const inst = instances.find((i) => i.id === bestId)!;
    if (!bestList || bestList.length === 0) {
      remaining = remaining.filter((id) => id !== bestId);
      continue;
    }

    const scored = bestList.map((e) => ({ item: e, score: fairnessScore(e, inst, instances, employees) }));
    inst.employeeId = pickAmongBest(scored).id;
    remaining = remaining.filter((id) => id !== bestId);
  }

  // phase 2: only what's still empty gets closed with 12h shifts
  return fillGapsWithTwelveHourShifts(instances, employees, weekStartDate, carryOverFromPreviousWeek);
}

/* ---------------------------------------------------------------------- */
/*  replacement search (direct candidates + depth-2 overlap chains)       */
/* ---------------------------------------------------------------------- */

export function findReplacements(
  instanceId: string,
  instances: ShiftInstance[],
  employees: Employee[],
  weekStartDate: string,
  maxOptions = 3,
  carryOverFromPreviousWeek: ShiftInstance[] = []
): ReplacementOption[] {
  const vacant = instances.find((i) => i.id === instanceId);
  if (!vacant) return [];
  const options: ReplacementOption[] = [];

  const direct = employees
    .map((e) => ({ e, elig: getEligibility(e, vacant, instances, weekStartDate, null, 'maxShifts', carryOverFromPreviousWeek) }))
    .filter((x) => x.elig.eligible)
    .map((x) => ({ e: x.e, score: fairnessScore(x.e, vacant, instances, employees) }))
    .sort((a, b) => a.score - b.score);

  direct.forEach((d) => {
    options.push({ changeCount: 1, changes: [{ instanceId: vacant.id, toEmployeeId: d.e.id }], score: d.score });
  });

  if (options.length < maxOptions) {
    const blockedBySingleConflict = employees
      .map((e) => ({ e, elig: getEligibility(e, vacant, instances, weekStartDate, null, 'maxShifts', carryOverFromPreviousWeek) }))
      .filter(
        (x) =>
          !x.elig.eligible &&
          x.elig.reasons.length === 1 &&
          (x.elig.reasons[0].type === 'overlap' || x.elig.reasons[0].type === 'sameDayShift')
      );

    blockedBySingleConflict.forEach(({ e, elig }) => {
      // only REAL instances from this week can actually be reassigned through this chain - a
      // carry-over conflict from last week's Saturday night has nothing here to reassign
      const conflictInstances = (elig.reasons[0].conflicts || []).filter((c) => instances.some((x) => x.id === c.id));
      if (conflictInstances.length === 0) return;
      const subChanges: { instanceId: string; toEmployeeId: string }[] = [];
      let allResolved = true;

      for (const c of conflictInstances) {
        const cands = employees
          .filter((a) => a.id !== e.id)
          .map((a) => ({ a, elig2: getEligibility(a, c, instances, weekStartDate, c.id, 'maxShifts', carryOverFromPreviousWeek) }))
          .filter((x) => x.elig2.eligible)
          .map((x) => ({ a: x.a, score: fairnessScore(x.a, c, instances, employees) }))
          .sort((x, y) => x.score - y.score);

        if (!cands.length) {
          allResolved = false;
          break;
        }
        subChanges.push({ instanceId: c.id, toEmployeeId: cands[0].a.id });
      }

      if (allResolved) {
        options.push({
          changeCount: 1 + subChanges.length,
          changes: [{ instanceId: vacant.id, toEmployeeId: e.id }, ...subChanges],
          score: fairnessScore(e, vacant, instances, employees),
        });
      }
    });
  }

  options.sort((a, b) => a.changeCount - b.changeCount || a.score - b.score);
  return options.slice(0, maxOptions);
}

/* ---------------------------------------------------------------------- */
/*  "creative" gap-filling: free someone up from a normal shift elsewhere  */
/*  by having a DIFFERENT person cover that slot as an extended 12-hour    */
/*  shift, then move the now-free person onto the vacant/gap slot          */
/* ---------------------------------------------------------------------- */

export interface TwelveHourChainOption {
  vacantInstanceId: string;
  freedEmployeeId: string;
  freedEmployeeName: string;
  /** the shift the freed employee gets pulled off of */
  sourceInstanceId: string;
  sourceDay: number;
  sourceName: string;
  originalStart: string;
  originalEnd: string;
  /** who absorbs that slot into a 12-hour shift instead */
  coveringEmployeeId: string;
  coveringEmployeeName: string;
  newStart: string;
  newEnd: string;
}

export function findTwelveHourChains(
  vacantInstanceId: string,
  instances: ShiftInstance[],
  employees: Employee[],
  weekStartDate: string,
  maxOptions = 3
): TwelveHourChainOption[] {
  const vacant = instances.find((i) => i.id === vacantInstanceId);
  if (!vacant) return [];
  const options: TwelveHourChainOption[] = [];

  for (const E of employees) {
    const eAssignments = instances.filter((i) => i.employeeId === E.id && i.id !== vacantInstanceId);
    for (const S of eAssignments) {
      // would E be eligible for the vacant slot if S weren't tying them up?
      const elig = getEligibility(E, vacant, instances, weekStartDate, S.id);
      if (!elig.eligible) continue;

      const newEnd = addHoursToTime(S.start, 12);
      const candidateInstance: ShiftInstance = { ...S, start: S.start, end: newEnd, durationHours: 12 };

      for (const F of employees) {
        if (F.id === E.id) continue;
        // F must not already be working that day somewhere else
        const fBusyThatDay = instances.some((i) => i.employeeId === F.id && i.day === S.day && i.id !== S.id);
        if (fBusyThatDay) continue;
        const fElig = getEligibility(F, candidateInstance, instances, weekStartDate, S.id);
        if (fElig.eligible) {
          options.push({
            vacantInstanceId,
            freedEmployeeId: E.id,
            freedEmployeeName: E.name,
            sourceInstanceId: S.id,
            sourceDay: S.day,
            sourceName: S.name,
            originalStart: S.start,
            originalEnd: S.end,
            coveringEmployeeId: F.id,
            coveringEmployeeName: F.name,
            newStart: S.start,
            newEnd,
          });
          if (options.length >= maxOptions) return options;
        }
      }
    }
  }
  return options;
}

/* ---------------------------------------------------------------------- */
/*  decision explanation (section 32 of the spec)                         */
/* ---------------------------------------------------------------------- */

const LONG_SHIFT_HOURS = 11.5;
/** handover slack: a covering shift may start/end up to this many minutes inside the slot's
 *  window (e.g. a 05:45 morning slot vs a 06:00–18:00 12h shift) */
const HANDOVER_TOLERANCE_MIN = 30;

/**
 * The two 12-hour shifts that were set up (by the generator) to cover this empty slot, or null if
 * there is no such arrangement or it's no longer intact (one of them was unassigned, deleted or
 * cut back to normal hours - then the slot is a real hole again).
 */
export function explicitCoverage(instances: ShiftInstance[], target: ShiftInstance): ShiftInstance[] | null {
  if (isAssigned(target) || !target.coveredBy?.length) return null;
  const refs = target.coveredBy.map((id) => instances.find((i) => i.id === id));
  if (refs.some((r) => !r || !isAssigned(r) || r.durationHours < LONG_SHIFT_HOURS)) return null;
  return refs as ShiftInstance[];
}

/** smallest number of the given ranges running at the same time anywhere inside [s, e) */
function minConcurrency(ranges: [number, number][], s: number, e: number): number {
  if (e <= s) return 0;
  const points = new Set<number>([s]);
  ranges.forEach(([a, b]) => {
    if (a > s && a < e) points.add(a);
    if (b > s && b < e) points.add(b);
  });
  let min = Infinity;
  points.forEach((p) => {
    min = Math.min(min, ranges.filter(([a, b]) => a <= p && p < b).length);
  });
  return min === Infinity ? 0 : min;
}

/**
 * Covered by long shifts set up by hand (e.g. a manager created 06:00–18:00 + 18:00–06:00): counts
 * how many people on long shifts are present throughout the slot's whole window, and lets that
 * many of the day's empty slots in this category count as covered - so one 12h pair can never
 * make TWO empty slots look covered. Only long (12h) shifts count: two regular 8h shifts that
 * happen to span a slot (e.g. night + next morning around an empty "night 2") are two different
 * positions, not coverage for a third.
 */
function isCoveredByManualLongShifts(instances: ShiftInstance[], target: ShiftInstance): boolean {
  // long shifts already committed to covering a specific slot can't cover another one too
  const spent = new Set(instances.flatMap((i) => i.coveredBy ?? []));
  const cat = baseCategory(target);
  const [s, e] = shiftAbsRange(target.day, target.start, target.end);
  const ranges = instances
    .filter(
      (i) =>
        isAssigned(i) &&
        i.durationHours >= LONG_SHIFT_HOURS &&
        !spent.has(i.id) &&
        // a slot of this very row (same day + shift type) is its own position, not coverage
        !(i.day === target.day && i.shiftTypeId === target.shiftTypeId)
    )
    .map((i) => shiftAbsRange(i.day, i.start, i.end));
  const capacity = minConcurrency(ranges, s + HANDOVER_TOLERANCE_MIN, e - HANDOVER_TOLERANCE_MIN);
  if (capacity === 0) return false;
  const group = instances.filter(
    (i) => i.day === target.day && baseCategory(i) === cat && !isAssigned(i) && !explicitCoverage(instances, i)
  );
  return group.findIndex((i) => i.id === target.id) < capacity;
}

/** true if this empty slot is not a hole: other people's 12h shifts that day already cover it */
export function isSlotCovered(instances: ShiftInstance[], target: ShiftInstance): boolean {
  if (isAssigned(target)) return false;
  return !!explicitCoverage(instances, target) || isCoveredByManualLongShifts(instances, target);
}

/* ---------------------------------------------------------------------- */
/*  12-hour gap filling (generator phase 2)                               */
/*                                                                        */
/*  12h shifts are NOT part of the regular template. After the normal     */
/*  8h assignment, every slot still left empty is closed - if possible -  */
/*  by stretching two people already working that day into 12h shifts:    */
/*  one 05:45–18:00 and one 17:45–06:00 (15 min early, like every shift). */
/*  Both positions of a shift (קנה 1 / קנה 2) are treated exactly alike.  */
/*    • empty afternoon → morning worker → day-12, night worker → night-12 */
/*    • empty morning   → afternoon worker → day-12, night worker → night-12 */
/*    • empty night     → morning worker → day-12, afternoon worker → night-12 */
/*  Each of them must have submitted availability for every shift their   */
/*  12h window spans (e.g. the night-12 person must be available for both */
/*  afternoon and night that day) and must still meet all rest / night /  */
/*  quota rules with the longer hours.                                    */
/* ---------------------------------------------------------------------- */

type RegularCategory = 'morning' | 'afternoon' | 'night';

const TWELVE_HOUR_SOURCES: Record<RegularCategory, { day: RegularCategory; night: RegularCategory }> = {
  afternoon: { day: 'morning', night: 'night' },
  morning: { day: 'afternoon', night: 'night' },
  night: { day: 'morning', night: 'afternoon' },
};

function isRegularCategory(c: Category): c is RegularCategory {
  return c === 'morning' || c === 'afternoon' || c === 'night';
}

function originalRange(i: ShiftInstance): [number, number] {
  return shiftAbsRange(i.day, i.twelveHour?.originalStart ?? i.start, i.twelveHour?.originalEnd ?? i.end);
}

/**
 * The two 12h windows, following the same convention as the regular shifts: you arrive 15 minutes
 * before the handover (like 05:45 for a 06:00 morning). With the default shift types:
 *   day-12   = 05:45–18:00   (regular morning start → regular night end + 12h)
 *   night-12 = 17:45–06:00   (regular morning start + 12h → regular night end)
 * Derived from the site's own morning start / night end, so a site with other hours gets matching
 * 12h shifts. null if the site has no regular morning or night shift.
 */
function twelveHourWindows(
  instances: ShiftInstance[]
): { day: { start: string; end: string }; night: { start: string; end: string } } | null {
  const byMinutes = (a: string, b: string) => toMinutes(a) - toMinutes(b);
  const morningStarts = instances.filter((i) => baseCategory(i) === 'morning').map((i) => i.twelveHour?.originalStart ?? i.start);
  const nightEnds = instances.filter((i) => baseCategory(i) === 'night').map((i) => i.twelveHour?.originalEnd ?? i.end);
  if (!morningStarts.length || !nightEnds.length) return null;
  const arrive = morningStarts.sort(byMinutes)[0]; // 05:45
  const handover = nightEnds.sort(byMinutes)[0]; // 06:00
  return {
    day: { start: arrive, end: addHoursToTime(handover, 12) },
    night: { start: addHoursToTime(arrive, 12), end: handover },
  };
}

/** the employee has availability for every regular shift that a 12h window on `day` spans -
 *  i.e. for each spanned category, at least one of that day's shift types isn't blocked */
function availableForWindow(
  employee: Employee,
  day: number,
  start: string,
  end: string,
  instances: ShiftInstance[],
  weekStartDate: string
): boolean {
  const win = shiftAbsRange(day, start, end);
  const dayInsts = instances.filter((i) => i.day === day);
  const spanned = new Set<Category>();
  dayInsts.forEach((i) => {
    const r = originalRange(i);
    const overlapMin = Math.min(r[1], win[1]) - Math.max(r[0], win[0]);
    if (overlapMin >= 60) spanned.add(baseCategory(i));
  });
  for (const c of spanned) {
    const ofCat = dayInsts.filter((i) => baseCategory(i) === c);
    const allBlocked = ofCat.every((i) => isBlocked(employee, { ...i, category: c }, weekStartDate));
    if (allBlocked) return false;
  }
  return true;
}

function stretchTo12(inst: ShiftInstance, start: string, end: string, category: Category, coversId: string): ShiftInstance {
  return {
    ...inst,
    start,
    end,
    category,
    durationHours: durationHours(start, end),
    twelveHour: {
      originalStart: inst.twelveHour?.originalStart ?? inst.start,
      originalEnd: inst.twelveHour?.originalEnd ?? inst.end,
      originalCategory: baseCategory(inst),
      coversInstanceId: coversId,
    },
  };
}

/** puts a generator-made 12h shift back to its regular hours and drops any 12h-coverage marks
 *  (fields are removed, not set to undefined - Firestore rejects undefined values) */
export function resetAutoTwelveHour(inst: ShiftInstance): ShiftInstance {
  const { twelveHour, coveredBy, ...rest } = inst;
  if (!twelveHour) return coveredBy ? rest : inst;
  return {
    ...rest,
    start: twelveHour.originalStart,
    end: twelveHour.originalEnd,
    category: twelveHour.originalCategory,
    durationHours: durationHours(twelveHour.originalStart, twelveHour.originalEnd),
  };
}

export function fillGapsWithTwelveHourShifts(
  input: ShiftInstance[],
  employees: Employee[],
  weekStartDate: string,
  carryOverFromPreviousWeek: ShiftInstance[] = []
): ShiftInstance[] {
  let work = input.map((i) => ({ ...i }));
  const windows = twelveHourWindows(work);
  if (!windows) return work;
  const { day: dayWin, night: nightWin } = windows;

  const gapIds = work
    .filter((i) => isRegularCategory(i.category) && !isAssigned(i) && !i.twelveHour && !isSlotCovered(work, i))
    .sort((a, b) => a.day - b.day || toMinutes(a.start) - toMinutes(b.start))
    .map((i) => i.id);

  const twelveCount = (empId: string) => work.filter((i) => i.employeeId === empId && i.twelveHour).length;

  for (const gapId of gapIds) {
    const gap = work.find((i) => i.id === gapId)!;
    if (isAssigned(gap) || isSlotCovered(work, gap)) continue;
    const sources = TWELVE_HOUR_SOURCES[gap.category as RegularCategory];
    const candidatesOf = (c: RegularCategory) =>
      work.filter((i) => i.day === gap.day && i.employeeId && !i.twelveHour && baseCategory(i) === c);

    const options: { item: [ShiftInstance, ShiftInstance]; score: number }[] = [];
    for (const D of candidatesOf(sources.day)) {
      const eD = employees.find((e) => e.id === D.employeeId);
      if (!eD || !availableForWindow(eD, gap.day, dayWin.start, dayWin.end, work, weekStartDate)) continue;
      for (const N of candidatesOf(sources.night)) {
        if (N.employeeId === D.employeeId) continue;
        const eN = employees.find((e) => e.id === N.employeeId);
        if (!eN || !availableForWindow(eN, gap.day, nightWin.start, nightWin.end, work, weekStartDate)) continue;

        const extD = stretchTo12(D, dayWin.start, dayWin.end, D.category, gap.id);
        const extN = stretchTo12(N, nightWin.start, nightWin.end, 'night', gap.id);
        const trial = work.map((i) => (i.id === D.id ? extD : i.id === N.id ? extN : i));
        // same hard rules as any other assignment (rest gaps, max 3 nights, no 3 nights in a row,
        // one shift per day, blocks), checked with the longer hours
        if (!getEligibility(eD, extD, trial, weekStartDate, null, 'maxShifts', carryOverFromPreviousWeek).eligible) continue;
        if (!getEligibility(eN, extN, trial, weekStartDate, null, 'maxShifts', carryOverFromPreviousWeek).eligible) continue;
        // spread 12h shifts across people
        options.push({ item: [extD, extN], score: twelveCount(eD.id) + twelveCount(eN.id) });
      }
    }
    if (!options.length) continue;

    const [extD, extN] = pickAmongBest(options);
    work = work.map((i) =>
      i.id === extD.id ? extD : i.id === extN.id ? extN : i.id === gap.id ? { ...i, coveredBy: [extD.id, extN.id] } : i
    );
  }
  return work;
}

export function explain(
  employee: Employee,
  instance: ShiftInstance,
  instances: ShiftInstance[],
  weekStartDate: string,
  carryOverFromPreviousWeek: ShiftInstance[] = []
): string {
  const elig = getEligibility(employee, instance, instances, weekStartDate, instance.id, 'maxShifts', carryOverFromPreviousWeek);
  if (elig.eligible) return `${employee.name} זמין וכשיר לשיבוץ במשמרת זו ללא הפרת אילוצים.`;

  const parts = elig.reasons.map((r) => {
    if (r.type === 'overlap') {
      const names = (r.conflicts || [])
        .map((c) => `${DAY_NAMES_HE[c.day]} ${c.name} (${c.start}–${c.end})`)
        .join(', ');
      return `${employee.name} כבר משובץ במשמרת חופפת בשעות: ${names}.`;
    }
    if (r.type === 'sameDayShift') {
      const names = (r.conflicts || []).map((c) => `${c.name} (${c.start}–${c.end})`).join(', ');
      return `${employee.name} כבר משובץ למשמרת אחרת שמתחילה באותו יום: ${names}. לא ניתן לעבוד פעמיים באותו יום.`;
    }
    if (r.type === 'maxShifts') return `${employee.name} כבר עבד ${r.currentCount} משמרות מתוך מקסימום ${employee.maxShifts}.`;
    if (r.type === 'maxDesired')
      return `${employee.name} כבר הגיע למספר המשמרות הרצוי שלו (${employee.desiredShifts}). ניתן לשבץ מעבר לכך רק ידנית.`;
    if (r.type === 'maxNights') return `${employee.name} כבר עבד ${r.count} משמרות לילה השבוע. המקסימום הוא 3.`;
    if (r.type === 'consecutiveNights') return `השיבוץ ייצור עבור ${employee.name} יותר משתי משמרות לילה רצופות.`;
    if (r.type === 'blocked') return `${employee.name} חסם את המשמרת הזו מראש.`;
    return '';
  });

  return parts.join(' ');
}

const DAY_NAMES_HE = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];
