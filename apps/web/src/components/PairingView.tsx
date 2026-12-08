import { Button } from "@ui-sdk/react/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import { type FormEvent, useState } from "react";

import { exchangePairingToken } from "../auth/http.ts";
import { errorMessage } from "../errorMessage.ts";

export interface PairingViewProps {
  readonly httpBaseUrl: string;
  /** Why the sign-in link this page was opened with failed, if it did. */
  readonly initialError: string | null;
  readonly onSignedIn: () => void;
}

export function PairingView(props: PairingViewProps) {
  const [token, setToken] = useState("");
  const [serverError, setServerError] = useState(props.initialError);
  const [signingIn, setSigningIn] = useState(false);

  const signIn = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSigningIn(true);
    const error = await exchangePairingToken(props.httpBaseUrl, token.trim()).then(
      () => null,
      (cause: unknown) => errorMessage(cause),
    );
    setSigningIn(false);
    setServerError(error);
    if (error === null) props.onSignedIn();
  };

  return (
    <main className="grid min-h-full place-items-center p-6">
      <form className="flex w-full max-w-sm flex-col gap-5" onSubmit={signIn}>
        <div className="flex flex-col gap-1">
          <h1 className="m-0 text-xl font-semibold">Sign in</h1>
          <p className="m-0 text-muted-foreground">
            Open a sign-in link from the desktop app, or paste its pairing token here.
          </p>
        </div>
        <Field {...(serverError === null ? {} : { invalid: true })}>
          <FieldLabel>Pairing token</FieldLabel>
          <Input
            required
            pattern=".*\S.*"
            autoComplete="one-time-code"
            spellCheck={false}
            className="w-full font-mono"
            value={token}
            onValueChange={(value) => {
              setToken(value);
              setServerError(null);
            }}
          />
          <FieldDescription>
            Each token works once and expires after a few minutes.
          </FieldDescription>
          {serverError === null ? (
            <FieldError>Enter the pairing token.</FieldError>
          ) : (
            <FieldError match>{serverError}</FieldError>
          )}
        </Field>
        <Button
          type="submit"
          data-variant="solid"
          disabled={signingIn}
          focusableWhenDisabled
          className="self-start"
        >
          Sign in
        </Button>
      </form>
    </main>
  );
}
