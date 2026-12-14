import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import type { DailyStatsRow } from "../../db/stores/analyticsStore.js";
import { dayBoundsIso } from "../../utils/clientDay.js";
import { openTempDatabase } from "../helpers/tempDatabase.js";

const SESSION_ID = "sess-analytics";
const TZ = "Asia/Kolkata";
const DAY = "2026-11-08";

describe("AnalyticsStore (SQLite)", () => {
  const disposers: Array<() => Promise<void>> = [];

  after(async () => {
    while (disposers.length > 0) {
      await disposers.pop()!();
    }
  });

  async function withSession(
    status: "active" | "completed" | "interrupted" = "active",
  ) {
    const ctx = await openTempDatabase();
    disposers.push(ctx.dispose);
    await ctx.db("sessions").insert({
      id: SESSION_ID,
      startedAt: "2026-11-08T10:00:00.000Z",
      completedAt: status === "active" ? null : "2026-11-08T11:00:00.000Z",
      status,
      pauseStrategy: "soft",
      workDurationSec: 1500,
      shortRestDurationSec: 300,
      cyclesBeforeLongRest: 4,
      longRestDurationSec: 900,
      decisionWindowSec: 15,
    });
    return ctx;
  }

  function statsRow(
    clientDate: string,
    overrides: Partial<DailyStatsRow> = {},
  ): DailyStatsRow {
    const bounds = dayBoundsIso(clientDate, TZ);
    return {
      clientDate,
      dayStart: bounds.dayStart,
      dayEnd: bounds.dayEnd,
      plannedWorkSec: 10,
      extendedWorkSec: 20,
      shortRestSec: 30,
      longRestSec: 40,
      cyclesCompleted: 1,
      cyclesExtended: 1,
      extendedCycleSec: 20,
      sessionsCompleted: 0,
      completedSessionCycles: 0,
      deliberationSec: 0,
      pausedSec: 0,
      statsVersion: 2,
      finalizedAt: "2026-11-09T00:00:00.000Z",
      ...overrides,
    };
  }

  it("upsertDailyStats is idempotent and getLatestFinalizedClientDate advances", async () => {
    const { stores } = await withSession();
    await stores.analytics.upsertDailyStats(statsRow(DAY));
    await stores.analytics.upsertDailyStats(
      statsRow(DAY, {
        plannedWorkSec: 99,
        extendedWorkSec: 1,
        shortRestSec: 2,
        longRestSec: 3,
        statsVersion: 2,
        finalizedAt: "2026-11-09T01:00:00.000Z",
      }),
    );
    const row = await stores.analytics.getDailyStats(DAY);
    assert.equal(row?.plannedWorkSec, 99);
    assert.equal(row?.extendedWorkSec, 1);
    assert.equal(row?.shortRestSec, 2);
    assert.equal(row?.longRestSec, 3);
    assert.equal(row?.statsVersion, 2);
    assert.equal(await stores.analytics.getLatestFinalizedClientDate(), DAY);
  });

  it("listDailyStats returns an inclusive ascending label range", async () => {
    const { stores } = await withSession();
    for (const clientDate of ["2026-11-07", "2026-11-08", "2026-11-09"]) {
      await stores.analytics.upsertDailyStats(statsRow(clientDate));
    }

    const rows = await stores.analytics.listDailyStats(
      "2026-11-08",
      "2026-11-09",
    );
    assert.deepEqual(
      rows.map((row) => row.clientDate),
      ["2026-11-08", "2026-11-09"],
    );
  });

  it("listDailyStatsBelowVersion returns only older rows", async () => {
    const { stores } = await withSession();
    await stores.analytics.upsertDailyStats(
      statsRow("2026-11-07", { statsVersion: 1 }),
    );
    await stores.analytics.upsertDailyStats(statsRow("2026-11-08"));

    const rows = await stores.analytics.listDailyStatsBelowVersion(2);
    assert.deepEqual(
      rows.map((row) => row.clientDate),
      ["2026-11-07"],
    );
  });

  it("listCompletedCyclesStarting reports extensions and whole duration", async () => {
    const { db, stores } = await withSession();
    const bounds = dayBoundsIso(DAY, TZ);

    await db.transaction(async (trx) => {
      await stores.phases.openPlannedWork(trx, {
        id: "pw-ext",
        sessionId: SESSION_ID,
        cycleIndex: 1,
        plannedDurationSec: 600,
        plannedEndAt: "2026-11-08T10:10:00.000Z",
        startedAt: "2026-11-08T10:00:00.000Z",
      });
      await stores.phases.completePlannedWork(trx, "pw-ext", {
        endedAt: "2026-11-08T10:10:00.000Z",
        endedReason: "planned_complete",
        pausedSec: 0,
        pauseStartedAt: null,
        timerFrozenAt: null,
        paused: false,
      });
      await stores.phases.openExtendedWork(trx, {
        id: "ext-store",
        sessionId: SESSION_ID,
        cycleIndex: 1,
        startedAt: "2026-11-08T10:10:00.000Z",
      });
      await stores.phases.completeExtendedWork(trx, "ext-store", {
        endedAt: "2026-11-08T10:20:00.000Z",
        actualDurationSec: 600,
        endedReason: "user_start_rest",
      });
      await stores.phases.openRest(trx, {
        id: "rest-store",
        sessionId: SESSION_ID,
        cycleIndex: 1,
        kind: "short_rest",
        plannedDurationSec: 300,
        plannedEndAt: "2026-11-08T10:25:00.000Z",
        startedAt: "2026-11-08T10:20:00.000Z",
      });
      await stores.phases.completeRest(trx, "rest-store", {
        endedAt: "2026-11-08T10:25:00.000Z",
        actualDurationSec: 300,
        endedReason: "completed",
      });
    });

    const cycles = await stores.analytics.listCompletedCyclesStarting(
      bounds.dayStart,
      bounds.dayEnd,
    );
    assert.deepEqual(cycles, [
      { sessionId: SESSION_ID, cycleIndex: 1, extendedSec: 600 },
    ]);
  });

  it("listCompletedCyclesStarting ignores an extension that is still open", async () => {
    const { db, stores } = await withSession();
    const bounds = dayBoundsIso(DAY, TZ);

    await db.transaction(async (trx) => {
      await stores.phases.openPlannedWork(trx, {
        id: "pw-open-ext",
        sessionId: SESSION_ID,
        cycleIndex: 1,
        plannedDurationSec: 600,
        plannedEndAt: "2026-11-08T10:10:00.000Z",
        startedAt: "2026-11-08T10:00:00.000Z",
      });
      await stores.phases.completePlannedWork(trx, "pw-open-ext", {
        endedAt: "2026-11-08T10:10:00.000Z",
        endedReason: "planned_complete",
        pausedSec: 0,
        pauseStartedAt: null,
        timerFrozenAt: null,
        paused: false,
      });
      await stores.phases.openExtendedWork(trx, {
        id: "ext-open",
        sessionId: SESSION_ID,
        cycleIndex: 1,
        startedAt: "2026-11-08T10:10:00.000Z",
      });
      await stores.phases.openRest(trx, {
        id: "rest-open-ext",
        sessionId: SESSION_ID,
        cycleIndex: 1,
        kind: "short_rest",
        plannedDurationSec: 300,
        plannedEndAt: "2026-11-08T10:15:00.000Z",
        startedAt: "2026-11-08T10:10:00.000Z",
      });
      await stores.phases.completeRest(trx, "rest-open-ext", {
        endedAt: "2026-11-08T10:15:00.000Z",
        actualDurationSec: 300,
        endedReason: "completed",
      });
    });

    const cycles = await stores.analytics.listCompletedCyclesStarting(
      bounds.dayStart,
      bounds.dayEnd,
    );
    assert.deepEqual(cycles, [
      { sessionId: SESSION_ID, cycleIndex: 1, extendedSec: null },
    ]);
  });

  it("listCompletedSessionsStarting counts only completed sessions and their cycles", async () => {
    const { db, stores } = await withSession("completed");
    const bounds = dayBoundsIso(DAY, TZ);

    await db.transaction(async (trx) => {
      for (const cycleIndex of [1, 2]) {
        await stores.phases.openPlannedWork(trx, {
          id: `pw-done-${cycleIndex}`,
          sessionId: SESSION_ID,
          cycleIndex,
          plannedDurationSec: 600,
          plannedEndAt: "2026-11-08T10:10:00.000Z",
          startedAt: "2026-11-08T10:00:00.000Z",
        });
        await stores.phases.completePlannedWork(trx, `pw-done-${cycleIndex}`, {
          endedAt: "2026-11-08T10:10:00.000Z",
          endedReason: "planned_complete",
          pausedSec: 0,
          pauseStartedAt: null,
          timerFrozenAt: null,
          paused: false,
        });
        await stores.phases.openRest(trx, {
          id: `rest-done-${cycleIndex}`,
          sessionId: SESSION_ID,
          cycleIndex,
          kind: "short_rest",
          plannedDurationSec: 300,
          plannedEndAt: "2026-11-08T10:15:00.000Z",
          startedAt: "2026-11-08T10:10:00.000Z",
        });
        await stores.phases.completeRest(trx, `rest-done-${cycleIndex}`, {
          endedAt: "2026-11-08T10:15:00.000Z",
          actualDurationSec: 300,
          endedReason: "completed",
        });
      }
    });

    const sessions = await stores.analytics.listCompletedSessionsStarting(
      bounds.dayStart,
      bounds.dayEnd,
    );
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.id, SESSION_ID);
    assert.equal(sessions[0]?.completedCycles, 2);
    assert.equal(await stores.analytics.getActiveSessionStartedAt(), null);
  });

  it("getActiveSessionStartedAt returns the running session start", async () => {
    const { db, stores } = await withSession();
    await db("phases").insert({ id: "phase-active", kind: "planned_work" });
    await db("session_runtime").insert({
      sessionId: SESSION_ID,
      currentPhaseId: "phase-active",
      workedSec: 0,
      deliberationSec: 0,
      restSec: 0,
      pausedSec: 0,
      alertSeq: 0,
      updatedAt: "2026-11-08T10:00:00.000Z",
    });

    assert.equal(
      await stores.analytics.getActiveSessionStartedAt(),
      "2026-11-08T10:00:00.000Z",
    );
  });
});
