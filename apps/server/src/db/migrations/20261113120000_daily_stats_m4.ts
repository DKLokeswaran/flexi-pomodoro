import type { Knex } from "knex";

/**
 * M4 `daily_stats` reshape: per-day time splits and owned counts replace the
 * coarse `workedSec` / `restSec` totals. Rows written before this migration
 * keep `statsVersion` 1 and are rebuilt by the service.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("daily_stats", (table) => {
    table.integer("plannedWorkSec").notNullable().defaultTo(0);
    table.integer("extendedWorkSec").notNullable().defaultTo(0);
    table.integer("shortRestSec").notNullable().defaultTo(0);
    table.integer("longRestSec").notNullable().defaultTo(0);
    table.integer("cyclesCompleted").notNullable().defaultTo(0);
    table.integer("cyclesExtended").notNullable().defaultTo(0);
    table.integer("extendedCycleSec").notNullable().defaultTo(0);
    table.integer("sessionsCompleted").notNullable().defaultTo(0);
    table.integer("completedSessionCycles").notNullable().defaultTo(0);
    table.integer("statsVersion").notNullable().defaultTo(1);
  });

  await knex.schema.alterTable("daily_stats", (table) => {
    table.dropColumn("workedSec");
    table.dropColumn("restSec");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("daily_stats", (table) => {
    table.integer("workedSec").notNullable().defaultTo(0);
    table.integer("restSec").notNullable().defaultTo(0);
  });

  await knex.schema.alterTable("daily_stats", (table) => {
    table.dropColumn("plannedWorkSec");
    table.dropColumn("extendedWorkSec");
    table.dropColumn("shortRestSec");
    table.dropColumn("longRestSec");
    table.dropColumn("cyclesCompleted");
    table.dropColumn("cyclesExtended");
    table.dropColumn("extendedCycleSec");
    table.dropColumn("sessionsCompleted");
    table.dropColumn("completedSessionCycles");
    table.dropColumn("statsVersion");
  });
}
