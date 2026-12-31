import type { FactoryId } from "./domain/index.ts";

export * from "./domain/index.ts";
export { openLeaseDb, type LeaseDb } from "./workspace/lease.ts";
export * from "./workspace/factory-registry.ts";
export * from "./workspace/foreman-archive.ts";

/** Trusted factory tenancy shape kept for `@mstar-factory/hub` episode service types. */
export interface FactoryRuntimeContext {
  readonly factoryId: FactoryId;
  readonly factoryDir: string;
}

/** Alarm projection types kept for `@mstar-factory/hub` timeline projections. */
export type AlarmType = "ESCALATE_ALARM";
export type AlarmCode = "HUMAN_ACTION_REQUIRED" | "CARRIER_UNAVAILABLE" | "PENDING_TOOL_CALL";
export type AlarmState = "open" | "acknowledged";
export type CallerReasonCode =
  | "ACTION_REQUIRED"
  | "CLARIFICATION_REQUIRED"
  | "REVIEW_REQUIRED"
  | "BLOCKED"
  | "OTHER";
export type SystemReasonCode = "CARRIER_UNAVAILABLE" | "RECONCILIATION_REQUIRED";
export type ReasonCode = CallerReasonCode | SystemReasonCode;

export interface AlarmProjection {
  readonly alarmId: string;
  readonly factoryId: FactoryId;
  readonly type: AlarmType;
  readonly code: AlarmCode;
  readonly reasonCode: ReasonCode;
  readonly message: string;
  readonly state: AlarmState;
  readonly occurrenceId: string;
  readonly intentId: string | null;
  readonly createdAt: string;
  readonly acknowledgedAt: string | null;
  readonly acknowledgedBy: string | null;
}
