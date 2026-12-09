import {
  createRootRouteWithContext,
  type ErrorComponentProps,
  Link,
  Outlet,
  useRouter,
} from "@tanstack/react-router";
import { Button } from "@ui-sdk/react/button";

import type { AppSession } from "../auth/gate.ts";
import { isChunkLoadError } from "../chunkReloadGuard.ts";
import { AppShell } from "../components/AppShell.tsx";
import { errorMessage } from "../errorMessage.ts";

export interface RouterContext {
  readonly session: AppSession;
}

export const Route = createRootRouteWithContext<RouterContext>()({
  component: RootLayout,
  errorComponent: RootError,
  notFoundComponent: NotFound,
});

function RootLayout() {
  const { session } = Route.useRouteContext();
  if (session.status === "signed-out") return <Outlet />;
  return (
    <AppShell client={session.client}>
      <Outlet />
    </AppShell>
  );
}

function RootError(props: ErrorComponentProps) {
  const router = useRouter();
  // The browser caches a failed chunk import, so only a reload can fetch it again.
  const tryAgain = () =>
    isChunkLoadError(props.error) ? window.location.reload() : router.invalidate();
  return (
    <main className="grid min-h-full place-items-center p-6">
      <div className="flex max-w-sm flex-col gap-4">
        <div role="alert" className="flex flex-col gap-1">
          <h1 className="m-0 text-xl font-semibold">Something went wrong</h1>
          <p className="m-0 text-muted-foreground">{errorMessage(props.error)}</p>
        </div>
        <div className="flex gap-2">
          <Button data-variant="solid" onClick={tryAgain}>
            Try again
          </Button>
          <Button render={<Link to="/" reloadDocument />}>Go to notes</Button>
        </div>
      </div>
    </main>
  );
}

function NotFound() {
  return (
    <main className="grid h-full place-items-center p-6">
      <div className="flex max-w-sm flex-col gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="m-0 text-xl font-semibold">Page not found</h1>
          <p className="m-0 text-muted-foreground">This address doesn't match a page.</p>
        </div>
        <Button className="self-start" render={<Link to="/" />}>
          Go to notes
        </Button>
      </div>
    </main>
  );
}
