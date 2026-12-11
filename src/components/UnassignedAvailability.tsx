import React from 'react';
import { useScheduler } from '../SchedulerContext';
import { DAY_NAMES } from '../types';
import { cellView } from './AvailabilityGrid';
import { dateForDayIndex, formatDDMM } from '../dateUtils';

/**
 * After the constraints are in and the schedule is generated: for every day, who said they were
 * available that day (not a day off, at least one shift type open) but didn't get any shift on it -
 * so the manager immediately sees who can still be called in, and who ended up short of what they asked for.
 */
export default function UnassignedAvailability() {
  const { state, instances } = useScheduler();
  const { employees, weekStartDate, shiftTypes } = state;
  const allCategories = Array.from(new Set(shiftTypes.map((st) => st.category)));
  const anyAssigned = instances.some((i) => i.employeeId);

  const shiftCount = (id: string) => instances.filter((i) => i.employeeId === id).length;

  const byDay = DAY_NAMES.map((_, day) =>
    employees
      .map((e) => ({ e, view: cellView(e, day, weekStartDate, allCategories) }))
      .filter(({ e, view }) => view.kind === 'available' && !instances.some((i) => i.day === day && i.employeeId === e.id))
      .map(({ e, view }) => ({ e, label: view.label, count: shiftCount(e.id) }))
      // whoever is furthest below what they asked for comes first
      .sort((a, b) => a.count - a.e.desiredShifts - (b.count - b.e.desiredShifts))
  );

  return (
    <div className="card" style={{ marginTop: 18 }}>
      <h3 style={{ marginBottom: 0 }}>זמינים שלא קיבלו משמרת</h3>
      <p style={{ fontSize: 12.5, color: 'var(--text-dim)', marginTop: 10, marginBottom: 14 }}>
        לכל יום: עובדים שהיו פתוחים לעבוד באותו יום (לפי האילוצים שהגישו) אבל לא קיבלו בו אף משמרת.
        ליד כל שם: לאילו משמרות היה פתוח, וכמה משמרות קיבל השבוע מתוך כמה שרצה. אדום = קיבל פחות ממה שרצה.
      </p>
      {!anyAssigned && <div className="empty-state">עוד אין שיבוצים בשבוע הזה. לחצו "צור סידור מלא" ואז תופיע כאן הרשימה.</div>}
      {anyAssigned && (
        <div className="table-wrap">
          <table className="sched">
            <thead>
              <tr>
                {DAY_NAMES.map((d, i) => (
                  <th key={d} className={i === 5 || i === 6 ? 'weekend-col' : ''}>
                    {d}
                    <span className="day-date">{formatDDMM(dateForDayIndex(weekStartDate, i))}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              <tr>
                {byDay.map((list, day) => (
                  <td key={day} style={{ verticalAlign: 'top' }}>
                    {list.length === 0 && (
                      <div style={{ textAlign: 'center', color: 'var(--text-dim)', fontSize: 12 }}>—</div>
                    )}
                    {list.map(({ e, label, count }) => {
                      const short = count < e.desiredShifts;
                      return (
                        <div
                          key={e.id}
                          title={`${e.name}: פתוח ל${label}, קיבל ${count} משמרות מתוך ${e.desiredShifts} שרצה`}
                          style={{
                            borderRadius: 8,
                            padding: '5px 7px',
                            marginBottom: 6,
                            fontSize: 12.5,
                            border: '1.5px solid ' + (short ? 'var(--cell-empty-border)' : 'var(--border)'),
                            background: short ? 'var(--cell-empty-bg)' : 'var(--panel-2)',
                            color: 'var(--text-strong)',
                          }}
                        >
                          <div style={{ fontWeight: 700 }}>{e.name}</div>
                          <div style={{ fontSize: 11.5, color: 'var(--text-dim)' }}>
                            {label} · <span className="mono">{count}/{e.desiredShifts}</span>
                          </div>
                        </div>
                      );
                    })}
                  </td>
                ))}
              </tr>
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
