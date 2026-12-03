/**
 * Content-free error logging. Error messages, Postgres `details`/`hint`
 * fields and provider response bodies can echo personal data (a phone
 * number in a unique-violation detail, a client's text in a Twilio error),
 * so logs carry only an operation name, the error's class name, and an
 * allowlisted HTTP status and error code.
 */

/** A failed store or provider call, carrying no message content. */
export class SafeOperationError extends Error {
  constructor(
    readonly operation: string,
    readonly code?: string,
    readonly status?: number,
  ) {
    super(`${operation} failed`);
    this.name = "SafeOperationError";
  }
}

/** Postgres SQLSTATEs (23505), PostgREST codes (PGRST116), Twilio codes (21610). */
const SAFE_CODE = /^[A-Z0-9_]{1,16}$/i;

function safeCode(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isInteger(value)) return String(value);
  return typeof value === "string" && SAFE_CODE.test(value) ? value : undefined;
}

export interface ErrorSummary {
  name: string;
  operation?: string;
  status?: number;
  code?: string;
}

/** What may be logged about any thrown value. */
export function errorSummary(error: unknown): ErrorSummary {
  const summary: ErrorSummary = {
    name: error instanceof Error ? error.name : typeof error,
  };
  if (error && typeof error === "object") {
    const { operation, status, code } = error as {
      operation?: unknown;
      status?: unknown;
      code?: unknown;
    };
    if (error instanceof SafeOperationError && typeof operation === "string") {
      summary.operation = operation;
    }
    if (typeof status === "number" && Number.isInteger(status)) summary.status = status;
    const safe = safeCode(code);
    if (safe) summary.code = safe;
  }
  return summary;
}

/**
 * Wrap a Supabase/PostgREST error (or anything else) for rethrowing: keeps
 * the code, drops the message and details.
 */
export function safeOperationError(operation: string, error: unknown): SafeOperationError {
  const { code, status } = errorSummary(error);
  return new SafeOperationError(operation, code, status);
}
