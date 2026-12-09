import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as SchemaIssue from "effect/SchemaIssue";

function summarizeSchemaIssue(issue: SchemaIssue.Issue): string {
  switch (issue._tag) {
    case "Filter":
    case "Encoding":
    case "Pointer":
      return `${issue._tag}(${summarizeSchemaIssue(issue.issue)})`;
    case "Composite":
    case "AnyOf":
      return `${issue._tag}(${issue.issues.map(summarizeSchemaIssue).join(",")})`;
    default:
      return issue._tag;
  }
}

export class PersistenceSqlError extends Schema.TaggedError<
  PersistenceSqlError,
  { readonly brand: unique symbol }
>()("PersistenceSqlError", {
  operation: Schema.String,
  detail: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail === undefined
      ? `SQL error in ${this.operation}`
      : `SQL error in ${this.operation}: ${this.detail}`;
  }
}

export class PersistenceDecodeError extends Schema.TaggedError<
  PersistenceDecodeError,
  { readonly brand: unique symbol }
>()("PersistenceDecodeError", {
  operation: Schema.String,
  issue: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Decode error in ${this.operation}: ${this.issue}`;
  }
}

export type PersistenceError = PersistenceSqlError | PersistenceDecodeError;

function sqliteCondition(cause: unknown): string | undefined {
  let value = cause;
  for (let depth = 0; depth < 4 && Predicate.isObject(value); depth += 1) {
    if (
      "errcode" in value &&
      typeof value.errcode === "number" &&
      "errstr" in value &&
      typeof value.errstr === "string"
    ) {
      return `SQLITE(${value.errcode}) ${value.errstr}`;
    }
    value = "cause" in value ? value.cause : undefined;
  }
  return undefined;
}

/**
 * Maps a repository query failure into a persistence error. Rejected payloads stay out of the
 * message: it reports only schema issue tags or the driver's condition.
 */
export const toPersistenceError =
  (operation: string) =>
  (cause: unknown): PersistenceError => {
    if (Schema.isSchemaError(cause)) {
      return new PersistenceDecodeError({
        operation,
        issue: summarizeSchemaIssue(cause.issue),
        cause,
      });
    }
    const detail = sqliteCondition(cause);
    return new PersistenceSqlError({
      operation,
      ...(detail === undefined ? {} : { detail }),
      cause,
    });
  };
