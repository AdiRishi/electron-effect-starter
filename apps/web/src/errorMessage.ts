import { describeTransportError } from "@starter/client-runtime/errors";

export function errorMessage(error: unknown): string {
  const transport = describeTransportError(error);
  if (transport !== null) return transport;
  if (error instanceof Error && error.message !== "") return error.message;
  return "Something went wrong. Try again.";
}
