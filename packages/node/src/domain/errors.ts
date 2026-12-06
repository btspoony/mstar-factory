export type DomainErrorCode =
  | "INVALID_TRANSITION"
  | "TAKEOVER_GUARD"
  | "SLEEP_PRECONDITION"
  | "INTENT_INVALID"
  | "INTENT_IDEMPOTENCY_CONFLICT"
  | "DEADLINE_EXPIRED"
  | "CLAIM_LOST"
  | "ALARM_INVALID"
  | "ALARM_IDENTITY_CONFLICT"
  | "CHARTER_INVALID"
  | "LEASE_REFUSED"
  | "LANDING_FAILED"
  | "PORT_FAILURE"
  | "FACTORY_ROOT_UNSAFE"
  | "FACTORY_NOTEPAD_OPEN_FAILED"
  | "FACTORY_NOTEPAD_UNAVAILABLE"
  | "FACTORY_REGISTRY_UNAVAILABLE"
  | "NOT_FOUND";

export interface DomainError {
  readonly code: DomainErrorCode;
  readonly message: string;
  readonly details: Readonly<Record<string, unknown>>;
}

export type Result<T, E = DomainError> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}

export function err(
  code: DomainErrorCode,
  message: string,
  details: Record<string, unknown> = {},
): Result<never> {
  return { ok: false, error: { code, message, details } };
}
