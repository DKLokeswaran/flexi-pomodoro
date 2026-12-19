import { DateTime } from "luxon";
import { msToIso } from "./iso.js";

/**
 * Client-timezone day helpers for analytics (`settings.timezone`).
 * Day windows are half-open `[dayStart, dayEnd)` as UTC instants.
 */

/** `YYYY-MM-DD` for `ms` in the client timezone. */
export function clientDateAt(ms: number, timeZone: string): string {
  const date = DateTime.fromMillis(ms, { zone: timeZone }).toISODate();
  if (!date) {
    throw new Error(`clientDateAt: invalid instant ${ms} in zone ${timeZone}`);
  }
  return date;
}

/** Add calendar days to a `YYYY-MM-DD` client date. */
export function addClientDays(clientDate: string, deltaDays: number): string {
  const date = DateTime.fromISO(clientDate, { zone: "utc" })
    .plus({ days: deltaDays })
    .toISODate();
  if (!date) {
    throw new Error(`addClientDays: invalid client date ${clientDate}`);
  }
  return date;
}

/** Half-open UTC window for one client-timezone calendar day. */
export type ClientDayBounds = {
  dayStart: string;
  dayEnd: string;
  dayStartMs: number;
  dayEndMs: number;
};

/**
 * UTC bounds for one client-timezone calendar day:
 * `[00:00 at clientDate, 00:00 at clientDate+1)`.
 */
export function dayBoundsIso(
  clientDate: string,
  timeZone: string,
): ClientDayBounds {
  const start = DateTime.fromISO(clientDate, { zone: timeZone }).startOf("day");
  if (!start.isValid) {
    throw new Error(
      `dayBoundsIso: invalid client date ${clientDate} in zone ${timeZone}`,
    );
  }
  const end = start.plus({ days: 1 });
  const dayStart = start.toUTC().toISO();
  const dayEnd = end.toUTC().toISO();
  if (!dayStart || !dayEnd) {
    throw new Error(`dayBoundsIso: failed to convert bounds to ISO`);
  }
  return {
    dayStart,
    dayEnd,
    dayStartMs: start.toMillis(),
    dayEndMs: end.toMillis(),
  };
}

/**
 * UTC bounds for one client-timezone calendar day chained after the previous
 * day: starts at `previousDayEnd` and ends at midnight after `clientDate` in
 * `timeZone`. A label whose midnight is not after `previousDayEnd` produces a
 * zero-length day (`dayEnd === dayStart`).
 */
export function chainedDayBoundsIso(
  clientDate: string,
  previousDayEnd: string,
  timeZone: string,
): ClientDayBounds {
  const dayStartMs = Date.parse(previousDayEnd);
  if (Number.isNaN(dayStartMs)) {
    throw new Error(
      `chainedDayBoundsIso: invalid previous day end ${previousDayEnd}`,
    );
  }

  const nominalEnd = DateTime.fromISO(clientDate, { zone: timeZone })
    .startOf("day")
    .plus({ days: 1 });
  if (!nominalEnd.isValid) {
    throw new Error(
      `chainedDayBoundsIso: invalid client date ${clientDate} in zone ${timeZone}`,
    );
  }

  const nominalEndMs = nominalEnd.toMillis();
  const dayEndMs = nominalEndMs > dayStartMs ? nominalEndMs : dayStartMs;
  return {
    dayStart: msToIso(dayStartMs),
    dayEnd: msToIso(dayEndMs),
    dayStartMs,
    dayEndMs,
  };
}
