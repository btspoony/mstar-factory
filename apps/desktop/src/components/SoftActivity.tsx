import { Text, View, reduceMotion } from "nsh";
import { Button, Collapsible } from "nsh/base";
import type { ForemanActivityEvent } from "../foreman-presentation";

// Adapted from DesignMe Soft reasoning trail's disclosure pattern, pinned at
// commit 4af23ba27e97c8df09dd8acde2e8dd5f71e11771. Factory decision: the
// disclosure lists only the fixture's recorded events (time and summary), never
// inferred progress, cost or thought traces; no events means no disclosure.

export interface SoftActivityProps {
  readonly events: readonly ForemanActivityEvent[];
  readonly open: boolean;
  readonly onToggle: () => void;
}

export function SoftActivity(props: SoftActivityProps) {
  return (
    <>
      {props.events.length === 0 ? null : (
        <Collapsible
          open={props.open}
          reveal={!reduceMotion()}
          class="gap-1"
          content={
            <View testID="activity-events" class="gap-1 border-l border-edge-strong pl-2">
              {props.events.map((event, index) => (
                <View class="flex-row gap-2">
                  <Text class="w-[44px] text-(length:--text-label) text-ink-faint">{event.at}</Text>
                  <Text
                    testID={`activity-event-${index}`}
                    class="flex-1 text-(length:--text-label) text-ink-dim"
                  >
                    {event.summary}
                  </Text>
                </View>
              ))}
            </View>
          }
        >
          <Button
            testID="activity-toggle"
            expanded={props.open}
            onPress={props.onToggle}
            class="min-h-9 flex-row items-center gap-1 self-start rounded-(--radius-sm) px-1 py-1 focus-visible:ring-2 focus-visible:ring-focus"
          >
            <Text class="text-(length:--text-label) text-ink-dim">
              {`${props.open ? "▾" : "▸"} 活动记录 · ${props.events.length}`}
            </Text>
          </Button>
        </Collapsible>
      )}
    </>
  );
}
