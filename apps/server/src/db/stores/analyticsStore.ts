import type { Knex } from "knex";

export type DailyStatsRow = {
  clientDate: string;
  dayStart: string;
  dayEnd: string;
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
  statsVersion: number;
  finalizedAt: string;
};

export type TimedClosedRow = {
  startedAt: string;
  endedAt: string;
};

export type PlannedWorkClosedRow = TimedClosedRow & { id: string };

export type PauseSliceClosedRow = TimedClosedRow & {
  plannedWorkPhaseId: string;
};

export type RestClosedRow = TimedClosedRow & {
  phaseKind: "short_rest" | "long_rest";
};

/** A cycle whose rest has ended; `extendedSec` is null when it did not extend. */
export type CompletedCycleRow = {
  sessionId: string;
  cycleIndex: number;
  extendedSec: number | null;
};

/** A completed session owned by a day, with its completed cycle count. */
export type CompletedSessionRow = {
  id: string;
  startedAt: string;
  completedCycles: number;
};

/** DB access for analytics phase rows and `daily_stats`. */
export class AnalyticsStore {
  constructor(private readonly db: Knex) {}

  listClosedPlannedWorkOverlapping(
    dayStart: string,
    dayEnd: string,
  ): Promise<PlannedWorkClosedRow[]> {
    return this.listClosedOverlapping("planned_work", dayStart, dayEnd, [
      "id",
      "startedAt",
      "endedAt",
    ]);
  }

  listClosedPauseSlicesOverlapping(
    dayStart: string,
    dayEnd: string,
  ): Promise<PauseSliceClosedRow[]> {
    return this.listClosedOverlapping("pause_slices", dayStart, dayEnd, [
      "plannedWorkPhaseId",
      "startedAt",
      "endedAt",
    ]);
  }

  listClosedExtendedWorkOverlapping(
    dayStart: string,
    dayEnd: string,
  ): Promise<TimedClosedRow[]> {
    return this.listClosedOverlapping("extended_work", dayStart, dayEnd, [
      "startedAt",
      "endedAt",
    ]);
  }

  listClosedDecisionsOverlapping(
    dayStart: string,
    dayEnd: string,
  ): Promise<TimedClosedRow[]> {
    return this.listClosedOverlapping("decision", dayStart, dayEnd, [
      "startedAt",
      "endedAt",
    ]);
  }

  listClosedShortRestAcksOverlapping(
    dayStart: string,
    dayEnd: string,
  ): Promise<TimedClosedRow[]> {
    return this.listClosedOverlapping("short_rest_ack", dayStart, dayEnd, [
      "startedAt",
      "endedAt",
    ]);
  }

  listClosedRestsWithKindOverlapping(
    dayStart: string,
    dayEnd: string,
  ): Promise<RestClosedRow[]> {
    return this.db("rest")
      .join("phases", "phases.id", "rest.id")
      .select("rest.startedAt", "rest.endedAt", "phases.kind as phaseKind")
      .whereNotNull("rest.endedAt")
      .andWhere("rest.startedAt", "<", dayEnd)
      .andWhere("rest.endedAt", ">", dayStart) as Promise<RestClosedRow[]>;
  }

  /**
   * Completed cycles (rest ended) whose planned work started inside the
   * window. Cycle ownership follows the planned-work start instant.
   */
  async listCompletedCyclesStarting(
    dayStart: string,
    dayEnd: string,
  ): Promise<CompletedCycleRow[]> {
    const rows = await this.db("planned_work as pw")
      .join("rest as r", function joinRest() {
        this.on("r.sessionId", "=", "pw.sessionId").andOn(
          "r.cycleIndex",
          "=",
          "pw.cycleIndex",
        );
      })
      .leftJoin("extended_work as ext", function joinExtended() {
        this.on("ext.sessionId", "=", "pw.sessionId").andOn(
          "ext.cycleIndex",
          "=",
          "pw.cycleIndex",
        );
      })
      .select(
        "pw.sessionId as sessionId",
        "pw.cycleIndex as cycleIndex",
        "ext.actualDurationSec as extendedSec",
      )
      .whereNotNull("r.endedAt")
      .andWhere("pw.startedAt", ">=", dayStart)
      .andWhere("pw.startedAt", "<", dayEnd);

    return rows.map(
      (row: {
        sessionId: string;
        cycleIndex: number;
        extendedSec: number | null;
      }) => ({
        sessionId: row.sessionId,
        cycleIndex: row.cycleIndex,
        extendedSec: row.extendedSec,
      }),
    );
  }

  /**
   * Completed sessions whose start instant falls inside the window, with the
   * number of completed cycles each one owns.
   */
  async listCompletedSessionsStarting(
    dayStart: string,
    dayEnd: string,
  ): Promise<CompletedSessionRow[]> {
    const sessions = (await this.db("sessions")
      .select("id", "startedAt")
      .where({ status: "completed" })
      .andWhere("startedAt", ">=", dayStart)
      .andWhere("startedAt", "<", dayEnd)) as Array<{
      id: string;
      startedAt: string;
    }>;
    if (sessions.length === 0) return [];

    const counts = (await this.db("planned_work as pw")
      .join("rest as r", function joinRest() {
        this.on("r.sessionId", "=", "pw.sessionId").andOn(
          "r.cycleIndex",
          "=",
          "pw.cycleIndex",
        );
      })
      .whereIn(
        "pw.sessionId",
        sessions.map((session) => session.id),
      )
      .whereNotNull("r.endedAt")
      .groupBy("pw.sessionId")
      .select("pw.sessionId as sessionId")
      .count({ completedCycles: "*" })) as Array<{
      sessionId: string;
      completedCycles: number | string;
    }>;
    const cycleCounts = new Map(
      counts.map((row) => [row.sessionId, Number(row.completedCycles)]),
    );

    return sessions.map((session) => ({
      id: session.id,
      startedAt: session.startedAt,
      completedCycles: cycleCounts.get(session.id) ?? 0,
    }));
  }

  /** `startedAt` of the active session, or null when none is running. */
  async getActiveSessionStartedAt(): Promise<string | null> {
    const row = await this.db("session_runtime as runtime")
      .join("sessions as session", "session.id", "runtime.sessionId")
      .first("session.startedAt");
    return (row?.startedAt as string | undefined) ?? null;
  }

  /** Stored days between two labels, inclusive, ascending. */
  listDailyStats(
    fromClientDate: string,
    toClientDate: string,
  ): Promise<DailyStatsRow[]> {
    return this.db<DailyStatsRow>("daily_stats")
      .where("clientDate", ">=", fromClientDate)
      .andWhere("clientDate", "<=", toClientDate)
      .orderBy("clientDate", "asc");
  }

  /** Stored days written by an older computation version, ascending. */
  listDailyStatsBelowVersion(version: number): Promise<DailyStatsRow[]> {
    return this.db<DailyStatsRow>("daily_stats")
      .where("statsVersion", "<", version)
      .orderBy("clientDate", "asc");
  }

  /** Insert or replace a finalized client-timezone day row (idempotent). */
  async upsertDailyStats(row: DailyStatsRow): Promise<void> {
    const existing = await this.db("daily_stats")
      .where({ clientDate: row.clientDate })
      .first();
    if (existing) {
      await this.db("daily_stats")
        .where({ clientDate: row.clientDate })
        .update({
          dayStart: row.dayStart,
          dayEnd: row.dayEnd,
          plannedWorkSec: row.plannedWorkSec,
          extendedWorkSec: row.extendedWorkSec,
          shortRestSec: row.shortRestSec,
          longRestSec: row.longRestSec,
          cyclesCompleted: row.cyclesCompleted,
          cyclesExtended: row.cyclesExtended,
          extendedCycleSec: row.extendedCycleSec,
          sessionsCompleted: row.sessionsCompleted,
          completedSessionCycles: row.completedSessionCycles,
          deliberationSec: row.deliberationSec,
          pausedSec: row.pausedSec,
          statsVersion: row.statsVersion,
          finalizedAt: row.finalizedAt,
        });
      return;
    }
    await this.db("daily_stats").insert(row);
  }

  /** Latest `clientDate` already written to `daily_stats`, or null. */
  async getLatestFinalizedClientDate(): Promise<string | null> {
    const row = await this.db("daily_stats")
      .max<{ max: string | null }>("clientDate as max")
      .first();
    return row?.max ?? null;
  }

  /** Load one materialized day, or null. */
  async getDailyStats(clientDate: string): Promise<DailyStatsRow | null> {
    const row = await this.db<DailyStatsRow>("daily_stats")
      .where({ clientDate })
      .first();
    return row ?? null;
  }

  /** Earliest `startedAt` among closed phase/slice rows (finalize backfill). */
  async getEarliestClosedPhaseStartedAt(): Promise<string | null> {
    const tables = [
      "planned_work",
      "extended_work",
      "decision",
      "short_rest_ack",
      "rest",
      "pause_slices",
    ] as const;
    let earliest: string | null = null;
    for (const table of tables) {
      const row = await this.db(table)
        .whereNotNull("endedAt")
        .min<{ min: string | null }>("startedAt as min")
        .first();
      const value = row?.min ?? null;
      if (value && (earliest === null || value < earliest)) {
        earliest = value;
      }
    }
    return earliest;
  }

  private listClosedOverlapping<T extends TimedClosedRow>(
    table: string,
    dayStart: string,
    dayEnd: string,
    columns: string[],
  ): Promise<T[]> {
    return this.db(table)
      .select(columns)
      .whereNotNull("endedAt")
      .andWhere("startedAt", "<", dayEnd)
      .andWhere("endedAt", ">", dayStart) as Promise<T[]>;
  }
}
