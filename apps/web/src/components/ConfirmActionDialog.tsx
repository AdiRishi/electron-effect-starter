import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@ui-sdk/react/alert-dialog";
import { useState } from "react";

import { errorMessage } from "../errorMessage.ts";

export interface ConfirmActionDialogProps {
  readonly triggerLabel: string;
  readonly title: string;
  readonly description: string;
  /** Must not repeat the trigger's words, so an agent's press finds the confirming button. */
  readonly confirmLabel: string;
  /** What an agent's step asks the person to approve. */
  readonly agentConfirm: string;
  readonly pendingAnnouncement: string;
  readonly onConfirm: () => Promise<void>;
}

/** A destructive action behind a confirmation. A failed action keeps the dialog open with its error. */
export function ConfirmActionDialog(props: ConfirmActionDialogProps) {
  const [error, setError] = useState<string | null>(null);

  const confirm = () =>
    props.onConfirm().catch((cause: unknown) => {
      setError(errorMessage(cause));
      throw cause;
    });

  return (
    <AlertDialog
      pendingAnnouncement={props.pendingAnnouncement}
      onOpenChange={(open) => {
        if (open) setError(null);
      }}
    >
      <AlertDialogTrigger data-variant="destructive">{props.triggerLabel}</AlertDialogTrigger>
      <AlertDialogBackdrop />
      <AlertDialogContent className="flex max-w-md flex-col gap-4">
        <div className="flex flex-col gap-1">
          <AlertDialogTitle className="m-0 text-base font-semibold">{props.title}</AlertDialogTitle>
          <AlertDialogDescription className="m-0 text-muted-foreground">
            {props.description}
          </AlertDialogDescription>
        </div>
        {error !== null && (
          <p role="alert" className="m-0 text-destructive">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <AlertDialogClose>Cancel</AlertDialogClose>
          <AlertDialogClose
            value="confirm"
            data-variant="destructive"
            data-agent-confirm={props.agentConfirm}
            action={confirm}
          >
            {props.confirmLabel}
          </AlertDialogClose>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
