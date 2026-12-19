import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type {
  AppState,
  Employee,
  EmployeeBlock,
  ShiftInstance,
  ShiftType,
  Category,
} from './types';
import type { TwelveHourChainOption } from './engine';
import { REASON_LABELS, DAY_NAMES } from './types';
import {
  assigneeLabel,
  buildCarryOverFromPreviousWeek,
  durationHours,
  DEFAULT_STAFF_PER_CATEGORY,
  ensureMinStaffPerCategory,
  ensureMinStaffPerShift,
  findReplacements,
  findTwelveHourChains,
  generateFullSchedule,
  getEligibility,
  makeInstance,
  needsAttention,
  resetAutoTwelveHour,
  uid,
} from './engine';
import { defaultState, loadState, saveState, subscribeRemoteState, flushPendingSaves } from './state';
import { isFirebaseConfigured } from './firebaseClient';
import { addDaysISO, mostRecentSundayISO } from './dateUtils';
import { currentInstances, withCurrentInstances, ensureWeekSeeded } from './weekStore';
import { SITES, DEFAULT_SITE_ID, CURRENT_SITE_STORAGE_KEY } from './sites';

/**
 * Makes sure a week exists, and - at sites that need several workers per shift (e.g. שר החוץ: 2) -
 * that this week shows an empty slot for each of them from the start, so they're visible in the
 * table and filled by the generator under the same rules/preferences as any other slot.
 */
function siteStaffing(siteId: string) {
  const site = SITES.find((x) => x.id === siteId);
  return {
    staffPerShift: site?.staffPerShift ?? 1,
    staffPerCategory: site?.staffPerCategory ?? DEFAULT_STAFF_PER_CATEGORY,
  };
}

/** adds the missing positions so every shift has its required number of workers */
function withRequiredStaff(instances: ShiftInstance[], shiftTypes: ShiftType[], siteId: string): ShiftInstance[] {
  const { staffPerShift, staffPerCategory } = siteStaffing(siteId);
  return ensureMinStaffPerCategory(ensureMinStaffPerShift(instances, shiftTypes, staffPerShift), shiftTypes, staffPerCategory);
}

function seedWeekForSite(s: AppState, weekStartDate: string, siteId: string): AppState {
  const { staffPerShift, staffPerCategory } = siteStaffing(siteId);
  const isNewWeek = !s.weeks[weekStartDate];
  // with 2+ workers per shift every day is already staffed that way - no extra weekend slot that
  // starts an hour later
  const seeded = ensureWeekSeeded(s, weekStartDate, staffPerShift <= 1 && staffPerCategory <= 1);
  // past weeks are history: don't add empty positions to them after the fact
  if (!isNewWeek && weekStartDate < mostRecentSundayISO()) return seeded;
  const week = seeded.weeks[weekStartDate];
  const staffed = withRequiredStaff(week, seeded.shiftTypes, siteId);
  return staffed === week ? seeded : { ...seeded, weeks: { ...seeded.weeks, [weekStartDate]: staffed } };
}

export type Tab = 'dashboard' | 'schedule' | 'myshifts' | 'employees' | 'shifttypes' | 'refreshers';

export type ModalState =
  | { type: 'shiftDetail'; instanceId: string }
  | { type: 'markUnavailable'; instanceId: string }
  | { type: 'replacements'; instanceId: string }
  | { type: 'addEditEmployee'; employeeId: string | null }
  | { type: 'addBlock'; employeeId: string }
  | { type: 'shiftType'; shiftTypeId: string | null }
  | { type: 'adhocShift' }
  | { type: 'dayConstraints'; employeeId: string; day: number }
  | null;

interface ToastItem {
  id: number;
  msg: string;
}

interface Ctx {
  state: AppState;
  /** the current week's shift schedule only — derived from state.weeks[state.weekStartDate] */
  instances: ShiftInstance[];
  /** Saturday-night shifts from the previous week (re-tagged to day=-1) that can still conflict
   *  with this week's Sunday - pass into getEligibility/generateFullSchedule/findReplacements
   *  calls made outside the context so cross-week conflicts aren't missed */
  carryOverFromPreviousWeek: ShiftInstance[];
  sites: { id: string; name: string }[];
  currentSiteId: string;
  switchSite: (siteId: string) => void;
  tab: Tab;
  setTab: (t: Tab) => void;
  modal: ModalState;
  openModal: (m: ModalState) => void;
  closeModal: () => void;
  calendarView: boolean;
  setCalendarView: (v: boolean) => void;
  selectedEmployeeId: string | null;
  setSelectedEmployeeId: (id: string) => void;
  assignMode: 'regular' | 'temp';
  setAssignMode: (m: 'regular' | 'temp') => void;
  toasts: ToastItem[];
  toast: (msg: string) => void;
  isGenerating: boolean;
  isLoaded: boolean;
  /** true when the shared data couldn't be read (offline/timeout) - the app must not be used then */
  loadFailed: boolean;
  retryLoad: () => void;
  isShared: boolean;

  setWeekLabel: (label: string) => void;
  navigateWeek: (direction: -1 | 1) => void;
  goToCurrentWeek: () => void;
  goToDate: (dateISO: string) => void;
  fullGenerate: () => void;
  localRecalc: () => void;
  clearSchedule: () => void;
  clearWeekPreferences: () => void;

  assignEmployee: (instanceId: string, employeeId: string | null, opts?: { force?: boolean }) => { ok: boolean; reasons?: string[] };
  assignTemp: (instanceId: string, name: string) => void;
  removeTemp: (instanceId: string) => void;
  markUnavailable: (instanceId: string, reason: string) => void;
  applyReplacementOption: (instanceId: string, optionIndex: number) => void;
  applyTwelveHourChain: (option: TwelveHourChainOption) => void;
  setInstanceTime: (instanceId: string, start: string, end: string) => void;
  duplicateInstance: (instanceId: string) => void;
  deleteInstance: (instanceId: string) => void;

  addEmployee: (name: string, desired: number, max: number) => void;
  updateEmployee: (id: string, name: string, desired: number, max: number) => void;
  setLastRefresherDate: (employeeId: string, dateISO: string) => void;
  deleteEmployee: (id: string) => void;
  moveEmployeeToSite: (employeeId: string, targetSiteId: string) => Promise<void>;
  addBlock: (employeeId: string, block: EmployeeBlock) => void;
  removeBlock: (employeeId: string, idx: number) => void;
  setDayConstraints: (employeeId: string, day: number, dayOff: boolean, blockedCategories: Category[], reason?: string) => void;

  addShiftType: (name: string, start: string, end: string, category: Category) => void;
  updateShiftType: (id: string, name: string, start: string, end: string, category: Category) => void;
  deleteShiftType: (id: string) => void;
  addAdhocShift: (day: number, name: string, start: string, end: string, category: Category) => void;
  clearAuditLog: () => void;
}

const SchedulerCtx = createContext<Ctx | null>(null);

export function useScheduler(): Ctx {
  const ctx = useContext(SchedulerCtx);
  if (!ctx) throw new Error('useScheduler must be used within SchedulerProvider');
  return ctx;
}

export function SchedulerProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<AppState>(() => defaultState());
  // the placeholder state shown before the first load - its week means nothing yet
  const initialStateRef = React.useRef(state);
  const [isLoaded, setIsLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const retryLoad = useCallback(() => setLoadAttempt((n) => n + 1), []);
  const [tab, setTab] = useState<Tab>('dashboard');
  const [modal, setModal] = useState<ModalState>(null);
  const [calendarView, setCalendarView] = useState(false);
  const [selectedEmployeeId, setSelectedEmployeeId] = useState<string | null>(null);
  const [assignMode, setAssignMode] = useState<'regular' | 'temp'>('regular');
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [isGenerating, setIsGenerating] = useState(false);

  const [currentSiteId, setCurrentSiteId] = useState<string>(() => {
    try {
      return localStorage.getItem(CURRENT_SITE_STORAGE_KEY) || DEFAULT_SITE_ID;
    } catch {
      return DEFAULT_SITE_ID;
    }
  });
  // kept in sync with currentSiteId so every saveState(...) call below can read the *current*
  // site without needing currentSiteId in every single callback's dependency array
  const siteIdRef = React.useRef(currentSiteId);
  siteIdRef.current = currentSiteId;
  const seedWeek = (s: AppState, weekStartDate: string) => seedWeekForSite(s, weekStartDate, siteIdRef.current);

  // Saturday-night shifts from the week right before this one can still be running into this
  // week's Sunday morning - since every week's data is fully independent, this is the only way
  // the engine finds out about that when checking/generating THIS week.
  const carryOverFromPreviousWeek = useMemo(() => {
    const prevWeekKey = addDaysISO(state.weekStartDate, -7);
    const prevWeekInstances = state.weeks[prevWeekKey];
    if (!prevWeekInstances) return [];
    return buildCarryOverFromPreviousWeek(prevWeekInstances);
  }, [state.weeks, state.weekStartDate]);

  const switchSite = useCallback((siteId: string) => {
    if (siteId === siteIdRef.current) return;
    try {
      localStorage.setItem(CURRENT_SITE_STORAGE_KEY, siteId);
    } catch {
      /* ignore */
    }
    siteIdRef.current = siteId;
    setCurrentSiteId(siteId);
    setIsLoaded(false);
    // an employee/instance id from the site we're leaving can't mean anything in the new one
    setModal(null);
    setSelectedEmployeeId(null);
    // the load itself happens in the effect below, which reruns when currentSiteId changes
  }, []);

  // initial load (from Firestore if configured, otherwise from this browser's localStorage) —
  // reruns whenever the active site changes
  useEffect(() => {
    let cancelled = false;
    setIsLoaded(false);
    setLoadFailed(false);
    loadState(currentSiteId).then(
      (s) => {
        if (!cancelled) {
          setState(seedWeek(s, s.weekStartDate));
          setIsLoaded(true);
        }
      },
      (e) => {
        // never show (and let people edit) a blank default schedule in place of the real one
        console.error('load failed', e);
        if (!cancelled) setLoadFailed(true);
      }
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentSiteId, loadAttempt]);

  // live updates from other tabs/users when Firebase is configured — resubscribes to the right
  // site's document whenever the active site changes
  useEffect(() => {
    if (!isFirebaseConfigured) return;
    const unsubscribe = subscribeRemoteState(currentSiteId, (incoming) => {
      // keep the week THIS person is looking at: otherwise someone else paging to another week
      // would yank this screen to their week mid-edit (and the next edit would land there)
      setState((prev) =>
        prev === initialStateRef.current
          ? seedWeek(incoming, incoming.weekStartDate)
          : seedWeek({ ...incoming, weekStartDate: prev.weekStartDate }, prev.weekStartDate)
      );
      // the live listener keeps retrying on its own, so if the first load failed this is the
      // moment the connection came back - recover without needing a manual retry
      setLoadFailed(false);
      setIsLoaded(true);
    });
    return unsubscribe;
  }, [currentSiteId]);

  // force through any save that's still waiting on its debounce timer right before the page
  // unloads/backgrounds, so closing the tab or an untimely refresh can't silently drop the last
  // few edits that hadn't been persisted yet
  useEffect(() => {
    const flush = () => flushPendingSaves();
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('beforeunload', flush);
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('beforeunload', flush);
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  const toast = useCallback((msg: string) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, msg }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 3200);
  }, []);

  const withAudit = useCallback((next: AppState, text: string): AppState => {
    const entry = { id: uid(), ts: new Date().toLocaleString('he-IL'), text };
    const auditLog = [entry, ...next.auditLog].slice(0, 300);
    return { ...next, auditLog };
  }, []);

  const empName = useCallback(
    (id: string | null) => {
      if (!id) return '—';
      const e = state.employees.find((x) => x.id === id);
      return e ? e.name : '—';
    },
    [state.employees]
  );

  const openModal = useCallback((m: ModalState) => {
    if (m?.type === 'shiftDetail') {
      // reset the toggle to match the current assignment kind
      // (looked up lazily inside the component, but default sensibly here)
    }
    setModal(m);
  }, []);
  const closeModal = useCallback(() => setModal(null), []);

  /* ------------------------------------------------------------------ */
  const setWeekLabel = useCallback(
    (label: string) => {
      setState((s) => {
        const next = { ...s, weekLabel: label };
        saveState(next, siteIdRef.current);
        return next;
      });
    },
    []
  );

  const fullGenerate = useCallback(() => {
    setIsGenerating(true);
    // deferred so React can paint the "generating..." state before the (synchronous) computation runs
    setTimeout(() => {
      setState((s) => {
        // missing positions (default: 2 workers per shift) get added first
        const template = withRequiredStaff(currentInstances(s), s.shiftTypes, siteIdRef.current);
        const generated = generateFullSchedule(s.employees, template, s.weekStartDate, carryOverFromPreviousWeek);
        const unfilled = generated.filter((i) => needsAttention(generated, i)).length;
        const twelveLines = generated
          .filter((i) => i.coveredBy?.length)
          .map((gap) => {
            const [a, b] = gap.coveredBy!.map((id) => generated.find((x) => x.id === id)!);
            return `${DAY_NAMES[gap.day]}: חוסר ב${gap.name} (${gap.start}–${gap.end}) נסגר ע"י ${empName2(s, a.employeeId)} ${a.start}–${a.end} + ${empName2(s, b.employeeId)} ${b.start}–${b.end} (12 שעות)`;
          });
        const text =
          (unfilled > 0
            ? `נוצר סידור מלא עבור ${s.weekLabel} — אך ${unfilled} משמרות נשארו לא מאוישות (אין עובד זמין/מתאים).`
            : `נוצר סידור מלא אוטומטית עבור ${s.weekLabel}. כל המשמרות מאוישות.`) +
          (twelveLines.length ? `\n${twelveLines.join('\n')}` : '');
        const next = withAudit(withCurrentInstances(s, generated), text);
        saveState(next, siteIdRef.current);
        const twelveNote = twelveLines.length ? ` · ${twelveLines.length} חוסרים נסגרו במשמרות 12 שעות` : '';
        toast(
          (unfilled > 0 ? `הסידור נוצר — ${unfilled} משמרות נשארו ללא איוש ⚠️` : 'הסידור המלא נוצר בהצלחה — כל המשמרות מאוישות ✓') +
            twelveNote
        );
        return next;
      });
      setIsGenerating(false);
    }, 20);
  }, [withAudit, toast, carryOverFromPreviousWeek]);

  const localRecalc = useCallback(() => {
    setIsGenerating(true);
    setTimeout(() => {
      setState((s) => {
        let changed = 0;
        const instances = currentInstances(s).map((inst) => ({ ...inst }));

        // Only re-validate EXISTING assignments and unassign anyone now in violation - this button
        // is meant for "double-check what I already built by hand", not "auto-complete the rest of
        // the week for me". It deliberately does NOT touch empty slots at all: use "✨ צור סידור מלא"
        // for a full automatic build, or "מצא מחליף" on a specific empty cell if you want help with
        // just that one.
        //
        // This is a sequential in-place pass (not .map()) on purpose: if two of an employee's
        // shifts conflict with EACH OTHER (e.g. both start the same day), checking eligibility
        // against a snapshot taken before either was cleared would see both as invalid and drop
        // BOTH - going from a genuine conflict straight to an empty day instead of keeping one of
        // them. Clearing one at a time lets the next check see that the conflict is already gone.
        for (let i = 0; i < instances.length; i++) {
          const inst = instances[i];
          if (inst.employeeId && !inst.exception) {
            const e = s.employees.find((x) => x.id === inst.employeeId);
            if (!e) {
              instances[i] = { ...inst, employeeId: null };
              changed++;
              continue;
            }
            const elig = getEligibility(e, inst, instances, s.weekStartDate, inst.id, 'maxShifts', carryOverFromPreviousWeek);
            if (!elig.eligible) {
              instances[i] = { ...inst, employeeId: null };
              changed++;
            }
          }
        }

        const unfilled = instances.filter((i) => needsAttention(instances, i)).length;
        const next = withAudit(
          withCurrentInstances(s, instances),
          `בוצע בדיקה מקומית: ${changed} שיבוצים לא תקינים הוסרו. ${unfilled > 0 ? `${unfilled} משמרות נשארות לא מאוישות (לא מולאו אוטומטית).` : 'כל המשמרות מאוישות.'}`
        );
        saveState(next, siteIdRef.current);
        toast(
          changed > 0
            ? `נמצאו ${changed} שיבוצים שלא תקינים ונוקו — שאר הסידור נשאר בדיוק כפי שבניתם`
            : 'הכל תקין — לא נמצאו הפרות חוקים בשיבוצים הקיימים'
        );
        return next;
      });
      setIsGenerating(false);
    }, 20);
  }, [withAudit, toast, carryOverFromPreviousWeek]);

  const navigateWeek = useCallback((direction: -1 | 1) => {
    setState((s) => {
      const newWeek = addDaysISO(s.weekStartDate, direction * 7);
      const next = seedWeek({ ...s, weekStartDate: newWeek }, newWeek);
      saveState(next, siteIdRef.current);
      return next;
    });
  }, []);

  const goToCurrentWeek = useCallback(() => {
    setState((s) => {
      const newWeek = mostRecentSundayISO();
      const next = seedWeek({ ...s, weekStartDate: newWeek }, newWeek);
      saveState(next, siteIdRef.current);
      return next;
    });
  }, []);

  /** jump straight to the week containing an arbitrary chosen date */
  const goToDate = useCallback((dateISO: string) => {
    if (!dateISO) return;
    setState((s) => {
      const [y, m, d] = dateISO.split('-').map(Number);
      const newWeek = mostRecentSundayISO(new Date(y, m - 1, d));
      const next = seedWeek({ ...s, weekStartDate: newWeek }, newWeek);
      saveState(next, siteIdRef.current);
      return next;
    });
  }, []);

  const clearSchedule = useCallback(() => {
    setState((s) => {
      const instances = currentInstances(s).map((i) => ({
        ...resetAutoTwelveHour(i),
        employeeId: null,
        tempWorkerName: null,
        manual: false,
        exception: false,
      }));
      const next = withAudit(
        withCurrentInstances(s, instances),
        `כל השיבוצים בסידור של השבוע ${s.weekStartDate} נוקו. העדפות העובדים ושבועות אחרים נשארו ללא שינוי.`
      );
      saveState(next, siteIdRef.current);
      return next;
    });
    toast('הסידור של השבוע הנוכחי נוקה — כל המשמרות ריקות כעת (העדפות ושבועות אחרים לא נגעו)');
  }, [withAudit, toast]);

  /** clears only THIS week's day/shift preferences (set from the availability grid) for every
   *  employee — separate from clearSchedule on purpose, since wiping the schedule and wiping
   *  people's stated availability are two different actions. Standing blocks from the "עובדים"
   *  tab and other weeks' preferences are untouched. */
  const clearWeekPreferences = useCallback(() => {
    setState((s) => {
      const week = s.weekStartDate;
      const employees = s.employees.map((e) => ({
        ...e,
        blocks: e.blocks.filter((b) => b.weekStartDate !== week),
      }));
      const next = withAudit({ ...s, employees }, `כל ההעדפות של השבוע (${week}) נוקו עבור כל העובדים.`);
      saveState(next, siteIdRef.current);
      return next;
    });
    toast('ההעדפות של השבוע הנוכחי נוקו');
  }, [withAudit, toast]);

  /* ------------------------------------------------------------------ */
  const assignEmployee = useCallback(
    (instanceId: string, employeeId: string | null, opts?: { force?: boolean }): { ok: boolean; reasons?: string[] } => {
      const weekInstances = currentInstances(state);
      const inst = weekInstances.find((i) => i.id === instanceId);
      if (!inst) return { ok: false };

      if (employeeId) {
        const e = state.employees.find((x) => x.id === employeeId)!;
        const elig = getEligibility(e, inst, weekInstances, state.weekStartDate, inst.id, 'maxShifts', carryOverFromPreviousWeek);
        if (!elig.eligible && !opts?.force) {
          return { ok: false, reasons: elig.reasons.map((r) => REASON_LABELS[r.type]) };
        }
        const from = assigneeLabel(inst, state.employees) || 'ריק';
        const isException = !elig.eligible && !!opts?.force;
        setState((s) => {
          const instances = currentInstances(s).map((i) =>
            i.id === instanceId ? { ...i, employeeId, tempWorkerName: null, manual: true, exception: isException } : i
          );
          const text = isException
            ? `${DAY_NAMES[inst.day]} ${inst.name}: ${from} ← ${empName(employeeId)} (חריגה ידנית מאושרת: ${elig.reasons
                .map((r) => REASON_LABELS[r.type])
                .join('; ')})`
            : `${DAY_NAMES[inst.day]} ${inst.name}: ${from} ← ${empName(employeeId)} (שינוי ידני)`;
          const next = withAudit(withCurrentInstances(s, instances), text);
          saveState(next, siteIdRef.current);
          return next;
        });
        toast(isException ? 'השיבוץ נשמר כחריגה ידנית' : 'השיבוץ נשמר');
        return { ok: true };
      }

      // unassign
      const from = assigneeLabel(inst, state.employees) || 'ריק';
      setState((s) => {
        const instances = currentInstances(s).map((i) =>
          i.id === instanceId ? { ...i, employeeId: null, tempWorkerName: null, manual: true, exception: false } : i
        );
        const next = withAudit(
          withCurrentInstances(s, instances),
          `${DAY_NAMES[inst.day]} ${inst.name}: ${from} ← ריק (שינוי ידני)`
        );
        saveState(next, siteIdRef.current);
        return next;
      });
      toast('השיבוץ נשמר');
      return { ok: true };
    },
    [state, withAudit, toast, empName, carryOverFromPreviousWeek]
  );

  const assignTemp = useCallback(
    (instanceId: string, name: string) => {
      const inst = currentInstances(state).find((i) => i.id === instanceId);
      if (!inst) return;
      const from = assigneeLabel(inst, state.employees) || 'ריק';
      setState((s) => {
        const instances = currentInstances(s).map((i) =>
          i.id === instanceId ? { ...i, employeeId: null, tempWorkerName: name, manual: true, exception: false } : i
        );
        const next = withAudit(
          withCurrentInstances(s, instances),
          `${DAY_NAMES[inst.day]} ${inst.name}: ${from} ← ${name} (מתגבר, לא ברשימת העובדים הקבועים)`
        );
        saveState(next, siteIdRef.current);
        return next;
      });
      toast('המתגבר שובץ למשמרת');
    },
    [state, withAudit, toast]
  );

  const removeTemp = useCallback(
    (instanceId: string) => {
      const inst = currentInstances(state).find((i) => i.id === instanceId);
      if (!inst) return;
      const name = inst.tempWorkerName;
      setState((s) => {
        const instances = currentInstances(s).map((i) =>
          i.id === instanceId ? { ...i, tempWorkerName: null, manual: false } : i
        );
        const next = withAudit(withCurrentInstances(s, instances), `${DAY_NAMES[inst.day]} ${inst.name}: המתגבר ${name} הוסר מהמשמרת.`);
        saveState(next, siteIdRef.current);
        return next;
      });
      toast('המתגבר הוסר');
    },
    [state, withAudit, toast]
  );

  const markUnavailable = useCallback(
    (instanceId: string, reason: string) => {
      const inst = currentInstances(state).find((i) => i.id === instanceId);
      if (!inst) return;
      const employeeId = inst.employeeId;
      const who = empName(employeeId);
      setState((s) => {
        const instances = currentInstances(s).map((i) =>
          i.id === instanceId ? { ...i, employeeId: null, manual: false, exception: false } : i
        );
        // also mark the employee's whole day with this reason (e.g. "רענון"), not just remove them
        // from this one shift — reasons like מילואים/מחלה/רענון mean they can't work ANY shift that
        // day, and this is what makes the availability grid show the real reason instead of a
        // generic "חופש" (or nothing at all) when marked this way instead of via the grid directly
        let employees = s.employees;
        if (employeeId) {
          const week = s.weekStartDate;
          const e = s.employees.find((x) => x.id === employeeId);
          if (e) {
            const kept = e.blocks.filter((b) => {
              if (b.weekStartDate !== week) return true;
              if (b.scope === 'day' && b.day === inst.day) return false;
              if (b.scope === 'category' && b.day === inst.day) return false;
              return true;
            });
            const dayOffBlock: EmployeeBlock = { scope: 'day', day: inst.day, reason, weekStartDate: week };
            employees = s.employees.map((x) => (x.id === employeeId ? { ...x, blocks: [...kept, dayOffBlock] } : x));
          }
        }
        const next = withAudit(
          withCurrentInstances({ ...s, employees }, instances),
          `${who} הוסר מהמשמרת ${DAY_NAMES[inst.day]} ${inst.name} (${inst.start}–${inst.end}). סיבה: ${reason}. העובד סומן כ${reason} לכל היום.`
        );
        saveState(next, siteIdRef.current);
        return next;
      });
    },
    [state, empName, withAudit]
  );

  const applyReplacementOption = useCallback(
    (instanceId: string, optionIndex: number) => {
      const options = findReplacements(instanceId, currentInstances(state), state.employees, state.weekStartDate, 3, carryOverFromPreviousWeek);
      const opt = options[optionIndex];
      if (!opt) return;
      setState((s) => {
        let instances = currentInstances(s);
        let text = '';
        opt.changes.forEach((ch) => {
          const inst = instances.find((i) => i.id === ch.instanceId)!;
          const fromName = assigneeLabel(inst, s.employees) || 'ריק';
          instances = instances.map((i) =>
            i.id === ch.instanceId ? { ...i, employeeId: ch.toEmployeeId, tempWorkerName: null, manual: true } : i
          );
          text += `${DAY_NAMES[inst.day]} · ${inst.name} (${inst.start}–${inst.end}): ${fromName} ← ${empName(
            ch.toEmployeeId
          )} · הוחלף באמצעות מנוע חיפוש מחליפים\n`;
        });
        const next = withAudit(withCurrentInstances(s, instances), text.trim());
        saveState(next, siteIdRef.current);
        return next;
      });
      toast(`ההחלפה בוצעה (${opt.changeCount} שינוי${opt.changeCount > 1 ? 'ים' : ''})`);
    },
    [state, empName, withAudit, toast, carryOverFromPreviousWeek]
  );

  /**
   * "Creative" gap-filling: instead of finding someone directly free for the vacant slot, free up
   * an employee who's tied up elsewhere by having a DIFFERENT employee absorb that other shift as
   * an extended 12-hour shift, then move the now-free employee onto the vacant slot.
   */
  const applyTwelveHourChain = useCallback(
    (option: TwelveHourChainOption) => {
      setState((s) => {
        let instances = currentInstances(s);
        instances = instances.map((i) =>
          i.id === option.sourceInstanceId
            ? {
                ...i,
                employeeId: option.coveringEmployeeId,
                tempWorkerName: null,
                manual: true,
                start: option.newStart,
                end: option.newEnd,
                durationHours: 12,
              }
            : i
        );
        instances = instances.map((i) =>
          i.id === option.vacantInstanceId
            ? { ...i, employeeId: option.freedEmployeeId, tempWorkerName: null, manual: true }
            : i
        );
        const text =
          `פתרון 12 שעות: ${option.coveringEmployeeName} עבר לכסות את ${DAY_NAMES[option.sourceDay]} ` +
          `${option.newStart}-${option.newEnd} (משמרת של 12 שעות) במקום ${option.freedEmployeeName}, ` +
          `כדי ש${option.freedEmployeeName} יתפנה לכסות משמרת חסרה.`;
        const next = withAudit(withCurrentInstances(s, instances), text);
        saveState(next, siteIdRef.current);
        return next;
      });
      toast('הפתרון היצירתי הופעל');
    },
    [withAudit, toast]
  );


  /* ------------------------------------------------------------------ */
  const addEmployee = useCallback(
    (name: string, desired: number, max: number) => {
      setState((s) => {
        const employee: Employee = { id: uid(), name, desiredShifts: desired, maxShifts: max, blocks: [] };
        const next = withAudit({ ...s, employees: [...s.employees, employee] }, `נוסף עובד חדש: ${name}.`);
        saveState(next, siteIdRef.current);
        return next;
      });
      toast('נשמר');
    },
    [withAudit, toast]
  );

  const updateEmployee = useCallback(
    (id: string, name: string, desired: number, max: number) => {
      setState((s) => {
        const employees = s.employees.map((e) => (e.id === id ? { ...e, name, desiredShifts: desired, maxShifts: max } : e));
        const next = withAudit({ ...s, employees }, `עודכנו פרטי העובד ${name}.`);
        saveState(next, siteIdRef.current);
        return next;
      });
      toast('נשמר');
    },
    [withAudit, toast]
  );

  const setLastRefresherDate = useCallback(
    (employeeId: string, dateISO: string) => {
      setState((s) => {
        const e = s.employees.find((x) => x.id === employeeId);
        if (!e) return s;
        const employees = s.employees.map((x) => (x.id === employeeId ? { ...x, lastRefresherDate: dateISO } : x));
        const next = withAudit({ ...s, employees }, `${e.name}: תאריך ריענון אחרון עודכן ל-${dateISO}.`);
        saveState(next, siteIdRef.current);
        return next;
      });
      toast('התאריך נשמר');
    },
    [withAudit, toast]
  );

  const deleteEmployee = useCallback(
    (id: string) => {
      setState((s) => {
        const e = s.employees.find((x) => x.id === id);
        if (!e) return s;
        // an employee is global, so free up their assignments in EVERY week, not just the one being viewed
        const weeks: AppState['weeks'] = {};
        for (const [wk, insts] of Object.entries(s.weeks)) {
          weeks[wk] = insts.map((i) => (i.employeeId === id ? { ...i, employeeId: null } : i));
        }
        const employees = s.employees.filter((x) => x.id !== id);
        const next = withAudit({ ...s, employees, weeks }, `העובד ${e.name} נמחק מהמערכת (מכל השבועות).`);
        saveState(next, siteIdRef.current);
        return next;
      });
      toast('העובד נמחק');
    },
    [withAudit, toast]
  );

  /**
   * Moves an employee to a different SITE (a fully separate dataset - see sites.ts). Removes
   * them from every week's schedule at the current site, then loads the target site's own stored
   * data, adds the employee there, and saves it back - without switching which site you're
   * currently viewing. Preferences/blocks don't carry over since they're tied to specific weeks
   * that belong to the site being left.
   */
  const moveEmployeeToSite = useCallback(
    async (employeeId: string, targetSiteId: string) => {
      if (targetSiteId === siteIdRef.current) return;
      const e = state.employees.find((x) => x.id === employeeId);
      if (!e) return;
      const fromSiteId = siteIdRef.current;

      // read the target site first: if that fails, the employee must stay where they are instead
      // of being removed here and never arriving there
      let targetState: AppState;
      try {
        targetState = await loadState(targetSiteId);
      } catch (err) {
        console.error('move employee to site failed', err);
        toast('שגיאה בהעברת העובד לאתר החדש - אין חיבור לשרת');
        return;
      }

      setState((s) => {
        const weeks: AppState['weeks'] = {};
        for (const [wk, insts] of Object.entries(s.weeks)) {
          weeks[wk] = insts.map((i) => (i.employeeId === employeeId ? { ...i, employeeId: null } : i));
        }
        const employees = s.employees.filter((x) => x.id !== employeeId);
        const next = withAudit({ ...s, employees, weeks }, `${e.name} הועבר לאתר אחר והוסר מכל השבועות באתר זה.`);
        saveState(next, fromSiteId);
        return next;
      });

      try {
        const movedEmployee: Employee = { ...e, blocks: [] };
        const merged: AppState = { ...targetState, employees: [...targetState.employees, movedEmployee] };
        saveState(merged, targetSiteId);
        toast(`${e.name} הועבר בהצלחה לאתר החדש`);
      } catch (err) {
        console.error('move employee to site failed', err);
        toast('שגיאה בהעברת העובד לאתר החדש');
      }
    },
    [state.employees, withAudit, toast]
  );

  const addBlock = useCallback(
    (employeeId: string, block: EmployeeBlock) => {
      setState((s) => {
        const e = s.employees.find((x) => x.id === employeeId);
        if (!e) return s;
        const employees = s.employees.map((x) => (x.id === employeeId ? { ...x, blocks: [...x.blocks, block] } : x));
        const next = withAudit({ ...s, employees }, `נוספה חסימה עבור ${e.name}.`);
        saveState(next, siteIdRef.current);
        return next;
      });
      toast('החסימה נוספה');
    },
    [withAudit, toast]
  );

  const removeBlock = useCallback(
    (employeeId: string, idx: number) => {
      setState((s) => {
        const e = s.employees.find((x) => x.id === employeeId);
        if (!e) return s;
        const employees = s.employees.map((x) =>
          x.id === employeeId ? { ...x, blocks: x.blocks.filter((_, i) => i !== idx) } : x
        );
        const next = withAudit({ ...s, employees }, `הוסרה חסימה עבור ${e.name}.`);
        saveState(next, siteIdRef.current);
        return next;
      });
    },
    [withAudit]
  );

  /**
   * used by the weekly availability modal: sets, in one atomic update, whether an employee is off
   * for the whole day, or which specific shifts they can't work that day (can be several).
   * Replaces only this day's own day/shift-scoped blocks — leaves any whole-week category
   * blocks (managed from the "עובדים" tab) untouched.
   */
  const setDayConstraints = useCallback(
    (employeeId: string, day: number, dayOff: boolean, blockedCategories: Category[], reason?: string) => {
      setState((s) => {
        const e = s.employees.find((x) => x.id === employeeId);
        if (!e) return s;
        const week = s.weekStartDate;
        // only drop THIS week's own day/category blocks for that day — blocks tagged with any
        // other week (or untagged legacy ones from before this feature existed) are left
        // untouched, so nothing is ever erased and older weeks stay exactly as they were
        const kept = e.blocks.filter((b) => {
          if (b.weekStartDate !== week) return true;
          if (b.scope === 'day' && b.day === day) return false;
          if (b.scope === 'category' && b.day === day) return false;
          if (b.scope === 'shift' && b.day === day) return false; // clean up any legacy per-shift blocks for this day too
          return true;
        });
        const additions: EmployeeBlock[] = dayOff
          ? // no `reason` key at all for a plain day off: Firestore rejects `undefined` field values
            [reason ? { scope: 'day', day, reason, weekStartDate: week } : { scope: 'day', day, weekStartDate: week }]
          : blockedCategories.map((category) => ({ scope: 'category', day, category, weekStartDate: week }));
        const employees = s.employees.map((x) =>
          x.id === employeeId ? { ...x, blocks: [...kept, ...additions] } : x
        );
        const text = dayOff
          ? `${e.name}: סומן כ${reason || 'יום חופש'} ב${DAY_NAMES[day]} (שבוע ${week}).`
          : blockedCategories.length
          ? `${e.name}: עודכנו קטגוריות משמרת חסומות ב${DAY_NAMES[day]} (${blockedCategories.length}, שבוע ${week}).`
          : `${e.name}: הוסרו כל החסימות ל${DAY_NAMES[day]} לשבוע ${week} (זמין לכל המשמרות באותו שבוע).`;
        const next = withAudit({ ...s, employees }, text);
        saveState(next, siteIdRef.current);
        return next;
      });
    },
    [withAudit]
  );

  /** lets a manager override the hours of a single scheduled cell (e.g. "Igor works 7:00-15:00 that day only") without touching the shift-type template used by every other day */
  const setInstanceTime = useCallback(
    (instanceId: string, start: string, end: string) => {
      setState((s) => {
        const inst = currentInstances(s).find((i) => i.id === instanceId);
        if (!inst) return s;
        const instances = currentInstances(s).map((i) =>
          i.id === instanceId ? { ...i, start, end, durationHours: durationHoursSafe(start, end) } : i
        );
        const next = withAudit(
          withCurrentInstances(s, instances),
          `${DAY_NAMES[inst.day]} ${inst.name}: שעות המשמרת שונו ל-${start}-${end} (עבור תא זה בלבד).`
        );
        saveState(next, siteIdRef.current);
        return next;
      });
      toast('השעות עודכנו');
    },
    [withAudit, toast]
  );

  /** adds another empty slot identical to an existing one (same day/shift/time) - for holidays/weekends that need two people on the same shift */
  const duplicateInstance = useCallback(
    (instanceId: string) => {
      setState((s) => {
        const source = currentInstances(s).find((i) => i.id === instanceId);
        if (!source) return s;
        // the extra person works the same hours as the first one (like קנה 2)
        const { start, end } = source;
        const clone: ShiftInstance = {
          ...source,
          id: uid(),
          start,
          end,
          durationHours: durationHours(start, end),
          employeeId: null,
          tempWorkerName: null,
          manual: false,
          exception: false,
        };
        const next = withAudit(
          withCurrentInstances(s, [...currentInstances(s), clone]),
          `נוסף תא נוסף ל-${DAY_NAMES[source.day]} ${source.name} (${start}-${end}, באותן שעות) - לשיבוץ עובד נוסף.`
        );
        saveState(next, siteIdRef.current);
        return next;
      });
      toast('נוסף מקום נוסף לאותה משמרת (באותן שעות)');
    },
    [withAudit, toast]
  );

  const deleteInstance = useCallback(
    (instanceId: string) => {
      setState((s) => {
        const inst = currentInstances(s).find((i) => i.id === instanceId);
        if (!inst) return s;
        const instances = currentInstances(s).filter((i) => i.id !== instanceId);
        const next = withAudit(
          withCurrentInstances(s, instances),
          `הוסר תא: ${DAY_NAMES[inst.day]} ${inst.name} (${inst.start}-${inst.end}).`
        );
        saveState(next, siteIdRef.current);
        return next;
      });
    },
    [withAudit]
  );

  /* ------------------------------------------------------------------ */
  const addShiftType = useCallback(
    (name: string, start: string, end: string, category: Category) => {
      setState((s) => {
        const id = uid();
        const shiftTypes: ShiftType[] = [...s.shiftTypes, { id, name, start, end, category }];
        // apply to every week that already has its own data, so it stays consistent everywhere -
        // weeks not visited yet will get it automatically since they're built fresh from shiftTypes
        const weeks: AppState['weeks'] = {};
        for (const [wk, insts] of Object.entries(s.weeks)) {
          const newInstances: ShiftInstance[] = [];
          for (let d = 0; d < 7; d++) newInstances.push(makeInstance(d, { id, name, start, end, category }));
          weeks[wk] = [...insts, ...newInstances];
        }
        const next = withAudit(
          { ...s, shiftTypes, weeks },
          `נוסף סוג משמרת חדש "${name}" (${start}-${end}) לכל ימי השבוע, בכל השבועות הקיימים.`
        );
        saveState(next, siteIdRef.current);
        return next;
      });
      toast('נשמר');
    },
    [withAudit, toast]
  );

  const updateShiftType = useCallback(
    (id: string, name: string, start: string, end: string, category: Category) => {
      setState((s) => {
        const shiftTypes = s.shiftTypes.map((st) => (st.id === id ? { ...st, name, start, end, category } : st));
        const weeks: AppState['weeks'] = {};
        for (const [wk, insts] of Object.entries(s.weeks)) {
          weeks[wk] = insts.map((i) =>
            i.shiftTypeId === id
              ? { ...resetAutoTwelveHour(i), name, start, end, category, durationHours: durationHoursSafe(start, end) }
              : i
          );
        }
        const next = withAudit({ ...s, shiftTypes, weeks }, `עודכן סוג המשמרת "${name}" (${start}-${end}) בכל השבועות.`);
        saveState(next, siteIdRef.current);
        return next;
      });
      toast('נשמר');
    },
    [withAudit, toast]
  );

  const deleteShiftType = useCallback(
    (id: string) => {
      setState((s) => {
        const st = s.shiftTypes.find((x) => x.id === id);
        if (!st) return s;
        const shiftTypes = s.shiftTypes.filter((x) => x.id !== id);
        const weeks: AppState['weeks'] = {};
        for (const [wk, insts] of Object.entries(s.weeks)) {
          weeks[wk] = insts.filter((i) => i.shiftTypeId !== id);
        }
        const next = withAudit({ ...s, shiftTypes, weeks }, `סוג המשמרת "${st.name}" נמחק (מכל השבועות).`);
        saveState(next, siteIdRef.current);
        return next;
      });
      toast('נמחק');
    },
    [withAudit, toast]
  );

  const addAdhocShift = useCallback(
    (day: number, name: string, start: string, end: string, category: Category) => {
      setState((s) => {
        const inst = makeInstance(day, { id: 'adhoc-' + uid(), name, start, end, category });
        const next = withAudit(
          withCurrentInstances(s, [...currentInstances(s), inst]),
          `נוספה משמרת ייעודית: ${DAY_NAMES[day]} ${name} (${start}-${end}) לשבוע ${s.weekStartDate}.`
        );
        saveState(next, siteIdRef.current);
        return next;
      });
      toast('המשמרת נוספה');
    },
    [withAudit, toast]
  );

  const clearAuditLog = useCallback(() => {
    setState((s) => {
      const next = { ...s, auditLog: [] };
      saveState(next, siteIdRef.current);
      return next;
    });
    toast('יומן השינויים נוקה');
  }, [toast]);

  /* ------------------------------------------------------------------ */
  const value = useMemo<Ctx>(
    () => ({
      state,
      instances: currentInstances(state),
      carryOverFromPreviousWeek,
      sites: SITES,
      currentSiteId,
      switchSite,
      tab,
      setTab,
      modal,
      openModal,
      closeModal,
      calendarView,
      setCalendarView,
      selectedEmployeeId,
      setSelectedEmployeeId,
      assignMode,
      setAssignMode,
      toasts,
      toast,
      isGenerating,
      isLoaded,
      loadFailed,
      retryLoad,
      isShared: isFirebaseConfigured,
      setWeekLabel,
      navigateWeek,
      goToCurrentWeek,
      goToDate,
      fullGenerate,
      localRecalc,
      clearSchedule,
      clearWeekPreferences,
      assignEmployee,
      assignTemp,
      removeTemp,
      markUnavailable,
      applyReplacementOption,
      applyTwelveHourChain,
      setInstanceTime,
      duplicateInstance,
      deleteInstance,
      addEmployee,
      updateEmployee,
      setLastRefresherDate,
      deleteEmployee,
      moveEmployeeToSite,
      addBlock,
      removeBlock,
      setDayConstraints,
      addShiftType,
      updateShiftType,
      deleteShiftType,
      addAdhocShift,
      clearAuditLog,
    }),
    [
      state,
      carryOverFromPreviousWeek,
      currentSiteId,
      switchSite,
      tab,
      modal,
      openModal,
      closeModal,
      calendarView,
      selectedEmployeeId,
      assignMode,
      toasts,
      toast,
      isGenerating,
      isLoaded,
      loadFailed,
      retryLoad,
      setWeekLabel,
      navigateWeek,
      goToCurrentWeek,
      goToDate,
      fullGenerate,
      localRecalc,
      clearSchedule,
      clearWeekPreferences,
      assignEmployee,
      assignTemp,
      removeTemp,
      markUnavailable,
      applyReplacementOption,
      applyTwelveHourChain,
      setInstanceTime,
      duplicateInstance,
      deleteInstance,
      addEmployee,
      updateEmployee,
      setLastRefresherDate,
      deleteEmployee,
      moveEmployeeToSite,
      addBlock,
      removeBlock,
      setDayConstraints,
      addShiftType,
      updateShiftType,
      deleteShiftType,
      addAdhocShift,
      clearAuditLog,
    ]
  );

  return <SchedulerCtx.Provider value={value}>{children}</SchedulerCtx.Provider>;
}

function empName2(s: AppState, id: string | null): string {
  return s.employees.find((e) => e.id === id)?.name ?? '—';
}

function durationHoursSafe(start: string, end: string): number {
  const toMin = (t: string) => {
    const [h, m] = t.split(':').map(Number);
    return h * 60 + m;
  };
  const s = toMin(start);
  let e = toMin(end);
  if (e <= s) e += 1440;
  return +((e - s) / 60).toFixed(2);
}
