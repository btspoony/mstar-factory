import { Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import {
  attentionFactories,
  displayName,
  needsAttention,
  sessionOf,
  type ForemanFactory,
  type ForemanState,
} from "../foreman-presentation";
import { SoftStatusPill } from "./SoftStatusPill";

// Adapted from DesignMe Soft approval queue, pinned at commit
// 4af23ba27e97c8df09dd8acde2e8dd5f71e11771 (components/approval-queue.md).
// Factory decision: one roster/attention list instead of run groups; it keeps
// the person-facing count, explicit current row, per-row draft marker and
// textual status, and it drops cost, permission and progress implications.

export interface SoftAttentionQueueProps {
  readonly state: ForemanState;
  readonly filtered: boolean;
  readonly onToggleFilter: () => void;
  readonly onSelectFactory: (factoryId: string) => void;
}

export function SoftAttentionQueue(props: SoftAttentionQueueProps) {
  return (
    <View class="flex-1 flex-col">
      <View class="gap-1 px-2 pb-1 pt-2">
        <Button
          testID="attention-filter"
          accessibilityLabel="待我处理"
          selected={props.filtered}
          onPress={props.onToggleFilter}
          class="min-h-9 flex-row items-center justify-between rounded-(--radius-sm) px-2 py-1 focus-visible:ring-2 focus-visible:ring-focus selected:bg-bubble"
        >
          <Text class="text-(length:--text-copy) text-ink">待我处理</Text>
          <View class="rounded-(--radius-full) bg-bubble px-2">
            <Text testID="attention-count" class="text-(length:--text-label) font-semibold text-warn">
              {attentionFactories(props.state).length}
            </Text>
          </View>
        </Button>
        <Text testID="attention-scope" class="px-2 text-(length:--text-label) text-ink-faint">
          {props.filtered
            ? `需要你决定 · ${attentionFactories(props.state).length}`
            : `全部工厂 · ${props.state.factories.length}`}
        </Text>
      </View>
      <Scroll class="flex-1" contentClass="gap-1 px-2 pb-2">
        {Rows(props)}
      </Scroll>
    </View>
  );
}

function Rows(props: SoftAttentionQueueProps) {
  const attention = attentionFactories(props.state);
  const rows = props.filtered ? attention : props.state.factories;
  if (rows.length === 0) {
    return (
      <Text testID="attention-empty" class="px-2 py-2 text-(length:--text-label) text-ink-faint">
        暂时没有待处理事项。
      </Text>
    );
  }
  return rows.map((factory) => (
    <FactoryRow
      factory={factory}
      label={displayName(factory, props.state.factories)}
      selected={factory.factoryId === props.state.selectedFactoryId}
      draft={sessionOf(props.state, factory.factoryId).messageDraft.trim() !== ""}
      attention={needsAttention(props.state, factory.factoryId)}
      onSelect={props.onSelectFactory}
    />
  ));
}

interface FactoryRowProps {
  readonly factory: ForemanFactory;
  readonly label: string;
  readonly selected: boolean;
  readonly draft: boolean;
  readonly attention: boolean;
  readonly onSelect: (factoryId: string) => void;
}

function FactoryRow(props: FactoryRowProps) {
  return (
    <Button
      testID={`factory-row-${props.factory.factoryId}`}
      accessibilityLabel={`${props.label}，${props.factory.statusText}${
        props.draft ? "，有草稿" : ""
      }${props.attention ? "，待处理" : ""}`}
      selected={props.selected}
      onPress={() => props.onSelect(props.factory.factoryId)}
      class="min-h-11 flex-row items-center gap-2 rounded-(--radius-md) px-2 py-2 focus-visible:ring-2 focus-visible:ring-focus selected:bg-bubble"
    >
      <View class="flex-1 gap-1">
        <Text
          class={`text-(length:--text-copy) font-semibold ${
            props.selected ? "text-ink" : "text-ink-dim"
          }`}
        >
          {props.label}
        </Text>
        <View class="flex-row items-center gap-1">
          <SoftStatusPill
            status={props.factory.status}
            label={props.factory.statusText}
            testID={`factory-status-${props.factory.factoryId}`}
          />
          {props.draft ? (
            <Text class="text-(length:--text-label) text-ink-faint">· 草稿</Text>
          ) : null}
        </View>
      </View>
      {props.attention ? (
        <Text class="text-(length:--text-label) font-semibold text-warn">待处理</Text>
      ) : null}
    </Button>
  );
}
