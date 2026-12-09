import {
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
} from "@starter/shared/databaseMigrationLog";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import Migration0001 from "./Migrations/001_init.ts";
import Migration0002 from "./Migrations/002_notes.ts";

const migrationEntries = [
  [1, "init", Migration0001],
  [2, "notes", Migration0002],
] as const;

const manifestNames = new Map<number, string>(migrationEntries.map(([id, name]) => [id, name]));
const latestMigrationId = Math.max(...migrationEntries.map(([id]) => id));

const makeMigrationLoader = (throughId: number) =>
  Migrator.fromRecord(
    Object.fromEntries(
      migrationEntries
        .filter(([id]) => id <= throughId)
        .map(([id, name, migration]) => [`${id}_${name}`, migration]),
    ),
  );

interface RecordedMigration {
  readonly migration_id: number;
  readonly name: string;
}

const readLedger = Effect.fn("Migrations.readLedger")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return Option.none<ReadonlyArray<RecordedMigration>>();
  return Option.some(
    yield* sql<RecordedMigration>`SELECT migration_id, name FROM effect_sql_migrations`,
  );
});

/**
 * The migrator skips every id up to the highest recorded one regardless of name, so a ledger
 * written by a different build could silently skip schema this build needs.
 */
function skippedMigrations(recorded: ReadonlyArray<RecordedMigration>): Array<string> {
  const latestRecordedId = Math.max(0, ...recorded.map((row) => row.migration_id));
  const recordedNames = new Map(recorded.map((row) => [row.migration_id, row.name]));
  return migrationEntries.flatMap(([id, name]) => {
    if (id > latestRecordedId) return [];
    const recordedName = recordedNames.get(id);
    return recordedName === name ? [] : [`${id}_${name} (recorded: ${recordedName ?? "nothing"})`];
  });
}

export const hasPendingMigrations = Effect.fn("Migrations.hasPendingMigrations")(function* () {
  const ledger = yield* readLedger();
  if (Option.isNone(ledger)) return true;
  return Math.max(0, ...ledger.value.map((row) => row.migration_id)) < latestMigrationId;
});

const run = Migrator.make({});

export const runMigrations = Effect.fn("Migrations.runMigrations")(function* () {
  const progress = yield* Effect.serviceOption(DatabaseMigrationProgress.DatabaseMigrationProgress);
  const recorded = Option.getOrElse(
    yield* readLedger(),
    (): ReadonlyArray<RecordedMigration> => [],
  );
  const skipped = skippedMigrations(recorded);
  const latestRecordedId = Math.max(0, ...recorded.map((row) => row.migration_id));
  if (skipped.length > 0) {
    return yield* new Migrator.MigrationError({
      kind: "BadState",
      message: `This database's migration history would skip required schema migrations: ${skipped.join(", ")}. It was probably written by a different build. Start the build that wrote it, or move the database aside.`,
    });
  }
  const pending = migrationEntries.filter(([id]) => id > latestRecordedId);
  // The desktop reads these lines from the server output to show upgrade progress.
  if (pending.length > 0) yield* Effect.log(DATABASE_MIGRATIONS_STARTED_MESSAGE);

  // One transaction per migration: a restart resumes after the last finished migration instead
  // of rolling all of them back.
  const executed: Array<readonly [id: number, name: string]> = [];
  yield* Effect.gen(function* () {
    for (const [index, [id, name]] of pending.entries()) {
      if (Option.isSome(progress)) {
        yield* Ref.set(progress.value.current, { current: index + 1, total: pending.length });
      }
      if (latestRecordedId > 0) {
        yield* Effect.log(
          `${DATABASE_MIGRATION_PROGRESS_MESSAGE} (${index + 1} of ${pending.length})`,
        ).pipe(Effect.annotateLogs({ migration: `${id}_${name}` }));
      }
      executed.push(...(yield* run({ loader: makeMigrationLoader(id) })));
    }
  }).pipe(
    Effect.ensuring(Option.isSome(progress) ? Ref.set(progress.value.current, null) : Effect.void),
  );

  yield* executed.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE).pipe(
        Effect.annotateLogs({ migrations: executed.map(([id, name]) => `${id}_${name}`) }),
      );

  const unknown = recorded.flatMap((row) =>
    manifestNames.has(row.migration_id) ? [] : [`${row.migration_id}:${row.name}`],
  );
  if (unknown.length > 0) {
    yield* Effect.logWarning(
      "Database migration history has migrations unknown to this build; a newer build wrote it.",
    ).pipe(Effect.annotateLogs({ unknown }));
  }
  return executed;
});
