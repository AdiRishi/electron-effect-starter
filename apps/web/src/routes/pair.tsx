import { createFileRoute, redirect } from "@tanstack/react-router";

import { PairingView } from "../components/PairingView.tsx";

export const Route = createFileRoute("/pair")({
  beforeLoad: ({ context }) => {
    if (context.session.status === "signed-in") throw redirect({ to: "/" });
    return { signedOut: context.session };
  },
  component: PairRoute,
});

function PairRoute() {
  const { signedOut } = Route.useRouteContext();
  return (
    <PairingView
      httpBaseUrl={signedOut.httpBaseUrl}
      initialError={signedOut.error}
      // A full load runs the auth gate again with the new session cookie.
      onSignedIn={() => window.location.assign("/")}
    />
  );
}
