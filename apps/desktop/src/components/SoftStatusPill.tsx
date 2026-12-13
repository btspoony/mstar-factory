import { Text, View } from "nsh";
import type { ForemanStatus } from "../foreman-presentation";

// Adapted from DesignMe Soft status pill, pinned at commit
// 4af23ba27e97c8df09dd8acde2e8dd5f71e11771 (components/status-pill.md).
// Factory decision: the six agent states collapse to roster/conversation
// states; the mark is decorative and the fixture's status text is authoritative.
// Motion and the shimmer are not reproduced, so reduced motion needs no branch.

const MARK: Record<ForemanStatus, string> = {
  waiting: "●",
  working: "◌",
  sleeping: "◌",
  stale: "◷",
  unavailable: "×",
};

const TONE: Record<ForemanStatus, string> = {
  waiting: "text-warn",
  working: "text-positive",
  sleeping: "text-ink-faint",
  stale: "text-warn",
  unavailable: "text-danger",
};

export interface SoftStatusPillProps {
  readonly status: ForemanStatus;
  readonly label: string;
  readonly testID?: string;
}

export function SoftStatusPill(props: SoftStatusPillProps) {
  return (
    <View
      testID={props.testID}
      class={`flex-row items-center gap-1 self-start rounded-(--radius-full) border border-edge bg-surface-raised px-2 py-1 ${TONE[props.status]}`}
    >
      <Text accessibilityElementsHidden class="text-(length:--text-label)">
        {MARK[props.status]}
      </Text>
      <Text class="text-(length:--text-label) font-semibold">{props.label}</Text>
    </View>
  );
}
