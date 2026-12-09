import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      pinned INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  // Matches the list order, id included, so listing never sorts.
  yield* sql`DROP INDEX IF EXISTS idx_notes_order`;
  yield* sql`CREATE INDEX idx_notes_order ON notes(pinned DESC, updated_at DESC, id DESC)`;
});
