import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@starter/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import Migration0001 from "./Migrations/001_init.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const ownStateDir = Effect.fn(function* () {
  const { stateDir, serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
  yield* ServerOwnership.acquireServerOwnership({
    stateDir,
    runtimeStatePath: serverRuntimeStatePath,
  });
});

const withDatabase = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    return yield* effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
  });

/** The database an older build that knew only the first migration left behind. */
const migrateThroughInit = withDatabase(
  Migrator.make({})({ loader: Migrator.fromRecord({ "1_init": Migration0001 }) }),
);

const latestRecordedMigrationId = withDatabase(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly id: number }>`
      SELECT MAX(migration_id) AS id FROM effect_sql_migrations
    `;
    return rows[0]?.id;
  }),
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("layerCliConfig", (it) => {
  it.effect("does not migrate a state directory a running server owns", () =>
    Effect.gen(function* () {
      yield* migrateThroughInit;
      yield* ownStateDir();

      const opened = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.result,
      );

      assert.equal(yield* latestRecordedMigrationId, 1);
      assert.equal(opened._tag, "Failure");
      if (opened._tag === "Failure") {
        assert.equal(opened.failure._tag, "ServerOwnsDatabaseError");
      }
    }).pipe(Effect.scoped, Effect.provide(ServerConfig.layerTest())),
  );
});
