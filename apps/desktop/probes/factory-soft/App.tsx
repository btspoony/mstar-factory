import { mount, Scroll, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh/base";
import { FactoryScene } from "../../src/components/FactoryScene";
import { SoftActivity } from "../../src/components/SoftActivity";
import { SoftAttentionQueue } from "../../src/components/SoftAttentionQueue";
import { SoftComposer } from "../../src/components/SoftComposer";
import { SoftDecisionPrompt } from "../../src/components/SoftDecisionPrompt";
import { SoftStatusPill } from "../../src/components/SoftStatusPill";
import {
  displayName,
  factoryById,
  readOnlyReason,
  sessionOf,
} from "../../src/foreman-presentation";
import { createProbeStore, SCENARIOS } from "./fixtures";

// Isolated deterministic native preview for Factory Soft (r2, 720 x 560).
// Fixture-only: no live backend, no production state, and production App.tsx
// never imports this module. Launch with:
//   cd apps/desktop/probes/factory-soft && nsh run App.tsx
// Navigation: the roster's 待我处理 filter narrows the queue; a row selects a
// factory and keeps its separate message and decision drafts; a decision needs
// an explicit choice plus 确认并回复; the 回执 controls below simulate the only
// backend event this probe has; the 场景 controls swap deterministic fixtures.

const probe = createProbeStore();

// The component body runs once: every derived value is read inside JSX through
// these accessors, so a store change updates the bound nodes.
const state = () => probe.state();
const selected = () => {
  const current = state();
  return factoryById(current, current.selectedFactoryId);
};
const label = () => {
  const factory = selected();
  return factory === null ? null : displayName(factory, state().factories);
};
const session = () => {
  const factory = selected();
  return factory === null ? null : sessionOf(state(), factory.factoryId);
};
const activityOpen = () => {
  const factory = selected();
  return factory === null ? false : probe.activityOpen()[factory.factoryId] === true;
};

function Probe() {
  return (
    <View testID="factory-soft" class="h-full flex-col bg-surface font-sans">
      <View class="flex-1 flex-row">
        <View class="w-[208px] flex-col border-r border-edge bg-surface-raised">
          <View class="h-[82px] overflow-hidden">
            <FactoryScene stage={2} lit={false} />
          </View>
          <SoftAttentionQueue
            state={state()}
            filtered={probe.filtered()}
            onToggleFilter={() => probe.toggleAttention()}
            onSelectFactory={(factoryId) => probe.select(factoryId)}
          />
        </View>

        <View class="flex-1 flex-col">
          <View class="flex-row items-center gap-2 border-b border-edge px-3 py-2">
            <View class="flex-1 gap-0.5">
              <Text
                testID="conversation-title"
                role="header"
                class="text-(length:--text-heading) font-semibold text-ink"
              >
                {selected() === null ? "Factory Soft" : (label() ?? selected()?.name ?? "")}
              </Text>
              <Text class="text-(length:--text-label) text-ink-faint">
                {selected() === null
                  ? "确定性的本地预览"
                  : `Foreman · ${selected()?.updatedAt ?? ""} 更新`}
              </Text>
            </View>
            {selected() === null ? null : (
              <SoftStatusPill
                status={selected()!.status}
                label={selected()!.statusText}
                testID="conversation-status"
              />
            )}
          </View>

          <Scroll class="flex-1" contentClass="gap-3 px-4 py-3">
            {selected() === null || session() === null ? (
              <Text testID="workspace-empty" class="py-4 text-(length:--text-copy) text-ink-faint">
                还没有工厂。这里只预览本地示例。
              </Text>
            ) : (
              <>
                <View class="self-end rounded-(--radius-md) bg-bubble px-3 py-2">
                  <Text testID="conversation-prompt" class="text-(length:--text-copy) text-ink">
                    {selected()!.prompt}
                  </Text>
                </View>
                <View class="gap-1">
                  <Text class="text-(length:--text-label) font-semibold text-ink-dim">
                    {`Foreman · ${selected()!.updatedAt}`}
                  </Text>
                  <Text testID="conversation-reply" class="text-(length:--text-copy) text-ink">
                    {selected()!.reply}
                  </Text>
                </View>
                {session()!.sentMessages.map((text, index) => (
                  <View class="self-end rounded-(--radius-md) bg-bubble px-3 py-2">
                    <Text
                      testID={`sent-message-${index}`}
                      class="text-(length:--text-copy) text-ink"
                    >
                      {text}
                    </Text>
                  </View>
                ))}
                {selected()!.decision === null ? null : (
                  <SoftDecisionPrompt
                    state={state()}
                    factory={selected()!}
                    onSelectOption={(optionId) => probe.selectOption(optionId)}
                    onAcknowledge={() => probe.acknowledge()}
                    onConfirm={() => probe.confirmDecision()}
                  />
                )}
                <SoftActivity
                  events={selected()!.activity}
                  open={activityOpen()}
                  onToggle={() => probe.toggleActivity(selected()!.factoryId)}
                />
              </>
            )}
          </Scroll>

          <SoftComposer
            label={label()}
            draft={session()?.messageDraft ?? ""}
            readOnlyReason={readOnlyReason(selected())}
            sending={session()?.pendingMessage != null}
            refusal={session()?.messageRefusal ?? null}
            onChangeDraft={(text) => probe.editMessage(text)}
            onSend={() => probe.sendMessage()}
          />
        </View>
      </View>

      <View class="gap-1 border-t border-edge px-2 py-1">
        <View class="flex-row flex-wrap items-center gap-1">
          <Text class="text-(length:--text-label) text-ink-faint">场景</Text>
          {SCENARIOS.map((scenario) => (
            <Button
              testID={`scenario-${scenario.id}`}
              selected={probe.scenario() === scenario.id}
              onPress={() => probe.chooseScenario(scenario.id)}
              class="min-h-7 rounded-(--radius-sm) px-2 py-0.5 focus-visible:ring-2 focus-visible:ring-focus selected:bg-bubble"
            >
              <Text class="text-(length:--text-label) text-ink-dim">{scenario.label}</Text>
            </Button>
          ))}
        </View>
        <View class="flex-row items-center gap-1">
          <Text class="text-(length:--text-label) text-ink-faint">回执</Text>
          <Button
            testID="probe-receipt-confirm"
            onPress={() => probe.applyReceipt("confirmed")}
            class="min-h-7 rounded-(--radius-sm) border border-edge px-2 py-0.5 focus-visible:ring-2 focus-visible:ring-focus"
          >
            <Text class="text-(length:--text-label) text-ink-dim">确认</Text>
          </Button>
          <Button
            testID="probe-receipt-refuse"
            onPress={() => probe.applyReceipt("refused")}
            class="min-h-7 rounded-(--radius-sm) border border-edge px-2 py-0.5 focus-visible:ring-2 focus-visible:ring-focus"
          >
            <Text class="text-(length:--text-label) text-ink-dim">拒绝</Text>
          </Button>
        </View>
      </View>
    </View>
  );
}

mount(() => (
  <Window
    id="console"
    title="晨星工厂 · Factory Soft 预览"
    defaultSize={{ width: 720, height: 560 }}
    minSize={{ width: 720, height: 560 }}
  >
    <Probe />
  </Window>
));
