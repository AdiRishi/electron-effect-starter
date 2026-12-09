import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as YAML from "yaml";

export type UpdateManifestScalar = string | number | boolean;

const UpdateManifestFile = Schema.Struct({
  url: Schema.String,
  sha512: Schema.String,
  size: Schema.Number,
});
export type UpdateManifestFile = typeof UpdateManifestFile.Type;

const UpdateManifestDocument = Schema.Struct({
  version: Schema.String,
  releaseDate: Schema.String,
  files: Schema.NonEmptyArray(UpdateManifestFile),
});

export interface UpdateManifest {
  readonly version: string;
  readonly releaseDate: string;
  readonly files: ReadonlyArray<UpdateManifestFile>;
  readonly extras: Readonly<Record<string, UpdateManifestScalar>>;
}

export class UpdateManifestError extends Schema.TaggedError<
  UpdateManifestError,
  { readonly brand: unique symbol }
>()("UpdateManifestError", {
  platformLabel: Schema.String,
  operation: Schema.Literals(["parse", "merge"]),
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Cannot ${this.operation} ${this.platformLabel} update manifests: ${this.detail}`;
  }
}

// electron-updater reads `files`; the single-file `path`/`sha512` fields predate it and would
// point at one architecture after a merge.
const KNOWN_KEYS = new Set(["version", "releaseDate", "files", "path", "sha512"]);

const decodeDocument = Schema.decodeUnknownEffect(UpdateManifestDocument);

const isScalar = (value: unknown): value is UpdateManifestScalar =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean";

export const parseUpdateManifest = Effect.fn("updateManifest.parse")(function* (
  raw: string,
  sourcePath: string,
  platformLabel: string,
) {
  const fail = (detail: string, cause?: unknown) =>
    new UpdateManifestError({
      platformLabel,
      operation: "parse",
      detail: `${sourcePath}: ${detail}`,
      cause,
    });

  const parsed: unknown = yield* Effect.try({
    try: () => YAML.parse(raw),
    catch: (cause) => fail("invalid YAML.", cause),
  });
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return yield* fail("expected a mapping at the top level.");
  }

  const document = yield* decodeDocument(parsed).pipe(
    Effect.mapError((cause) => fail(cause.message, cause)),
  );

  const extras: Record<string, UpdateManifestScalar> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (KNOWN_KEYS.has(key)) continue;
    if (!isScalar(value)) {
      return yield* fail(`unsupported non-scalar field '${key}'.`);
    }
    extras[key] = value;
  }

  return {
    version: document.version,
    releaseDate: document.releaseDate,
    files: document.files,
    extras,
  } satisfies UpdateManifest;
});

export const mergeUpdateManifests = Effect.fn("updateManifest.merge")(function* (
  primary: UpdateManifest,
  secondary: UpdateManifest,
  platformLabel: string,
) {
  const fail = (detail: string) =>
    new UpdateManifestError({ platformLabel, operation: "merge", detail });

  if (primary.version !== secondary.version) {
    return yield* fail(`different versions (${primary.version} vs ${secondary.version}).`);
  }

  const filesByUrl = new Map<string, UpdateManifestFile>();
  for (const file of [...primary.files, ...secondary.files]) {
    const existing = filesByUrl.get(file.url);
    if (existing && (existing.sha512 !== file.sha512 || existing.size !== file.size)) {
      return yield* fail(`conflicting file entry for ${file.url}.`);
    }
    filesByUrl.set(file.url, file);
  }

  const extras: Record<string, UpdateManifestScalar> = { ...primary.extras };
  for (const [key, value] of Object.entries(secondary.extras)) {
    const existing = extras[key];
    if (existing !== undefined && existing !== value) {
      return yield* fail(`conflicting '${key}' values ('${existing}' vs '${value}').`);
    }
    extras[key] = value;
  }

  return {
    version: primary.version,
    releaseDate:
      primary.releaseDate >= secondary.releaseDate ? primary.releaseDate : secondary.releaseDate,
    files: [...filesByUrl.values()],
    extras,
  } satisfies UpdateManifest;
});

export function serializeUpdateManifest(manifest: UpdateManifest): string {
  const extras = Object.fromEntries(
    Object.keys(manifest.extras)
      .toSorted()
      .map((key) => [key, manifest.extras[key]]),
  );
  return YAML.stringify(
    {
      version: manifest.version,
      files: manifest.files.map(({ url, sha512, size }) => ({ url, sha512, size })),
      ...extras,
      releaseDate: manifest.releaseDate,
    },
    // Quoting every string keeps versions like `1.10` and dates from being read back as numbers
    // or timestamps by electron-updater's YAML 1.1 parser.
    { defaultStringType: "QUOTE_SINGLE", defaultKeyType: "PLAIN", lineWidth: 0 },
  );
}
