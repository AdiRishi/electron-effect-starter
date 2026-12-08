import { useAtom, useAtomValue } from "@effect/atom-react";
import type { AuthClientSession } from "@starter/contracts";
import { createFileRoute } from "@tanstack/react-router";
import { Button } from "@ui-sdk/react/button";
import { Field, FieldDescription, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectItemIndicator,
  SelectTrigger,
  SelectValue,
} from "@ui-sdk/react/select";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { type ReactNode, useState } from "react";

import { requireClient } from "../auth/guards.ts";
import { createSignInLink, revokeSession } from "../auth/http.ts";
import { ConfirmActionDialog } from "../components/ConfirmActionDialog.tsx";
import type { ClientEnvironment } from "../connection/runtime.ts";
import { errorMessage } from "../errorMessage.ts";
import { THEME_PREFERENCES, type ThemePreference, themePreferenceAtom } from "../theme/theme.ts";

export const Route = createFileRoute("/settings")({
  beforeLoad: ({ context }) => requireClient(context.session),
  component: SettingsRoute,
});

const THEME_LABELS: Record<ThemePreference, string> = {
  system: "System",
  light: "Light",
  dark: "Dark",
};

const THEME_ITEMS = THEME_PREFERENCES.map((value) => ({ value, label: THEME_LABELS[value] }));

const dateTimeFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

const formatDateTime = (value: DateTime.Utc) => dateTimeFormat.format(DateTime.toDateUtc(value));

function SettingsSection(props: {
  readonly title: string;
  readonly description?: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-4 border-b border-border py-6 last:border-b-0">
      <div className="flex flex-col gap-1">
        <h2 className="m-0 text-base font-semibold">{props.title}</h2>
        {props.description !== undefined && (
          <p className="m-0 text-muted-foreground">{props.description}</p>
        )}
      </div>
      {props.children}
    </section>
  );
}

function SettingsRoute() {
  const { client } = Route.useRouteContext();
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-2xl px-6 py-4">
        <h1 className="m-0 py-2 text-xl font-semibold">Settings</h1>
        <AppearanceSection />
        <ServerSection client={client} />
        <SignInLinkSection client={client} />
        <SessionsSection client={client} />
      </div>
    </div>
  );
}

function AppearanceSection() {
  const [preference, setPreference] = useAtom(themePreferenceAtom);
  return (
    <SettingsSection title="Appearance">
      <Field>
        <FieldLabel>Theme</FieldLabel>
        <Select
          items={THEME_ITEMS}
          value={preference}
          onValueChange={(value) => {
            if (value !== null) setPreference(value);
          }}
        >
          <SelectTrigger className="w-48">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {THEME_ITEMS.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
                <SelectItemIndicator />
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <FieldDescription>
          System follows your operating system's light or dark mode.
        </FieldDescription>
      </Field>
    </SettingsSection>
  );
}

function ServerSection(props: { readonly client: ClientEnvironment }) {
  const { descriptor, backend } = props.client;
  const details = [
    ["Server", descriptor.label],
    ["Address", backend.httpBaseUrl],
    ["Environment ID", descriptor.environmentId],
    ["Server version", descriptor.serverVersion],
    ["Protocol version", String(descriptor.protocolVersion)],
  ] as const;
  return (
    <SettingsSection title="Server">
      <dl className="m-0 grid grid-cols-[10rem_minmax(0,1fr)] gap-x-4 gap-y-2">
        {details.map(([term, value]) => (
          <div key={term} className="contents">
            <dt className="text-muted-foreground">{term}</dt>
            <dd className="m-0 truncate font-mono">{value}</dd>
          </div>
        ))}
      </dl>
    </SettingsSection>
  );
}

function SignInLinkSection(props: { readonly client: ClientEnvironment }) {
  const [link, setLink] = useState<{
    readonly url: string;
    readonly expiresAt: DateTime.Utc;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const createLink = () =>
    createSignInLink(props.client.backend).then(
      (created) => {
        setLink(created);
        setError(null);
      },
      (cause: unknown) => setError(errorMessage(cause)),
    );

  return (
    <SettingsSection
      title="Browser sign-in"
      description="Create a one-time link that signs a browser in to this server."
    >
      <Button className="self-start" onClick={createLink}>
        Create sign-in link
      </Button>
      {error !== null && (
        <p role="alert" className="m-0 text-destructive">
          {error}
        </p>
      )}
      {link !== null && (
        <Field>
          <FieldLabel>Sign-in link</FieldLabel>
          <Input readOnly data-agent-secret className="w-full font-mono" value={link.url} />
          <FieldDescription>Works once. Expires {formatDateTime(link.expiresAt)}.</FieldDescription>
        </Field>
      )}
    </SettingsSection>
  );
}

function sessionLabel(session: AuthClientSession): string {
  const { client } = session;
  if (client.label !== undefined) return client.label;
  const parts = [client.browser, client.os].filter((part) => part !== undefined);
  return parts.length > 0 ? parts.join(" on ") : `${client.deviceType} device`;
}

function compareSessions(left: AuthClientSession, right: AuthClientSession): number {
  if (left.current !== right.current) return left.current ? -1 : 1;
  return DateTime.toEpochMillis(right.issuedAt) - DateTime.toEpochMillis(left.issuedAt);
}

function SessionsSection(props: { readonly client: ClientEnvironment }) {
  const result = useAtomValue(props.client.authAccessAtom);
  return (
    <SettingsSection
      title="Active sessions"
      description="Windows and browsers signed in to this server."
    >
      {AsyncResult.isFailure(result) ? (
        <p role="alert" className="m-0 text-destructive">
          Sessions could not load. {errorMessage(Cause.squash(result.cause))}
        </p>
      ) : AsyncResult.isSuccess(result) ? (
        <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
          {result.value.clientSessions.toSorted(compareSessions).map((session) => (
            <SessionRow key={session.sessionId} client={props.client} session={session} />
          ))}
        </ul>
      ) : (
        <p role="status" className="m-0 text-muted-foreground">
          Loading sessions...
        </p>
      )}
    </SettingsSection>
  );
}

function SessionRow(props: {
  readonly client: ClientEnvironment;
  readonly session: AuthClientSession;
}) {
  const { session } = props;
  const label = sessionLabel(session);
  const presence = session.connected
    ? "Connected now"
    : session.lastConnectedAt === null
      ? "Never connected"
      : `Last seen ${formatDateTime(session.lastConnectedAt)}`;
  return (
    <li className="flex items-center justify-between gap-4 py-3">
      <div className="flex min-w-0 flex-col">
        <span className="truncate font-medium">
          {label}
          {session.current && <span className="text-muted-foreground"> (this window)</span>}
        </span>
        <span className="text-muted-foreground">
          {session.role === "owner" ? "Owner" : "Client"}, {presence}
        </span>
      </div>
      {!session.current && (
        <ConfirmActionDialog
          triggerLabel={`Revoke ${label}`}
          title={`Revoke ${label}?`}
          description="It is signed out right away and needs a new sign-in link to come back."
          confirmLabel="Sign it out"
          agentConfirm={`Signs ${label} out of this server.`}
          pendingAnnouncement="Revoking session"
          onConfirm={() => revokeSession(props.client.backend, session.sessionId)}
        />
      )}
    </li>
  );
}
