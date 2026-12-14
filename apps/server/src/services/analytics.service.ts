import {
  overlapSecFromIso,
  type TodayStatsResponse,
} from "@flexi-pomodoro/shared";
import type {
  AnalyticsStore,
  CompletedCycleRow,
  CompletedSessionRow,
  PauseSliceClosedRow,
  PlannedWorkClosedRow,
  RestClosedRow,
  TimedClosedRow,
} from "../db/stores/analyticsStore.js";
import type { SettingsService } from "./settings.service.js";
import {
  addClientDays,
  clientDateAt,
  dayBoundsIso,
  type ClientDayBounds,
} from "../utils/clientDay.js";
import { msToIso } from "../utils/iso.js";

/** Stamped on every `daily_stats` row written by the M4 day computation. */
export const DAILY_STATS_VERSION = 2;

/** Every per-day value derived from the raw phase and session rows. */
export type DayValues = {
  plannedWorkSec: number;
  extendedWorkSec: number;
  shortRestSec: number;
  longRestSec: number;
  cyclesCompleted: number;
  cyclesExtended: number;
  extendedCycleSec: number;
  sessionsCompleted: number;
  completedSessionCycles: number;
  deliberationSec: number;
  pausedSec: number;
};

type DayComputation = {
  bounds: ClientDayBounds;
  values: DayValues;
};

/** Day-bound analytics: open-day aggregate + finalized `daily_stats` catch-up. */
export class AnalyticsService {
  constructor(
    private readonly store: AnalyticsStore,
    private readonly settings: SettingsService,
  ) {}

  /** Closed-phase totals for the current client-timezone day. */
  async todayStats(): Promise<TodayStatsResponse> {
    const timeZone = this.settings.get().timezone;
    return this.dayStats(clientDateAt(Date.now(), timeZone));
  }

  /**
   * Closed-phase totals for one client-timezone calendar date
   * (`YYYY-MM-DD` in `settings.timezone`), derived from its stored parts.
   */
  async dayStats(clientDate: string): Promise<TodayStatsResponse> {
    const { bounds, values } = await this.computeDayForDate(clientDate);
    return {
      clientDate,
      dayStart: bounds.dayStart,
      dayEnd: bounds.dayEnd,
      workedSec: values.plannedWorkSec + values.extendedWorkSec,
      restSec: values.shortRestSec + values.longRestSec,
      deliberationSec: values.deliberationSec,
      pausedSec: values.pausedSec,
    };
  }

  /**
   * Recompute every row written by an older computation version, using its
   * own stored window, then stamp it with the current version.
   */
  async rebuildStaleDays(): Promise<void> {
    const stale =
      await this.store.listDailyStatsBelowVersion(DAILY_STATS_VERSION);
    if (stale.length === 0) return;

    const finalizedAt = msToIso(Date.now());
    for (const row of stale) {
      const bounds: ClientDayBounds = {
        dayStart: row.dayStart,
        dayEnd: row.dayEnd,
        dayStartMs: Date.parse(row.dayStart),
        dayEndMs: Date.parse(row.dayEnd),
      };
      const values = await this.computeDayValues(bounds);
      await this.store.upsertDailyStats({
        clientDate: row.clientDate,
        dayStart: row.dayStart,
        dayEnd: row.dayEnd,
        ...values,
        statsVersion: DAILY_STATS_VERSION,
        finalizedAt,
      });
    }
  }

  /**
   * Finalize every client-timezone date after the latest `daily_stats` row
   * through yesterday (idempotent upserts). Backfills from earliest closed
   * phase when nothing has been finalized yet.
   */
  async finalizeDueDays(): Promise<void> {
    const nowMs = Date.now();
    const timeZone = this.settings.get().timezone;
    const todayClient = clientDateAt(nowMs, timeZone);
    const yesterdayClient = addClientDays(todayClient, -1);

    let cursor = await this.nextFinalizeCursor(yesterdayClient, timeZone);
    if (cursor === null) return;

    while (cursor <= yesterdayClient) {
      const { bounds, values } = await this.computeDayForDate(cursor);
      await this.store.upsertDailyStats({
        clientDate: cursor,
        dayStart: bounds.dayStart,
        dayEnd: bounds.dayEnd,
        ...values,
        statsVersion: DAILY_STATS_VERSION,
        finalizedAt: msToIso(nowMs),
      });
      cursor = addClientDays(cursor, 1);
    }
  }

  /**
   * Every per-day value for the half-open client-day window: time values are
   * overlap-clipped, counts belong to the day that owns their start instant.
   */
  async computeDayValues(bounds: ClientDayBounds): Promise<DayValues> {
    const { dayStart, dayEnd } = bounds;

    const [
      plannedWork,
      pauseSlices,
      extendedWork,
      decisions,
      acks,
      rests,
      cycles,
      sessions,
    ] = await Promise.all([
      this.store.listClosedPlannedWorkOverlapping(dayStart, dayEnd),
      this.store.listClosedPauseSlicesOverlapping(dayStart, dayEnd),
      this.store.listClosedExtendedWorkOverlapping(dayStart, dayEnd),
      this.store.listClosedDecisionsOverlapping(dayStart, dayEnd),
      this.store.listClosedShortRestAcksOverlapping(dayStart, dayEnd),
      this.store.listClosedRestsWithKindOverlapping(dayStart, dayEnd),
      this.store.listCompletedCyclesStarting(dayStart, dayEnd),
      this.store.listCompletedSessionsStarting(dayStart, dayEnd),
    ]);

    const { pausedSec, pauseByPlannedWork } = sumPauses(pauseSlices, bounds);
    const plannedWorkSec = sumPlannedWorkSec(
      plannedWork,
      pauseByPlannedWork,
      bounds,
    );
    const extendedWorkSec = sumOverlapSec(extendedWork, bounds);
    const { shortRestSec, longRestSec } = sumRestSec(rests, bounds);
    const { cyclesCompleted, cyclesExtended, extendedCycleSec } =
      sumCycles(cycles);
    const { sessionsCompleted, completedSessionCycles } = sumSessions(sessions);
    const deliberationSec = sumOverlapSec([...decisions, ...acks], bounds);

    return {
      plannedWorkSec,
      extendedWorkSec,
      shortRestSec,
      longRestSec,
      cyclesCompleted,
      cyclesExtended,
      extendedCycleSec,
      sessionsCompleted,
      completedSessionCycles,
      deliberationSec,
      pausedSec,
    };
  }

  /** Bounds plus values for one client-date window. */
  private async computeDayForDate(clientDate: string): Promise<DayComputation> {
    const bounds = dayBoundsIso(clientDate, this.settings.get().timezone);
    return { bounds, values: await this.computeDayValues(bounds) };
  }

  /**
   * First client date that still needs finalization, or null when already
   * caught up through yesterday.
   */
  private async nextFinalizeCursor(
    yesterdayClient: string,
    timeZone: string,
  ): Promise<string | null> {
    const latest = await this.store.getLatestFinalizedClientDate();
    if (latest !== null) {
      const next = addClientDays(latest, 1);
      return next <= yesterdayClient ? next : null;
    }

    const earliestStartedAt =
      await this.store.getEarliestClosedPhaseStartedAt();
    if (earliestStartedAt) {
      const earliestClient = clientDateAt(
        Date.parse(earliestStartedAt),
        timeZone,
      );
      return earliestClient <= yesterdayClient ? earliestClient : null;
    }

    // No history: still watermark yesterday as zeros so catch-up has a floor.
    return yesterdayClient;
  }
}

/** Overlap-clipped total for a set of closed time rows. */
function sumOverlapSec(
  rows: readonly TimedClosedRow[],
  bounds: ClientDayBounds,
): number {
  return rows.reduce(
    (sum, row) =>
      sum +
      overlapSecFromIso(
        row.startedAt,
        row.endedAt,
        bounds.dayStartMs,
        bounds.dayEndMs,
      ),
    0,
  );
}

/** Planned work clipped to the window, minus each phase's clipped pauses. */
function sumPlannedWorkSec(
  rows: readonly PlannedWorkClosedRow[],
  pauseByPlannedWork: Map<string, number>,
  bounds: ClientDayBounds,
): number {
  return rows.reduce((sum, row) => {
    const wallSec = overlapSecFromIso(
      row.startedAt,
      row.endedAt,
      bounds.dayStartMs,
      bounds.dayEndMs,
    );
    return sum + wallSec - (pauseByPlannedWork.get(row.id) ?? 0);
  }, 0);
}

/** Rest time clipped to the window, split by phase kind. */
function sumRestSec(
  rows: readonly RestClosedRow[],
  bounds: ClientDayBounds,
): { shortRestSec: number; longRestSec: number } {
  let shortRestSec = 0;
  let longRestSec = 0;
  for (const row of rows) {
    const restSec = overlapSecFromIso(
      row.startedAt,
      row.endedAt,
      bounds.dayStartMs,
      bounds.dayEndMs,
    );
    if (row.phaseKind === "long_rest") {
      longRestSec += restSec;
    } else {
      shortRestSec += restSec;
    }
  }
  return { shortRestSec, longRestSec };
}

/** Pause time clipped to the window, totalled and per planned-work phase. */
function sumPauses(
  pauseSlices: readonly PauseSliceClosedRow[],
  bounds: ClientDayBounds,
): { pausedSec: number; pauseByPlannedWork: Map<string, number> } {
  let pausedSec = 0;
  const pauseByPlannedWork = new Map<string, number>();
  for (const slice of pauseSlices) {
    const clipped = overlapSecFromIso(
      slice.startedAt,
      slice.endedAt,
      bounds.dayStartMs,
      bounds.dayEndMs,
    );
    pausedSec += clipped;
    pauseByPlannedWork.set(
      slice.plannedWorkPhaseId,
      (pauseByPlannedWork.get(slice.plannedWorkPhaseId) ?? 0) + clipped,
    );
  }
  return { pausedSec, pauseByPlannedWork };
}

/** Completed and extended cycle counts with owned extension duration. */
function sumCycles(cycles: readonly CompletedCycleRow[]): {
  cyclesCompleted: number;
  cyclesExtended: number;
  extendedCycleSec: number;
} {
  return {
    cyclesCompleted: cycles.length,
    cyclesExtended: cycles.filter((cycle) => cycle.extendedSec !== null).length,
    extendedCycleSec: cycles.reduce(
      (sum, cycle) => sum + (cycle.extendedSec ?? 0),
      0,
    ),
  };
}

/** Completed sessions with their owned completed-cycle count. */
function sumSessions(sessions: readonly CompletedSessionRow[]): {
  sessionsCompleted: number;
  completedSessionCycles: number;
} {
  return {
    sessionsCompleted: sessions.length,
    completedSessionCycles: sessions.reduce(
      (sum, session) => sum + session.completedCycles,
      0,
    ),
  };
}
