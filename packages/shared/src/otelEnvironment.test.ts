import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import * as OtelEnvironment from "./otelEnvironment.ts";

const load = (env: Record<string, string>) =>
  OtelEnvironment.load.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))));

const SPEC_OFF =
  "OTEL_SDK_DISABLED is set, so no telemetry is exported, whatever configured it; set STARTER_OTEL_SDK_DISABLED=false to export anyway";
const STARTER_OFF =
  "STARTER_OTEL_SDK_DISABLED is set, so no telemetry is exported, whatever configured it";

describe("OtelEnvironment", () => {
  it.effect.each([
    { name: "spec true", env: { OTEL_SDK_DISABLED: "true" }, disabled: true, warnings: [SPEC_OFF] },
    {
      name: "starter 1",
      env: { STARTER_OTEL_SDK_DISABLED: "1" },
      disabled: true,
      warnings: [STARTER_OFF],
    },
    {
      name: "starter false overrides spec true",
      env: { STARTER_OTEL_SDK_DISABLED: "false", OTEL_SDK_DISABLED: "true" },
      disabled: false,
      warnings: [],
    },
  ])("$name", ({ env, disabled, warnings }) =>
    Effect.gen(function* () {
      const resolved = yield* load(env);
      assert.strictEqual(resolved.disabled, disabled);
      assert.deepStrictEqual(resolved.warnings, warnings);
    }),
  );

  it.effect.each([
    {
      name: "a percent-encoded list",
      env: { OTEL_RESOURCE_ATTRIBUTES: "team=core,message=hello%20world" },
      resourceAttributes: { team: "core", message: "hello world" },
      warnings: [],
    },
  ])("resource attributes: $name", ({ env, resourceAttributes, warnings }) =>
    Effect.gen(function* () {
      const resolved = yield* load(env);
      assert.deepStrictEqual(resolved.resourceAttributes, resourceAttributes);
      assert.deepStrictEqual(resolved.warnings, warnings);
    }),
  );

  describe("endpoints", () => {
    const urlOf = (signal: OtelEnvironment.OtelSignal) =>
      OtelEnvironment.OtelSignal.$match(signal, {
        Export: ({ url }) => url,
        Off: () => "Off",
        Unset: () => "Unset",
      });
    it.effect.each([
      {
        name: "no variables leave traces unset",
        env: {},
        traces: "Unset",
        warnings: [],
      },
      {
        name: "generic endpoint appends the traces path, keeping the query",
        env: { OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318/base?api_key=secret" },
        traces: "https://collector:4318/base/v1/traces?api_key=secret",
        warnings: [],
      },
      {
        name: "a per-signal endpoint beats the generic one",
        env: {
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://tempo:4318/custom",
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318/base",
        },
        traces: "https://tempo:4318/custom",
        warnings: [],
      },
      {
        name: "the kill switch wins outright over a valid endpoint",
        env: {
          STARTER_OTEL_SDK_DISABLED: "true",
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318/base",
        },
        traces: "Unset",
        warnings: [STARTER_OFF],
      },
      {
        name: "an exporter of none turns traces off",
        env: {
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318",
          OTEL_TRACES_EXPORTER: "none",
        },
        traces: "Off",
        warnings: [],
      },
      {
        name: "an endpoint that is not a URL turns traces off with a warning",
        env: { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "collector:4318" },
        traces: "Off",
        warnings: [
          "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT is not an http or https URL, so the signals it configures are not exported",
        ],
      },
    ])("$name", ({ env, traces, warnings }) =>
      Effect.gen(function* () {
        const resolved = yield* load(env);
        assert.strictEqual(urlOf(resolved.traces), traces);
        assert.deepStrictEqual(resolved.warnings, warnings);
      }),
    );

    it.effect("a per-signal protocol and headers beat the generic ones", () =>
      Effect.gen(function* () {
        const resolved = yield* load({
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318",
          OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
          OTEL_EXPORTER_OTLP_HEADERS: "api-key=shared",
          OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/protobuf",
          OTEL_EXPORTER_OTLP_TRACES_HEADERS: "api-key=traces%20only",
        });
        assert.deepStrictEqual(
          resolved.traces,
          OtelEnvironment.OtelSignal.Export({
            url: "https://collector:4318/v1/traces",
            protocol: "http/protobuf",
            headers: { "api-key": "traces only" },
          }),
        );
        assert.deepStrictEqual(resolved.warnings, []);
      }),
    );
  });

  describe("resolveTracesEndpoint", () => {
    const starterExport = {
      protocol: "http/json",
      headers: { "x-key": "starter" },
      exportIntervalMs: 5_000,
    } as const;
    const withTraces = (traces: OtelEnvironment.OtelSignal, disabled = false) => ({
      ...OtelEnvironment.none,
      disabled,
      traces,
    });
    it.each([
      {
        name: "STARTER_OTLP_TRACES_URL wins over a signal the OTEL variables turned off",
        otel: withTraces(OtelEnvironment.OtelSignal.Off()),
        starterUrl: "http://starter:4318/v1/traces",
        expected: { url: "http://starter:4318/v1/traces", export: starterExport },
      },
      {
        name: "an OTEL endpoint brings its headers and protocol",
        otel: withTraces(
          OtelEnvironment.OtelSignal.Export({
            url: "http://otel:4318/v1/traces",
            protocol: "http/protobuf",
            headers: { "x-key": "otel" },
          }),
        ),
        starterUrl: " ",
        expected: {
          url: "http://otel:4318/v1/traces",
          export: {
            protocol: "http/protobuf" as const,
            headers: { "x-key": "otel" },
            exportIntervalMs: 5_000,
          },
        },
      },
      {
        name: "no endpoint anywhere exports nothing",
        otel: withTraces(OtelEnvironment.OtelSignal.Unset()),
        starterUrl: undefined,
        expected: undefined,
      },
      {
        name: "the kill switch also stops STARTER_OTLP_TRACES_URL",
        otel: withTraces(OtelEnvironment.OtelSignal.Unset(), true),
        starterUrl: "http://starter:4318/v1/traces",
        expected: undefined,
      },
    ])("$name", ({ otel, starterUrl, expected }) => {
      assert.deepStrictEqual(
        OtelEnvironment.resolveTracesEndpoint(otel, { url: starterUrl, export: starterExport }),
        expected,
      );
    });
  });
});
