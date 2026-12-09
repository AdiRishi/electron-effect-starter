import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  type AlertDialogController,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@ui-sdk/react/alert-dialog";
import { useRef } from "react";

import { errorMessage } from "../errorMessage.ts";

export interface ConfirmActionDialogProps<Payload> {
  /** Connects the `AlertDialogTrigger`s that open the dialog, each with the payload it acts on. */
  readonly controller: AlertDialogController<Payload>;
  /**
   * What the dialog acts on when it opens without a trigger's payload, as an agent opens it.
   * A dialog with one trigger passes the app state that trigger acts on.
   */
  readonly subject?: Payload | null;
  readonly title: (payload: Payload) => string;
  readonly description: string;
  /** Must not repeat the trigger's words, so an agent's press finds the confirming button. */
  readonly confirmLabel: string;
  /** What an agent's step asks the person to approve. */
  readonly agentConfirm: (payload: Payload) => string;
  readonly pendingAnnouncement: string;
  readonly onConfirm: (payload: Payload) => Promise<void>;
  /** The action removes the trigger, so focus moves here once it succeeds. */
  readonly focusAfterConfirm: (payload: Payload) => HTMLElement | null;
}

/**
 * A destructive action behind a confirmation. A failed action keeps the dialog open with its
 * error. The dialog lives apart from its triggers, so it outlasts the row its action removes.
 */
export function ConfirmActionDialog<Payload>(props: ConfirmActionDialogProps<Payload>) {
  const { controller } = props;
  const confirmed = useRef<{ readonly target: Payload } | null>(null);

  return (
    <AlertDialog
      controller={controller}
      pendingAnnouncement={props.pendingAnnouncement}
      onOpenChange={(open) => {
        if (open) confirmed.current = null;
      }}
    >
      <AlertDialogBackdrop />
      <AlertDialogContent<Payload>
        className="flex max-w-md flex-col gap-4"
        // Null returns focus to the trigger that opened the dialog.
        finalFocus={() =>
          confirmed.current === null ? null : props.focusAfterConfirm(confirmed.current.target)
        }
      >
        {({ payload }) => {
          const target = payload ?? props.subject;
          return (
            target !== undefined &&
            target !== null && (
              <>
                <div className="flex flex-col gap-1">
                  <AlertDialogTitle className="m-0 text-base font-semibold">
                    {props.title(target)}
                  </AlertDialogTitle>
                  <AlertDialogDescription className="m-0 text-muted-foreground">
                    {props.description}
                  </AlertDialogDescription>
                </div>
                <AlertDialogClose
                  value="confirm"
                  data-variant="destructive"
                  data-agent-confirm={props.agentConfirm(target)}
                  action={async () => {
                    await props.onConfirm(target);
                    confirmed.current = { target };
                  }}
                  render={(confirmProps, state) => (
                    <div className="flex flex-col gap-4">
                      {state.error !== undefined && (
                        <p role="alert" className="m-0 text-destructive">
                          {errorMessage(state.error)}
                        </p>
                      )}
                      <div className="flex justify-end gap-2">
                        <AlertDialogClose>Cancel</AlertDialogClose>
                        <button {...confirmProps}>{props.confirmLabel}</button>
                      </div>
                    </div>
                  )}
                />
              </>
            )
          );
        }}
      </AlertDialogContent>
    </AlertDialog>
  );
}
