# Observability

The server and the desktop main process each record every span to a local NDJSON trace file. Both can also send their spans to an OTLP/HTTP endpoint. Export is off until you configure an endpoint.

## Trace files

| Process              | File                                    |
| -------------------- | --------------------------------------- |
| Server               | `<state dir>/logs/server.trace.ndjson`  |
| Desktop main process | `<state dir>/logs/desktop.trace.ndjson` |

The state directory is `<home>/userdata`. The home is `--base-dir`, then `STARTER_HOME`, then `~/.electron-effect-starter`. When the app runs against a Vite dev server and no home is set, the state directory is `<home>/dev` instead.

- `pnpm dev` and `pnpm dev:server` inside a git worktree set the home to `<worktree>/.data`, so the server writes `<worktree>/.data/userdata/logs/server.trace.ndjson`.
- The desktop app passes its own state directory to the server it starts, so both trace files sit in the same `logs` directory.
- `STARTER_TRACE_FILE` moves the server trace file. The desktop trace file has no override.

Each process buffers records and appends them once per batch window, or sooner when 256 records are waiting. When a write would take the file past its size limit, the file is renamed to `.1`, older files move up one number, and the file past the limit on file count is deleted. If the writer falls behind by more than the larger of the size limit and 4 MiB, it drops new records and logs a warning until it catches up. It also drops any single record larger than the size limit.

| Setting            | Server default                           | Desktop |
| ------------------ | ---------------------------------------- | ------- |
| Size limit         | 10 MiB, `STARTER_TRACE_MAX_BYTES`        | 10 MiB  |
| Rotated files kept | 10, `STARTER_TRACE_MAX_FILES`            | 10      |
| Batch window       | 1000 ms, `STARTER_TRACE_BATCH_WINDOW_MS` | 1000 ms |

The desktop also appends its buffered records synchronously when the process exits.

## Record format

Each line is one finished span:

```json
{
  "type": "effect-span",
  "name": "ws.rpc.notes.create",
  "traceId": "a9a65fa838c99b87b9095b8b4b5cc545",
  "spanId": "5929968facfbed4d",
  "sampled": true,
  "kind": "internal",
  "startTimeUnixNano": "1796791062620838703",
  "endTimeUnixNano": "1796791062621606251",
  "durationMs": 0.767548,
  "attributes": {
    "rpc.transport": "websocket",
    "rpc.system": "effect-rpc",
    "rpc.method": "notes.create",
    "rpc.aggregate": "notes"
  },
  "events": [],
  "links": [
    {
      "traceId": "050fd8907c6827be5afdf427b4feaa43",
      "spanId": "eb3851f7a7717656",
      "attributes": {}
    }
  ],
  "exit": { "_tag": "Success" }
}
```

- `parentSpanId` is present only on child spans.
- `kind` is `internal`, `server`, `client`, `producer` or `consumer`.
- `startTimeUnixNano` and `endTimeUnixNano` are strings, because the values do not fit in a JSON number.
- `exit._tag` is `Success`, `Failure` or `Interrupted`. A failure or interruption also has `cause`, the pretty-printed Effect cause.
- `events` holds `{ name, timeUnixNano, attributes }`. A message logged with `Effect.log*` inside a span becomes an event on that span, with `effect.logLevel` among its attributes.
- String attribute values longer than 500 characters are cut and end in `…[truncated]`. `db.query.text` is cut at 200 characters.

### What the server records

- Every HTTP request is a `server` span named for its method, such as `GET` or `POST`. It is a root span unless the request carries a W3C `traceparent` header. It has `url.path`, `url.query`, `http.route` and `http.response.status_code`. Request and response headers are not recorded.
- Every WebSocket RPC request or stream is a root span named `ws.rpc.<method>`, such as `ws.rpc.notes.list`. It links to the `GET` span of the `/ws` connection that carried it, and has the attributes in the example above. The payload is not recorded. A call rejected for a missing scope ends with `Failure`. A stream that the client cancels ends with `Interrupted`.
- Services wrapped in `Effect.fn("Service.operation")` and SQLite statements appear as child spans.

### Sampling

With the default trace level and timing, the server file keeps only some fast routine spans. A SQLite span, or a span that has the attributes from `routineSpan` in `@starter/shared/observability`, is written only when its span ID ends in `00` (about 1 in 256), if it succeeded in under 10 ms with no events. Slow, failed and logged routine spans are always written. Set `STARTER_TRACE_MIN_LEVEL=Debug` or `STARTER_TRACE_TIMING_ENABLED=false` to keep every span. OTLP export and the desktop file are not sampled.

### Redaction

- The values of the `wsTicket` and `token` URL parameters and of a `Bearer` token become `<redacted>` anywhere in a trace file record. The server log uses the same list, which is in `packages/shared/src/credentialRedaction.ts`. Spans sent over OTLP get the same redaction in their URL attributes, logged messages, logged causes and failures.
- On HTTP spans, the values of these query parameters become `REDACTED`: `token`, `pairingUrl`, `code`, `state`, `access_token`, `api_key`, `apikey` and `key`, plus Effect's defaults for signed cloud storage URLs.
- Pairing tokens travel in request bodies and session tokens in the `authorization` header or a cookie. Spans record neither bodies nor headers.

## Export to an OTLP collector

To send traces to a local Grafana stack, start the collector and run the app from the same shell:

```sh
docker run --rm -p 3000:3000 -p 4318:4318 grafana/otel-lgtm
STARTER_OTLP_TRACES_URL=http://localhost:4318/v1/traces pnpm dev
```

Open `http://localhost:3000` and look for the `electron-effect-starter-server` service. The desktop main process reports as `electron-effect-starter-desktop`. The desktop's server inherits its environment, so `pnpm dev:desktop` with the same variable exports from both processes. A packaged app started from the dock or a launcher does not see variables set in a shell.

The local trace files keep recording while export is on.

### Variables

| Variable                                                            | Effect                                                                                                                                          |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `STARTER_OTLP_TRACES_URL`                                           | Full trace endpoint URL, including `/v1/traces`. It wins over every `OTEL_EXPORTER_OTLP_*` variable and over `OTEL_TRACES_EXPORTER=none`.       |
| `STARTER_OTLP_PROTOCOL`                                             | `http/json` (default) or `http/protobuf`. Applies only to `STARTER_OTLP_TRACES_URL`.                                                            |
| `STARTER_OTLP_HEADERS`                                              | Comma-separated `key=value` pairs with percent-encoded values, such as `authorization=Bearer%20abc`. Applies only to `STARTER_OTLP_TRACES_URL`. |
| `STARTER_OTLP_EXPORT_INTERVAL_MS`                                   | Time between export batches. Default 10000. Applies to every endpoint.                                                                          |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`                                | Trace endpoint, used as given.                                                                                                                  |
| `OTEL_EXPORTER_OTLP_ENDPOINT`                                       | Base URL. The exporter appends `/v1/traces` to its path and keeps its query.                                                                    |
| `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL`, `OTEL_EXPORTER_OTLP_PROTOCOL` | `http/protobuf` (default) or `http/json`.                                                                                                       |
| `OTEL_EXPORTER_OTLP_TRACES_HEADERS`, `OTEL_EXPORTER_OTLP_HEADERS`   | Headers in the `STARTER_OTLP_HEADERS` format.                                                                                                   |
| `OTEL_TRACES_EXPORTER`                                              | `none` turns off export configured by `OTEL_EXPORTER_OTLP_*`.                                                                                   |
| `OTEL_RESOURCE_ATTRIBUTES`                                          | Extra resource attributes, such as `deployment.environment.name=staging`.                                                                       |
| `OTEL_SDK_DISABLED`                                                 | `true` stops all export. Only the string `true` counts.                                                                                         |
| `STARTER_OTEL_SDK_DISABLED`                                         | Outranks `OTEL_SDK_DISABLED`. Accepts `true`, `yes`, `on`, `1`, `y` and their opposites.                                                        |

A `TRACES_` variable wins over its generic form. The service name is fixed, so `OTEL_SERVICE_NAME` has no effect. An invalid `OTEL_*` URL, protocol or header list turns off the export it configures and logs a warning at startup. An invalid `STARTER_OTLP_PROTOCOL`, `STARTER_OTLP_HEADERS` or `STARTER_OTLP_EXPORT_INTERVAL_MS` is a configuration error, and the process does not start. Both the server and the desktop read these variables.

### Server trace variables

| Variable                        | Default                                | Effect                                                                            |
| ------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------- |
| `STARTER_TRACE_FILE`            | `<state dir>/logs/server.trace.ndjson` | Path of the server trace file.                                                    |
| `STARTER_TRACE_MAX_BYTES`       | 10485760                               | Size at which the file rotates.                                                   |
| `STARTER_TRACE_MAX_FILES`       | 10                                     | Rotated files kept.                                                               |
| `STARTER_TRACE_BATCH_WINDOW_MS` | 1000                                   | Longest wait before buffered records are written.                                 |
| `STARTER_TRACE_MIN_LEVEL`       | `Info`                                 | Spans below this level are not recorded or exported.                              |
| `STARTER_TRACE_TIMING_ENABLED`  | `true`                                 | `false` records every span with zero start and end times, and turns off sampling. |
