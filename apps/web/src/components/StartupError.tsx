import { Button } from "@ui-sdk/react/button";

export function StartupError(props: { readonly message: string }) {
  return (
    <main className="grid min-h-full place-items-center p-6">
      <div className="flex max-w-sm flex-col gap-4">
        <div role="alert" className="flex flex-col gap-1">
          <h1 className="m-0 text-xl font-semibold">Can't reach the server</h1>
          <p className="m-0 text-muted-foreground">{props.message}</p>
        </div>
        <Button
          className="self-start"
          data-variant="solid"
          onClick={() => window.location.reload()}
        >
          Try again
        </Button>
      </div>
    </main>
  );
}
