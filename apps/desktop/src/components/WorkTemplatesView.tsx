import { Scroll, Text, View, signal } from "nsh";
import { Button } from "nsh/base";
import type {
  CanonicalLeafRoleId,
  LeafRoleOverride,
  RoleCardConfig,
  RoleCardId,
  WorkTemplateSnapshot,
} from "../console-state-ports";
import {
  HARNESS_ENGINE_OPTIONS,
  MODEL_OPTIONS_BY_ENGINE,
  TASK_ROUTING_ROWS,
  countLeafRoleOverrides,
} from "../console-state-v3";
import { bossRoleLabel } from "../console-state-copy";

interface WorkTemplatesViewProps {
  readonly snapshot: WorkTemplateSnapshot;
  readonly onChangeRoleCard: (
    id: RoleCardId,
    patch: Partial<Pick<RoleCardConfig, "harness" | "model">>,
  ) => void;
  readonly onChangeLeafRole: (
    role: CanonicalLeafRoleId,
    patch: Partial<Pick<LeafRoleOverride, "mode" | "harness" | "model">>,
  ) => void;
  readonly onSave?: () => void;
  readonly saveNotice?: string | null;
  readonly detailMode?: boolean;
}

const BOSS_ROLE_NOTES: Readonly<Record<RoleCardId, string>> = {
  foreman: "帮你统筹各个项目和产线，只把重要进展和需要你拍板的事带过来。",
  pm: "负责把具体功能和交付任务往前推进。",
  mgr: "负责独立检查成果质量、核对事实和排查风险。",
  drt: "处理小修小补、专项评审和定向任务。",
};

const FOCUS_RING = "focus-visible:ring-2 focus-visible:ring-focus";

function engineSlug(engine: string): string {
  return engine
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function modelOptionsFor(harness: string): readonly string[] {
  return (
    (MODEL_OPTIONS_BY_ENGINE as Readonly<Record<string, readonly string[]>>)[
      harness
    ] ?? ["default"]
  );
}

function defaultModelFor(harness: string): string {
  return modelOptionsFor(harness)[0] ?? "default";
}

function chipClass(active: boolean, disabled = false): string {
  const base = `min-h-7 items-center justify-center rounded-(--radius-full) border px-2.5 py-0.5 ${FOCUS_RING}`;
  if (disabled) {
    return `${base} border-edge bg-surface opacity-50`;
  }
  return active
    ? `${base} border-accent bg-bubble`
    : `${base} border-edge bg-surface`;
}

function chipTextClass(active: boolean, disabled = false): string {
  if (disabled) return "text-(length:--text-label) text-ink-faint";
  return active
    ? "text-(length:--text-label) font-semibold text-accent"
    : "text-(length:--text-label) text-ink-dim";
}

/**
 * Simplified 4-card Work Assignment Template view aligned to `hub-canvas-p2.html@p2`.
 * Keeps the 12 canonical leaf role overrides collapsed by default under the expert card
 * and exposes local template markdown files strictly as a collapsed read-only preview.
 */
export function WorkTemplatesView(props: WorkTemplatesViewProps) {
  const advancedOverride = signal<boolean | null>(null);
  const importedOpen = signal(false);
  const detailMode = () => props.detailMode === true;
  const advancedShown = () => advancedOverride() ?? detailMode();
  const bossTitle = (id: RoleCardId) => bossRoleLabel(id, false);
  const expertTitle = (id: RoleCardId) => (id === "foreman" ? "Foreman (orche)" : id);

  const overrideCount = () => countLeafRoleOverrides(props.snapshot.leafRoles);
  const isDirty = () => props.snapshot.dirtyCount > 0;
  const primaryCards = () =>
    props.snapshot.roleCards.filter((card) => card.id !== "drt");
  const expertCards = () =>
    props.snapshot.roleCards.filter((card) => card.id === "drt");

  const renderRoleCard = (card: RoleCardConfig, cardClass: string) => {
    const models = modelOptionsFor(card.harness);
    return (
      <View
        testID={`role-card-${card.id}`}
        class={`${cardClass} gap-3 rounded-(--radius-md) border border-edge bg-surface-raised p-4`}
      >
        <View class="flex-row flex-wrap items-center justify-between gap-2">
          <View class="min-w-0 flex-1 gap-0.5">
            <Text class="text-(length:--text-copy) font-semibold text-ink">
              {detailMode() ? expertTitle(card.id) : bossTitle(card.id)}
            </Text>
            <Text class="text-(length:--text-label) text-ink-faint">
              {detailMode() ? `${bossTitle(card.id)} · ${card.note}` : BOSS_ROLE_NOTES[card.id]}
            </Text>
          </View>
          <View class="shrink-0 rounded-(--radius-full) border border-edge bg-surface px-2.5 py-0.5">
            <Text class="text-(length:--text-label) font-semibold text-ink-dim">
              {card.badge}
            </Text>
          </View>
        </View>

        {!detailMode() ? (
          <Text class="text-(length:--text-label) text-ink-faint">
            默认按推荐方式安排，无需手动调整。
          </Text>
        ) : null}

        {/* Engine selector chips */}
        {detailMode() ? (
        <View class="gap-1.5">
          <Text class="text-(length:--text-label) text-ink-faint">
            驱动引擎
          </Text>
          <View
            role="radiogroup"
            accessibilityLabel={`${card.title} 驱动引擎`}
            class="flex-row flex-wrap gap-1.5"
          >
            {HARNESS_ENGINE_OPTIONS.map((engine) => {
              const active = card.harness === engine;
              return (
                <Button
                  testID={`role-card-${card.id}-engine-${engineSlug(engine)}`}
                  role="radio"
                  accessibilityState={{ checked: active }}
                  onPress={() => {
                    if (active) return;
                    props.onChangeRoleCard(card.id, {
                      harness: engine,
                      model: defaultModelFor(engine),
                    });
                  }}
                  class={chipClass(active)}
                >
                  <Text class={chipTextClass(active)}>{engine}</Text>
                </Button>
              );
            })}
          </View>
        </View>
        ) : null}

        {/* Model selector chips */}
        {detailMode() ? (
        <View class="gap-1.5">
          <Text class="text-(length:--text-label) text-ink-faint">
            默认模型
          </Text>
          <View
            role="radiogroup"
            accessibilityLabel={`${card.title} 默认模型`}
            class="flex-row flex-wrap gap-1.5"
          >
            {models.map((model) => {
              const active = card.model === model;
              return (
                <Button
                  testID={`role-card-${card.id}-model-${model}`}
                  role="radio"
                  accessibilityState={{ checked: active }}
                  onPress={() => {
                    if (active) return;
                    props.onChangeRoleCard(card.id, { model });
                  }}
                  class={chipClass(active)}
                >
                  <Text class={chipTextClass(active)}>{model}</Text>
                </Button>
              );
            })}
          </View>
        </View>
        ) : null}

        {/* Collapsed 12-seat expert override accordion inside the drt card */}
        {card.id === "drt" ? (
          <View class="gap-2.5 border-t border-edge pt-3">
            <Button
              testID="toggle-advanced-roles"
              expanded={advancedShown()}
              onPress={() => advancedOverride.set(!advancedShown())}
              class={`min-h-9 w-full flex-row items-center justify-between gap-2 rounded-(--radius-sm) border border-edge-strong bg-surface px-3 py-2 ${FOCUS_RING}`}
            >
              <Text class="min-w-0 flex-1 text-left text-(length:--text-label) font-semibold text-ink-dim">
                {detailMode()
                  ? `高级：按专业角色覆写引擎（12 个席位 · 当前已覆写 ${overrideCount()} 项）`
                  : `高级：按专业角色单独安排（12 个席位 · 当前已调整 ${overrideCount()} 项）`}
              </Text>
              <Text class="shrink-0 text-(length:--text-label) text-ink-faint">
                {advancedShown() ? "收起 ▴" : "展开 ▾"}
              </Text>
            </Button>

            {advancedShown() ? (
              <View testID="advanced-roles-list" class="gap-2">
                {props.snapshot.leafRoles.map((row) => {
                  const isOverride = row.mode === "override";
                  const leafModels = modelOptionsFor(row.harness);
                  return (
                    <View
                      testID={`leaf-role-${row.role}`}
                      class="gap-2 rounded-(--radius-sm) border border-edge bg-surface p-3"
                    >
                      <View class="flex-row flex-wrap items-center justify-between gap-2">
                        <View class="flex-row flex-wrap items-center gap-2">
                          <Text class="text-(length:--text-label) font-semibold text-ink">
                            {row.zh}
                          </Text>
                          <Text class="text-(length:--text-label) text-ink-faint">
                            {row.role}
                          </Text>
                        </View>

                        <View class="flex-row flex-wrap gap-1.5">
                          <Button
                            testID={`leaf-mode-${row.role}-plugin`}
                            role="radio"
                            accessibilityState={{ checked: !isOverride }}
                            onPress={() => {
                              if (!isOverride) return;
                              props.onChangeLeafRole(row.role, {
                                mode: "plugin",
                              });
                            }}
                            class={chipClass(!isOverride)}
                          >
                            <Text class={chipTextClass(!isOverride)}>
                              跟随插件默认安排
                            </Text>
                          </Button>
                          <Button
                            testID={`leaf-mode-${row.role}-override`}
                            role="radio"
                            accessibilityState={{ checked: isOverride }}
                            onPress={() => {
                              if (isOverride) return;
                              props.onChangeLeafRole(row.role, {
                                mode: "override",
                              });
                            }}
                            class={chipClass(isOverride)}
                          >
                            <Text class={chipTextClass(isOverride)}>
                              {detailMode() ? "单独指定驱动引擎" : "单独指定方式"}
                            </Text>
                          </Button>
                        </View>
                      </View>

                      <View class="gap-1.5">
                        <View class="flex-row flex-wrap items-center gap-1.5">
                          <Text class="text-(length:--text-label) text-ink-faint">
                            {detailMode() ? "引擎" : "方式"}
                          </Text>
                          {HARNESS_ENGINE_OPTIONS.map((engine) => {
                            const active = row.harness === engine;
                            return (
                              <Button
                                testID={`leaf-role-${row.role}-engine-${engineSlug(engine)}`}
                                disabled={!isOverride}
                                accessibilityState={{
                                  selected: active,
                                  disabled: !isOverride,
                                }}
                                onPress={() => {
                                  if (!isOverride || active) return;
                                  props.onChangeLeafRole(row.role, {
                                    harness: engine,
                                    model: defaultModelFor(engine),
                                  });
                                }}
                                class={chipClass(active, !isOverride)}
                              >
                                <Text
                                  class={chipTextClass(active, !isOverride)}
                                >
                                  {engine}
                                </Text>
                              </Button>
                            );
                          })}
                        </View>

                        <View class="flex-row flex-wrap items-center gap-1.5">
                          <Text class="text-(length:--text-label) text-ink-faint">
                            {detailMode() ? "模型" : "方案"}
                          </Text>
                          {leafModels.map((model) => {
                            const active = row.model === model;
                            return (
                              <Button
                                testID={`leaf-role-${row.role}-model-${model}`}
                                disabled={!isOverride}
                                accessibilityState={{
                                  selected: active,
                                  disabled: !isOverride,
                                }}
                                onPress={() => {
                                  if (!isOverride || active) return;
                                  props.onChangeLeafRole(row.role, {
                                    model,
                                  });
                                }}
                                class={chipClass(active, !isOverride)}
                              >
                                <Text
                                  class={chipTextClass(active, !isOverride)}
                                >
                                  {model}
                                </Text>
                              </Button>
                            );
                          })}
                        </View>
                      </View>
                    </View>
                  );
                })}
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  };

  return (
    <Scroll
      testID="work-templates-view"
      class="min-h-0 flex-1 bg-surface font-sans"
    >
      <View class="gap-4 p-5 pb-20">
        {/* Header */}
        <View class="flex-row flex-wrap items-start justify-between gap-3">
          <View class="min-w-0 flex-1 gap-1">
            <Text class="text-(length:--text-heading) font-semibold text-ink">
              {detailMode() ? "工作安排模板" : "团队分工"}
            </Text>
            <Text class="text-(length:--text-label) text-ink-faint">
              {detailMode()
                ? "面向日常使用的 4 个核心角色配置 · 无需关注底层会话参数"
                : "团队里是谁在负责什么、怎么配合，一眼看清。"}
            </Text>
          </View>

          <View class="flex-row flex-wrap items-center gap-2">
            <View
              testID="templates-status-badge"
              class={`rounded-(--radius-full) border px-2.5 py-1 ${
                isDirty()
                  ? "border-warn bg-surface-raised"
                  : "border-positive bg-surface-raised"
              }`}
            >
              <Text
                class={`text-(length:--text-label) font-semibold ${
                  isDirty() ? "text-warn" : "text-positive"
                }`}
              >
                {isDirty()
                  ? `已调整 ${props.snapshot.dirtyCount} 项`
                  : "与默认推荐一致"}
              </Text>
            </View>

            {props.onSave ? (
              <Button
                testID="templates-save-btn"
                onPress={() => props.onSave?.()}
                class={`min-h-8 items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1 ${FOCUS_RING}`}
              >
                <Text class="text-(length:--text-label) font-semibold text-primary-ink">
                  {detailMode() ? "保存模板" : "保存分工"}
                </Text>
              </Button>
            ) : null}
          </View>
        </View>

        {props.saveNotice ? (
          <View
            testID="templates-save-notice"
            class="rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-3 py-2"
          >
            <Text class="text-(length:--text-label) text-ink-dim">
              {props.saveNotice}
            </Text>
          </View>
        ) : null}

        {/* Auto-managed policy banner */}
        <View
          testID="templates-auto-policy"
          class="rounded-(--radius-md) border border-edge bg-surface-raised px-3.5 py-2.5"
        >
          <Text class="text-(length:--text-label) text-ink-dim">
            {detailMode()
              ? "会话保持、中断恢复与无守护模式等底层策略由 Factory 按最佳实践自动管理，无需手动设置。"
              : "会话保持、中断恢复等底层安排由团队自动处理，无需你手动操心。"}
          </Text>
        </View>

        {/* Exactly 4 top-level role cards: 3 primary cards in a multi-column row + full-width drt expert card */}
        <View testID="role-cards-list" class="gap-3">
          <View class="flex-row flex-wrap items-stretch gap-3">
            {primaryCards().map((card) =>
              renderRoleCard(card, "min-w-[240px] flex-1"),
            )}
          </View>
          {expertCards().map((card) => renderRoleCard(card, "w-full"))}
        </View>

        {/* Task auto-routing card */}
        <View
          testID="templates-routing-card"
          class="gap-2.5 rounded-(--radius-md) border border-edge bg-surface-raised p-4"
        >
          <Text class="text-(length:--text-label) font-semibold text-ink-faint">
            任务自动路由
          </Text>
          <View class="flex-row flex-wrap gap-2">
            {TASK_ROUTING_ROWS.map((row) => (
              <View class="flex-row items-center gap-1.5 rounded-(--radius-sm) border border-edge bg-surface px-3 py-1.5">
                <Text class="text-(length:--text-label) font-semibold text-ink">
                  {row.task}
                </Text>
                <Text class="text-(length:--text-label) text-ink-faint">
                  {`→ ${row.target}`}
                </Text>
              </View>
            ))}
          </View>
        </View>

        {/* Default-collapsed read-only local template import preview */}
        {detailMode() ? (
        <View class="gap-2 rounded-(--radius-md) border border-edge bg-surface-raised p-3">
          <Button
            testID="toggle-imported-templates"
            expanded={importedOpen()}
            onPress={() => importedOpen.set(!importedOpen())}
            class={`min-h-8 w-full flex-row items-center justify-between gap-2 rounded-(--radius-sm) bg-surface-raised px-1 py-1 ${FOCUS_RING}`}
          >
            <Text class="min-w-0 flex-1 text-left text-(length:--text-label) font-semibold text-ink-dim">
              兼容导入：~/.config/herdr-core/templates/*.md（只读预览）
            </Text>
            <Text class="shrink-0 text-(length:--text-label) text-ink-faint">
              {importedOpen() ? "收起 ▴" : "展开 ▾"}
            </Text>
          </Button>

          {importedOpen() ? (
            <View
              testID="imported-templates-preview"
              class="gap-1.5 rounded-(--radius-sm) border border-edge bg-surface p-3"
            >
              {props.snapshot.importedFiles.length === 0 ? (
                <Text class="text-(length:--text-label) text-ink-faint">
                  当前未发现本地模板文件
                </Text>
              ) : (
                props.snapshot.importedFiles.map((entry) => (
                  <Text class="text-(length:--text-label) text-ink-dim">
                    {`• ${entry}`}
                  </Text>
                ))
              )}
            </View>
          ) : null}
        </View>
        ) : null}
      </View>
    </Scroll>
  );
}
