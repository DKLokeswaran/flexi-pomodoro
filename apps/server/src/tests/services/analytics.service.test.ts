import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { AnalyticsService } from "../../services/analytics.service.js";
import { SettingsService } from "../../services/settings.service.js";
import {
  addClientDays,
  clientDateAt,
  dayBoundsIso,
} from "../../utils/clientDay.js";
import { openTempDatabase } from "../helpers/tempDatabase.js";

const SESSION_ID = "sess-analytics-svc";
const TZ = "Asia/Kolkata";

type TempDatabase = Awaited<ReturnType<typeof openTempDatabase>>;

type CycleSpec = {
  sessionId?: string;
  cycleIndex: number;
  workStart: string;
  workEnd: string;
  extension?: { start: string; end: string };
  rest?: {
    start: string;
    end: string | null;
    kind?: "short_rest" | "long_rest";
  };
};

/** Whole seconds between two instants. */
function secondsBetween(startedAt: string, endedAt: string): number {
  return Math.floor((Date.parse(endedAt) - Date.parse(startedAt)) / 1000);
}

/** `iso` shifted forward by `seconds`. */
function plusSeconds(iso: string, seconds: number): string {
  return new Date(Date.parse(iso) + seconds * 1000).toISOString();
}

/** Insert a session row with the locked params used by these tests. */
async function insertSession(
  ctx: TempDatabase,
  row: {
    id: string;
    startedAt: string;
    status: "active" | "completed" | "interrupted";
  },
): Promise<void> {
  await ctx.db("sessions").insert({
    id: row.id,
    startedAt: row.startedAt,
    completedAt: row.status === "active" ? null : row.startedAt,
    status: row.status,
    pauseStrategy: "soft",
    workDurationSec: 1500,
    shortRestDurationSec: 300,
    cyclesBeforeLongRest: 4,
    longRestDurationSec: 900,
    decisionWindowSec: 15,
  });
}

/** Insert one closed planned-work cycle with optional extension and rest. */
async function insertCycle(
  ctx: TempDatabase,
  spec: CycleSpec,
): Promise<{ workId: string }> {
  const sessionId = spec.sessionId ?? SESSION_ID;
  const workId = `pw-${sessionId}-${spec.cycleIndex}`;
  await ctx.db.transaction(async (trx) => {
    await ctx.stores.phases.openPlannedWork(trx, {
      id: workId,
      sessionId,
      cycleIndex: spec.cycleIndex,
      plannedDurationSec: secondsBetween(spec.workStart, spec.workEnd),
      plannedEndAt: spec.workEnd,
      startedAt: spec.workStart,
    });
    await ctx.stores.phases.completePlannedWork(trx, workId, {
      endedAt: spec.workEnd,
      endedReason: "planned_complete",
      pausedSec: 0,
      pauseStartedAt: null,
      timerFrozenAt: null,
      paused: false,
    });

    if (spec.extension) {
      const extensionId = `ext-${sessionId}-${spec.cycleIndex}`;
      await ctx.stores.phases.openExtendedWork(trx, {
        id: extensionId,
        sessionId,
        cycleIndex: spec.cycleIndex,
        startedAt: spec.extension.start,
      });
      await ctx.stores.phases.completeExtendedWork(trx, extensionId, {
        endedAt: spec.extension.end,
        actualDurationSec: secondsBetween(
          spec.extension.start,
          spec.extension.end,
        ),
        endedReason: "user_start_rest",
      });
    }

    if (spec.rest) {
      const restId = `rest-${sessionId}-${spec.cycleIndex}`;
      await ctx.stores.phases.openRest(trx, {
        id: restId,
        sessionId,
        cycleIndex: spec.cycleIndex,
        kind: spec.rest.kind ?? "short_rest",
        plannedDurationSec: 300,
        plannedEndAt: plusSeconds(spec.rest.start, 300),
        startedAt: spec.rest.start,
      });
      if (spec.rest.end !== null) {
        await ctx.stores.phases.completeRest(trx, restId, {
          endedAt: spec.rest.end,
          actualDurationSec: secondsBetween(spec.rest.start, spec.rest.end),
          endedReason: "completed",
        });
      }
    }
  });
  return { workId };
}

describe("AnalyticsService", () => {
  const disposers: Array<() => Promise<void>> = [];

  after(async () => {
    while (disposers.length > 0) {
      await disposers.pop()!();
    }
  });

  async function setup() {
    const ctx = await openTempDatabase();
    disposers.push(ctx.dispose);
    const settings = new SettingsService(ctx.stores.settings);
    await settings.hydrate();
    await settings.update({ timezone: TZ });
    const analytics = new AnalyticsService(ctx.stores.analytics, settings);
    await ctx.db("sessions").insert({
      id: SESSION_ID,
      startedAt: "2026-11-07T10:00:00.000Z",
      completedAt: null,
      status: "active",
      pauseStrategy: "soft",
      workDurationSec: 1500,
      shortRestDurationSec: 300,
      cyclesBeforeLongRest: 4,
      longRestDurationSec: 900,
      decisionWindowSec: 15,
    });
    return { ...ctx, settings, analytics };
  }

  it("dayStats returns client-date bounds and closed aggregates", async () => {
    const { db, stores, analytics } = await setup();
    const bounds = dayBoundsIso("2026-11-09", TZ);

    await db.transaction(async (trx) => {
      await stores.phases.openExtendedWork(trx, {
        id: "ext-1",
        sessionId: SESSION_ID,
        cycleIndex: 1,
        startedAt: "2026-11-09T10:00:00.000Z",
      });
      await stores.phases.completeExtendedWork(trx, "ext-1", {
        endedAt: "2026-11-09T10:05:00.000Z",
        actualDurationSec: 300,
        endedReason: "user_start_rest",
      });
    });

    const day = await analytics.dayStats("2026-11-09");
    assert.equal(day.clientDate, "2026-11-09");
    assert.equal(day.dayStart, bounds.dayStart);
    assert.equal(day.dayEnd, bounds.dayEnd);
    assert.equal(day.workedSec, 300);
    assert.equal(day.pausedSec, 0);
  });

  it("dayStats attributes full buckets for a phase fully inside the day", async () => {
    const { db, stores, analytics } = await setup();

    await db.transaction(async (trx) => {
      await stores.phases.openPlannedWork(trx, {
        id: "pw-full",
        sessionId: SESSION_ID,
        cycleIndex: 1,
        plannedDurationSec: 600,
        plannedEndAt: "2026-11-09T10:10:00.000Z",
        startedAt: "2026-11-09T10:00:00.000Z",
      });
      await stores.phases.completePlannedWork(trx, "pw-full", {
        endedAt: "2026-11-09T10:10:00.000Z",
        endedReason: "planned_complete",
        pausedSec: 0,
        pauseStartedAt: null,
        timerFrozenAt: null,
        paused: false,
      });
      await stores.phases.openDecision(trx, {
        id: "dec-full",
        sessionId: SESSION_ID,
        cycleIndex: 1,
        decisionWindowSec: 15,
        decisionEndsAt: "2026-11-09T10:10:15.000Z",
        startedAt: "2026-11-09T10:10:00.000Z",
      });
      await stores.phases.completeDecision(trx, "dec-full", {
        endedAt: "2026-11-09T10:10:15.000Z",
        durationSec: 15,
        outcome: "ack_rest",
      });
      await stores.phases.openRest(trx, {
        id: "rest-full",
        sessionId: SESSION_ID,
        cycleIndex: 1,
        kind: "short_rest",
        plannedDurationSec: 300,
        plannedEndAt: "2026-11-09T10:15:15.000Z",
        startedAt: "2026-11-09T10:10:15.000Z",
      });
      await stores.phases.completeRest(trx, "rest-full", {
        endedAt: "2026-11-09T10:15:15.000Z",
        actualDurationSec: 300,
        endedReason: "completed",
      });
    });

    const day = await analytics.dayStats("2026-11-09");
    assert.equal(day.workedSec, 600);
    assert.equal(day.deliberationSec, 15);
    assert.equal(day.restSec, 300);
    assert.equal(day.pausedSec, 0);
  });

  it("dayStats splits a midnight-spanning phase across adjacent client days", async () => {
    const { db, stores, analytics } = await setup();
    // IST midnight 2026-11-09 = 2026-11-08T18:30:00.000Z
    await db.transaction(async (trx) => {
      await stores.phases.openExtendedWork(trx, {
        id: "ext-span",
        sessionId: SESSION_ID,
        cycleIndex: 1,
        startedAt: "2026-11-08T18:20:00.000Z",
      });
      await stores.phases.completeExtendedWork(trx, "ext-span", {
        endedAt: "2026-11-08T18:40:00.000Z",
        actualDurationSec: 1200,
        endedReason: "user_start_rest",
      });
    });

    const before = await analytics.dayStats("2026-11-08");
    const after = await analytics.dayStats("2026-11-09");
    assert.equal(before.workedSec, 10 * 60);
    assert.equal(after.workedSec, 10 * 60);
  });

  it("dayStats clips planned work spanning client midnight and subtracts clipped pauses", async () => {
    const { db, stores, analytics } = await setup();
    await db.transaction(async (trx) => {
      await stores.phases.openPlannedWork(trx, {
        id: "pw-1",
        sessionId: SESSION_ID,
        cycleIndex: 1,
        plannedDurationSec: 3600,
        plannedEndAt: "2026-11-08T19:00:00.000Z",
        startedAt: "2026-11-08T18:00:00.000Z",
      });
      await stores.phases.openPauseSlice(trx, {
        id: "ps-1",
        sessionId: SESSION_ID,
        cycleIndex: 1,
        plannedWorkPhaseId: "pw-1",
        strategy: "soft",
        startedAt: "2026-11-08T18:40:00.000Z",
      });
      await stores.phases.closePauseSlice(trx, "ps-1", {
        endedAt: "2026-11-08T18:50:00.000Z",
        durationSec: 600,
      });
      await stores.phases.completePlannedWork(trx, "pw-1", {
        endedAt: "2026-11-08T19:00:00.000Z",
        endedReason: "planned_complete",
        pausedSec: 600,
        pauseStartedAt: null,
        timerFrozenAt: null,
        paused: false,
      });
    });

    const day = await analytics.dayStats("2026-11-09");
    assert.equal(day.workedSec, 20 * 60);
    assert.equal(day.pausedSec, 10 * 60);
  });

  it("computeDayValues splits planned from extended and removes pauses from planned only", async () => {
    const ctx = await setup();
    const { db, stores, analytics } = ctx;
    const { workId } = await insertCycle(ctx, {
      cycleIndex: 1,
      workStart: "2026-11-09T10:00:00.000Z",
      workEnd: "2026-11-09T10:10:00.000Z",
      extension: {
        start: "2026-11-09T10:10:00.000Z",
        end: "2026-11-09T10:12:00.000Z",
      },
      rest: {
        start: "2026-11-09T10:12:00.000Z",
        end: "2026-11-09T10:15:00.000Z",
      },
    });
    await db.transaction(async (trx) => {
      await stores.phases.openPauseSlice(trx, {
        id: "ps-split",
        sessionId: SESSION_ID,
        cycleIndex: 1,
        plannedWorkPhaseId: workId,
        strategy: "soft",
        startedAt: "2026-11-09T10:02:00.000Z",
      });
      await stores.phases.closePauseSlice(trx, "ps-split", {
        endedAt: "2026-11-09T10:04:00.000Z",
        durationSec: 120,
      });
    });

    const values = await analytics.computeDayValues(
      dayBoundsIso("2026-11-09", TZ),
    );
    assert.equal(values.plannedWorkSec, 480);
    assert.equal(values.extendedWorkSec, 120);
    assert.equal(values.pausedSec, 120);
    assert.equal(values.cyclesCompleted, 1);
    assert.equal(values.cyclesExtended, 1);

    const day = await analytics.dayStats("2026-11-09");
    assert.equal(day.workedSec, 600);
    assert.equal(day.restSec, 180);
  });

  it("computeDayValues splits short and long rest by phase kind", async () => {
    const ctx = await setup();
    const { db, stores, analytics } = ctx;
    await db.transaction(async (trx) => {
      await stores.phases.openRest(trx, {
        id: "rest-short",
        sessionId: SESSION_ID,
        cycleIndex: 1,
        kind: "short_rest",
        plannedDurationSec: 300,
        plannedEndAt: "2026-11-09T10:05:00.000Z",
        startedAt: "2026-11-09T10:00:00.000Z",
      });
      await stores.phases.completeRest(trx, "rest-short", {
        endedAt: "2026-11-09T10:05:00.000Z",
        actualDurationSec: 300,
        endedReason: "completed",
      });
      await stores.phases.openRest(trx, {
        id: "rest-long",
        sessionId: SESSION_ID,
        cycleIndex: 2,
        kind: "long_rest",
        plannedDurationSec: 900,
        plannedEndAt: "2026-11-09T10:20:00.000Z",
        startedAt: "2026-11-09T10:05:00.000Z",
      });
      await stores.phases.completeRest(trx, "rest-long", {
        endedAt: "2026-11-09T10:20:00.000Z",
        actualDurationSec: 900,
        endedReason: "completed",
      });
    });

    const values = await analytics.computeDayValues(
      dayBoundsIso("2026-11-09", TZ),
    );
    assert.equal(values.shortRestSec, 300);
    assert.equal(values.longRestSec, 900);

    const day = await analytics.dayStats("2026-11-09");
    assert.equal(day.restSec, 1200);
    assert.equal(day.workedSec, values.plannedWorkSec + values.extendedWorkSec);
    assert.equal(day.restSec, values.shortRestSec + values.longRestSec);
  });

  it("counts a midnight-spanning cycle on its first day only and splits the hours", async () => {
    const ctx = await setup();
    const { analytics } = ctx;
    await insertCycle(ctx, {
      cycleIndex: 1,
      workStart: "2026-11-08T18:20:00.000Z",
      workEnd: "2026-11-08T18:35:00.000Z",
      rest: {
        start: "2026-11-08T18:35:00.000Z",
        end: "2026-11-08T18:45:00.000Z",
      },
    });

    const firstDay = await analytics.computeDayValues(
      dayBoundsIso("2026-11-08", TZ),
    );
    const secondDay = await analytics.computeDayValues(
      dayBoundsIso("2026-11-09", TZ),
    );
    assert.equal(firstDay.plannedWorkSec, 600);
    assert.equal(firstDay.cyclesCompleted, 1);
    assert.equal(firstDay.shortRestSec, 0);
    assert.equal(secondDay.plannedWorkSec, 300);
    assert.equal(secondDay.shortRestSec, 600);
    assert.equal(secondDay.cyclesCompleted, 0);
  });

  it("splits extended work at midnight but keeps the whole extension on its owning day", async () => {
    const ctx = await setup();
    const { analytics } = ctx;
    await insertCycle(ctx, {
      cycleIndex: 1,
      workStart: "2026-11-09T17:30:00.000Z",
      workEnd: "2026-11-09T18:20:00.000Z",
      extension: {
        start: "2026-11-09T18:20:00.000Z",
        end: "2026-11-09T19:00:00.000Z",
      },
      rest: {
        start: "2026-11-09T19:00:00.000Z",
        end: "2026-11-09T19:10:00.000Z",
      },
    });

    const firstDay = await analytics.computeDayValues(
      dayBoundsIso("2026-11-09", TZ),
    );
    const secondDay = await analytics.computeDayValues(
      dayBoundsIso("2026-11-10", TZ),
    );
    assert.equal(firstDay.plannedWorkSec, 3000);
    assert.equal(firstDay.extendedWorkSec, 600);
    assert.equal(firstDay.cyclesCompleted, 1);
    assert.equal(firstDay.cyclesExtended, 1);
    assert.equal(firstDay.extendedCycleSec, 2400);
    assert.equal(secondDay.extendedWorkSec, 1800);
    assert.equal(secondDay.shortRestSec, 600);
    assert.equal(secondDay.cyclesCompleted, 0);
    assert.equal(secondDay.cyclesExtended, 0);
    assert.equal(secondDay.extendedCycleSec, 0);
  });

  it("owns a session by its start day and its cycle by the cycle start day", async () => {
    const ctx = await setup();
    const { analytics } = ctx;
    await insertSession(ctx, {
      id: "sess-done",
      startedAt: "2026-11-09T16:30:00.000Z",
      status: "completed",
    });
    await insertCycle(ctx, {
      sessionId: "sess-done",
      cycleIndex: 3,
      workStart: "2026-11-09T18:40:00.000Z",
      workEnd: "2026-11-09T19:00:00.000Z",
      extension: {
        start: "2026-11-09T19:00:00.000Z",
        end: "2026-11-09T19:10:00.000Z",
      },
      rest: {
        start: "2026-11-09T19:10:00.000Z",
        end: "2026-11-09T19:15:00.000Z",
      },
    });

    const sessionDay = await analytics.computeDayValues(
      dayBoundsIso("2026-11-09", TZ),
    );
    const cycleDay = await analytics.computeDayValues(
      dayBoundsIso("2026-11-10", TZ),
    );
    assert.equal(sessionDay.sessionsCompleted, 1);
    assert.equal(sessionDay.completedSessionCycles, 1);
    assert.equal(sessionDay.cyclesCompleted, 0);
    assert.equal(cycleDay.sessionsCompleted, 0);
    assert.equal(cycleDay.completedSessionCycles, 0);
    assert.equal(cycleDay.cyclesCompleted, 1);
    assert.equal(cycleDay.cyclesExtended, 1);
  });

  it("counts the hours of a cycle whose rest is still open but not the cycle", async () => {
    const ctx = await setup();
    const { analytics } = ctx;
    await insertCycle(ctx, {
      cycleIndex: 1,
      workStart: "2026-11-09T10:00:00.000Z",
      workEnd: "2026-11-09T10:10:00.000Z",
      rest: { start: "2026-11-09T10:10:00.000Z", end: null },
    });

    const values = await analytics.computeDayValues(
      dayBoundsIso("2026-11-09", TZ),
    );
    assert.equal(values.plannedWorkSec, 600);
    assert.equal(values.shortRestSec, 0);
    assert.equal(values.cyclesCompleted, 0);
    assert.equal(values.cyclesExtended, 0);
  });

  it("counts a completed cycle in an interrupted session but not the session", async () => {
    const ctx = await setup();
    const { analytics } = ctx;
    await insertSession(ctx, {
      id: "sess-interrupted",
      startedAt: "2026-11-09T10:00:00.000Z",
      status: "interrupted",
    });
    await insertCycle(ctx, {
      sessionId: "sess-interrupted",
      cycleIndex: 1,
      workStart: "2026-11-09T10:00:00.000Z",
      workEnd: "2026-11-09T10:10:00.000Z",
      rest: {
        start: "2026-11-09T10:10:00.000Z",
        end: "2026-11-09T10:15:00.000Z",
      },
    });

    const values = await analytics.computeDayValues(
      dayBoundsIso("2026-11-09", TZ),
    );
    assert.equal(values.sessionsCompleted, 0);
    assert.equal(values.completedSessionCycles, 0);
    assert.equal(values.cyclesCompleted, 1);
  });

  it("todayStats matches dayStats for the current client date", async () => {
    const { analytics } = await setup();
    const todayClient = clientDateAt(Date.now(), TZ);
    const fromToday = await analytics.todayStats();
    const fromDay = await analytics.dayStats(todayClient);
    assert.deepEqual(fromToday, fromDay);
  });

  it("finalizeDueDays backfills missing days through yesterday", async () => {
    const { db, stores, analytics } = await setup();
    const todayClient = clientDateAt(Date.now(), TZ);
    const yesterdayClient = addClientDays(todayClient, -1);
    const twoDaysAgo = addClientDays(todayClient, -2);
    const bounds = dayBoundsIso(twoDaysAgo, TZ);
    const phaseStart = new Date(
      bounds.dayStartMs + 60 * 60 * 1000,
    ).toISOString();
    const phaseEnd = new Date(
      bounds.dayStartMs + 60 * 60 * 1000 + 600 * 1000,
    ).toISOString();

    await db.transaction(async (trx) => {
      await stores.phases.openExtendedWork(trx, {
        id: "ext-old",
        sessionId: SESSION_ID,
        cycleIndex: 1,
        startedAt: phaseStart,
      });
      await stores.phases.completeExtendedWork(trx, "ext-old", {
        endedAt: phaseEnd,
        actualDurationSec: 600,
        endedReason: "user_start_rest",
      });
    });

    await analytics.finalizeDueDays();

    assert.equal(
      await stores.analytics.getLatestFinalizedClientDate(),
      yesterdayClient,
    );
    const older = await stores.analytics.getDailyStats(twoDaysAgo);
    assert.equal(older?.extendedWorkSec, 600);
    assert.equal(older?.statsVersion, 2);
    const yesterday = await stores.analytics.getDailyStats(yesterdayClient);
    assert.deepEqual(
      {
        plannedWorkSec: yesterday?.plannedWorkSec,
        extendedWorkSec: yesterday?.extendedWorkSec,
        shortRestSec: yesterday?.shortRestSec,
        longRestSec: yesterday?.longRestSec,
        cyclesCompleted: yesterday?.cyclesCompleted,
        cyclesExtended: yesterday?.cyclesExtended,
        extendedCycleSec: yesterday?.extendedCycleSec,
        sessionsCompleted: yesterday?.sessionsCompleted,
        completedSessionCycles: yesterday?.completedSessionCycles,
        deliberationSec: yesterday?.deliberationSec,
        pausedSec: yesterday?.pausedSec,
      },
      {
        plannedWorkSec: 0,
        extendedWorkSec: 0,
        shortRestSec: 0,
        longRestSec: 0,
        cyclesCompleted: 0,
        cyclesExtended: 0,
        extendedCycleSec: 0,
        sessionsCompleted: 0,
        completedSessionCycles: 0,
        deliberationSec: 0,
        pausedSec: 0,
      },
    );
    assert.equal(await stores.analytics.getDailyStats(todayClient), null);

    await analytics.finalizeDueDays();
    assert.equal(
      await stores.analytics.getLatestFinalizedClientDate(),
      yesterdayClient,
    );
  });

  it("rebuildStaleDays recomputes v1 rows in their stored window", async () => {
    const { db, stores, analytics } = await setup();
    const dayBounds = dayBoundsIso("2026-11-09", TZ);
    const storedStartMs = dayBounds.dayStartMs - 60 * 60 * 1000;
    const storedEndMs = storedStartMs + 24 * 60 * 60 * 1000;
    const phaseStart = new Date(storedStartMs + 10 * 60 * 1000).toISOString();
    const phaseEnd = new Date(storedStartMs + 15 * 60 * 1000).toISOString();

    await stores.analytics.upsertDailyStats({
      clientDate: "2026-11-09",
      dayStart: new Date(storedStartMs).toISOString(),
      dayEnd: new Date(storedEndMs).toISOString(),
      plannedWorkSec: 0,
      extendedWorkSec: 0,
      shortRestSec: 0,
      longRestSec: 0,
      cyclesCompleted: 0,
      cyclesExtended: 0,
      extendedCycleSec: 0,
      sessionsCompleted: 0,
      completedSessionCycles: 0,
      deliberationSec: 0,
      pausedSec: 0,
      statsVersion: 1,
      finalizedAt: "2026-11-10T00:00:00.000Z",
    });

    await db.transaction(async (trx) => {
      await stores.phases.openExtendedWork(trx, {
        id: "ext-rebuild",
        sessionId: SESSION_ID,
        cycleIndex: 1,
        startedAt: phaseStart,
      });
      await stores.phases.completeExtendedWork(trx, "ext-rebuild", {
        endedAt: phaseEnd,
        actualDurationSec: 300,
        endedReason: "user_start_rest",
      });
    });

    await analytics.rebuildStaleDays();

    const rebuilt = await stores.analytics.getDailyStats("2026-11-09");
    assert.equal(rebuilt?.extendedWorkSec, 300);
    assert.equal(rebuilt?.statsVersion, 2);
    assert.equal(rebuilt?.dayStart, new Date(storedStartMs).toISOString());
    assert.equal(rebuilt?.dayEnd, new Date(storedEndMs).toISOString());

    await analytics.rebuildStaleDays();
    const unchanged = await stores.analytics.getDailyStats("2026-11-09");
    assert.equal(unchanged?.extendedWorkSec, 300);
    assert.equal(unchanged?.dayStart, new Date(storedStartMs).toISOString());
  });
});
