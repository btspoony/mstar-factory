import { Scroll, Text, View, effect, signal, untracked } from "nsh";
import { Button } from "nsh/base";
import type {
  CanonicalLeafRoleId,
  LeafRoleOverride,
  RoleCardConfig,
  RoleCardId,
  WorkTemplateSnapshot,
} from "../console-state-ports";
import { TASK_ROUTING_ROWS, countLeafRoleOverrides } from "../console-state-v3";
import { bossRoleLabel } from "../console-state-copy";
import { DecorativeGlyph, DisclosureButton, MiniIcon } from "./ui-primitives";
import { SectionLabel, SettingsSection } from "./RepoMountPanel";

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
  readonly savedSnapshot?: WorkTemplateSnapshot | null;
  readonly onDiscardChanges?: () => void;
  readonly onSave?: () => void;
  readonly saveNotice?: string | null;
  readonly detailMode?: boolean;
  readonly engineCatalog?: readonly { readonly entry: string; readonly name: string }[];
}

const BOSS_ROLE_NOTES: Readonly<Record<RoleCardId, string>> = {
  foreman: "统筹项目和产线，只带重要进展与待拍板的事。",
  pm: "负责把具体功能和交付任务往前推进。",
  mgr: "负责独立检查成果质量、核对事实和排查风险。",
  drt: "处理小修小补、专项评审和定向任务。",
};

const BOSS_ROLE_TITLES: Readonly<Record<RoleCardId, string>> = {
  foreman: "工头",
  pm: "项目经理",
  mgr: "验证管家",
  drt: "执行席位",
};

const ROLE_GLYPHS: Readonly<Record<RoleCardId, string>> = {
  foreman: "◎",
  pm: "▤",
  mgr: "◈",
  drt: "◇",
};

const FOCUS_RING = "focus-visible:ring-2 focus-visible:ring-focus";

interface RoleEngineOption {
  readonly entry: string;
  readonly harness: string;
  readonly slug: string;
}

const ROLE_ENGINE_ENTRIES = ["omp", "codex", "claude", "dsh", "opencode", "pi"] as const;

function engineSlug(harness: string): string {
  return harness
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function deriveEngineOptions(
  catalog: readonly { readonly entry: string; readonly name: string }[],
): readonly RoleEngineOption[] {
  const options: RoleEngineOption[] = [];
  for (const entry of ROLE_ENGINE_ENTRIES) {
    const meta = catalog.find((item) => item.entry === entry);
    if (meta === undefined) continue;
    const harness = entry === "dsh" ? "DSH" : meta.name;
    options.push({ entry, harness, slug: entry === "dsh" ? "dsh" : engineSlug(harness) });
  }
  return options;
}

// zero-backend probe fallback: probes/v03-attention-hub cannot resolve agents-hub, so
// derive the picker from the snapshot's existing harnesses instead of mirroring the full catalog.
function snapshotEngineOptions(snapshot: WorkTemplateSnapshot): readonly RoleEngineOption[] {
  const harnesses: string[] = [];
  const add = (harness: string | undefined) => {
    if (harness === undefined || harness.length === 0 || harnesses.includes(harness)) return;
    harnesses.push(harness);
  };
  for (const card of snapshot.roleCards) add(card.harness);
  for (const row of snapshot.leafRoles) {
    if (row.mode === "override") add(row.harness);
  }
  return harnesses.map((harness) => {
    const slug = engineSlug(harness);
    return { entry: slug, harness, slug };
  });
}

// Explicit basis-0 keeps every chip in a row strictly equal regardless of content.
const CHIP_GRID_CELL = { flexGrow: 1, flexShrink: 1, flexBasis: 0 } as const;

function chipClass(active: boolean, compact = false): string {
  const base = `min-w-0 ${compact ? "min-h-6 px-2" : "min-h-7 px-2.5"} items-center justify-center rounded-(--radius-full) border py-0.5 ${FOCUS_RING}`;
  if (active) return `${base} border-accent bg-bubble`;
  return compact ? `${base} border-edge bg-surface-hover` : `${base} border-edge bg-surface-raised`;
}

function chipTextClass(active: boolean): string {
  return active
    ? "min-w-0 text-(length:--text-label) font-semibold text-accent"
    : "min-w-0 text-(length:--text-label) text-ink-dim";
}

function chunkRows<T>(items: readonly T[], size: number): T[][] {
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += size) rows.push(items.slice(i, i + size));
  return rows;
}

/** Splits chips into grid rows so no row is left with a lone orphan chip. */
function balancedRows<T>(items: readonly T[], maxCols: number): T[][] {
  const rowCount = Math.ceil(items.length / maxCols);
  const base = Math.floor(items.length / rowCount);
  const extra = items.length % rowCount;
  const rows: T[][] = [];
  let index = 0;
  for (let row = 0; row < rowCount; row += 1) {
    // Extra chips go to the trailing rows so the widest leading labels keep their room.
    const size = base + (row >= rowCount - extra ? 1 : 0);
    rows.push(items.slice(index, index + size));
    index += size;
  }
  return rows;
}

/**
 * Team assignment view aligned to `secondary-onboarding-p1.html@p1` Tab 2.
 * All 4 roles pick their driving engine in L1; the 12 specialist seats override
 * or follow the drt seat in a compact 3-column grid, with slugs only in L2.
 */
export function WorkTemplatesView(props: WorkTemplatesViewProps) {
  const advancedOverride = signal<boolean | null>(null);
  const importedOpen = signal(false);
  const expandedSeat = signal<string | null>(null);
  const savedBaseline = signal<WorkTemplateSnapshot | null>(null);
  const detailMode = () => props.detailMode === true;
  const engineOptions = (): readonly RoleEngineOption[] =>
    props.engineCatalog !== undefined
      ? deriveEngineOptions(props.engineCatalog)
      : snapshotEngineOptions(props.snapshot);
  const advancedShown = () => advancedOverride() ?? detailMode();
  const bossTitle = (id: RoleCardId) => bossRoleLabel(id, false);
  const roleTitle = (id: RoleCardId) => (detailMode() ? expertTitle(id) : BOSS_ROLE_TITLES[id]);
  const expertTitle = (id: RoleCardId) => (id === "foreman" ? "Foreman (orche)" : id);

  const overrideCount = () => countLeafRoleOverrides(props.snapshot.leafRoles);
  const isDirty = () => props.snapshot.dirtyCount > 0;
  const drtCard = () => props.snapshot.roleCards.find((card) => card.id === "drt");
  const primaryCards = () =>
    props.snapshot.roleCards.filter((card) => card.id !== "drt");
  const expertCards = () =>
    props.snapshot.roleCards.filter((card) => card.id === "drt");

  effect(() => {
    const saved = props.savedSnapshot;
    if (saved !== undefined && saved !== null) {
      untracked(() => savedBaseline.set(saved));
      return;
    }
    if (props.snapshot.dirtyCount === 0 || untracked(savedBaseline) === null) {
      const baseline = props.snapshot;
      untracked(() => savedBaseline.set(baseline));
    }
  });

  const undoChanges = () => {
    if (props.onDiscardChanges !== undefined) {
      props.onDiscardChanges();
      return;
    }
    const baseline = savedBaseline();
    if (baseline === null) return;
    const savedCards = new Map(baseline.roleCards.map((card) => [card.id, card]));
    for (const card of props.snapshot.roleCards) {
      const saved = savedCards.get(card.id);
      if (saved !== undefined && saved.harness !== card.harness) {
        props.onChangeRoleCard(card.id, { harness: saved.harness });
      }
    }
    const savedLeaves = new Map(baseline.leafRoles.map((row) => [row.role, row]));
    for (const row of props.snapshot.leafRoles) {
      const saved = savedLeaves.get(row.role);
      if (saved === undefined) continue;
      if (saved.mode !== row.mode || (saved.mode === "override" && saved.harness !== row.harness)) {
        props.onChangeLeafRole(row.role, { mode: saved.mode, harness: saved.harness });
      }
    }
  };

  const renderRoleCard = (card: RoleCardConfig, cardClass: string) => {
    const engineLabel = detailMode() ? "驱动引擎" : "驱动方式";
    return (
      <View
        testID={`role-card-${card.id}`}
        class={`${cardClass} justify-between gap-2.5 rounded-(--radius-md) border border-edge bg-surface p-3`}
      >
        <View class="gap-2.5">
          <View class="flex-row items-start gap-2">
            <DecorativeGlyph
              glyph={ROLE_GLYPHS[card.id]}
              class="text-(length:--text-copy) text-accent"
            />
            <View class="min-w-0 flex-1 gap-0.5">
              <View class="flex-row flex-wrap items-center gap-1.5">
                <Text class="text-(length:--text-copy) font-semibold text-ink">
                  {roleTitle(card.id)}
                </Text>
                {!detailMode() ? (
                  <Text class="text-(length:--text-label) text-ink-faint">
                    {bossTitle(card.id)}
                  </Text>
                ) : null}
              </View>
              <Text class="text-(length:--text-label) text-ink-faint">
                {detailMode() ? `${bossTitle(card.id)} · ${card.note}` : BOSS_ROLE_NOTES[card.id]}
              </Text>
            </View>
            <View class="shrink-0 rounded-(--radius-full) border border-edge bg-surface-raised px-2.5 py-0.5">
              <Text class="text-(length:--text-label) font-semibold text-ink-dim">
                {card.badge}
              </Text>
            </View>
          </View>
          {card.id === "foreman" ? (
            <Text
              testID={`role-card-${card.id}-launch-note`}
              class="text-(length:--text-label) text-ink-faint"
            >
              {detailMode()
                ? "此项驱动引擎会作为启动参数真实随派活注入。"
                : "此处选择会作为启动参数随派活生效。"}
            </Text>
          ) : null}
        </View>

        <View class="gap-1.5">
          <Text class="text-(length:--text-label) text-ink-faint">
            {engineLabel}
          </Text>
          <View
            role="radiogroup"
            accessibilityLabel={`${detailMode() ? card.title : BOSS_ROLE_TITLES[card.id]} ${engineLabel}`}
            class="gap-1.5"
          >
            {balancedRows(engineOptions(), 2).map((optionRow) => (
              <View class="w-full flex-row gap-1.5">
                {optionRow.map((option) => {
                  const active = card.harness === option.harness;
                  return (
                    <Button
                      testID={`role-card-${card.id}-engine-${option.slug}`}
                      role="radio"
                      accessibilityState={{ checked: active }}
                      onPress={() => {
                        if (active) return;
                        props.onChangeRoleCard(card.id, { harness: option.harness });
                      }}
                      style={CHIP_GRID_CELL}
                      class={chipClass(active)}
                    >
                      <Text class={chipTextClass(active)}>
                        {option.harness}
                      </Text>
                    </Button>
                  );
                })}
              </View>
            ))}
          </View>
        </View>

        {/* Collapsed 12-seat expert override accordion inside the drt card */}
        {card.id === "drt" ? (
          <View class="gap-2.5 border-t border-edge pt-3">
            <DisclosureButton
              testID="toggle-advanced-roles"
              label={
                detailMode()
                  ? `高级：按专业角色覆写引擎（12 个席位 · 当前已覆写 ${overrideCount()} 项）`
                  : `高级：按专业角色单独安排（12 个席位 · 当前已调整 ${overrideCount()} 项）`
              }
              expanded={advancedShown()}
              onPress={() => advancedOverride.set(!advancedShown())}
              class="min-h-9 border border-edge-strong px-3 py-2"
            />

            {advancedShown() ? (
              <View testID="advanced-roles-list" class="gap-2">
                <SectionLabel label="专业席位" count={props.snapshot.leafRoles.length} />
                {chunkRows(props.snapshot.leafRoles, 3).map((seatRow) => (
                  <View class="w-full flex-row items-start gap-2">
                    {seatRow.map((row) => {
                      const isOverride = row.mode === "override";
                      const seatDefault = drtCard()?.harness ?? "Codex";
                      const seatOpen = expandedSeat() === row.role;
                      return (
                        <View
                          testID={`leaf-role-${row.role}`}
                          class="min-w-0 flex-1 gap-2 rounded-(--radius-sm) bg-surface-raised p-2"
                        >
                          <Button
                            testID={`leaf-role-${row.role}-toggle`}
                            accessibilityLabel={`${row.zh}${detailMode() ? "驱动引擎" : "驱动方式"}`}
                            expanded={seatOpen}
                            onPress={() => expandedSeat.set(seatOpen ? null : row.role)}
                            class={`min-h-7 w-full flex-row items-center justify-between gap-2 rounded-(--radius-xs) px-1 py-0.5 ${FOCUS_RING}`}
                          >
                            <View class="min-w-0 flex-row flex-wrap items-center gap-x-1.5 gap-y-0.5">
                              <Text class="text-(length:--text-label) font-semibold text-ink">
                                {row.zh}
                              </Text>
                              {detailMode() ? (
                                <Text class="min-w-0 text-(length:--text-label) text-ink-faint">
                                  {row.role}
                                </Text>
                              ) : null}
                            </View>
                            <View class="shrink-0 flex-row items-center gap-1">
                              <Text class="rounded-(--radius-full) border border-edge bg-surface px-2 py-0.5 text-(length:--text-label) text-ink-dim">
                                {isOverride ? row.harness : "跟随执行席位"}
                              </Text>
                              <DecorativeGlyph
                                glyph={seatOpen ? "▴" : "▾"}
                                class="text-(length:--text-label) text-ink-faint"
                              />
                            </View>
                          </Button>
                          {seatOpen ? (
                            <View class="gap-1.5">
                              <View
                                role="radiogroup"
                                accessibilityLabel={`${row.zh}${detailMode() ? "驱动引擎" : "驱动方式"}`}
                                class="gap-1"
                              >
                                <Button
                                  testID={`leaf-role-${row.role}-follow`}
                                  role="radio"
                                  accessibilityState={{ checked: !isOverride }}
                                  onPress={() => {
                                    if (!isOverride) return;
                                    props.onChangeLeafRole(row.role, { mode: "plugin" });
                                  }}
                                  class={`w-full ${chipClass(!isOverride, true)}`}
                                >
                                  <Text class={chipTextClass(!isOverride)}>跟随席位</Text>
                                </Button>
                                {balancedRows(engineOptions(), 2).map((chipRow) => (
                                  <View class="w-full flex-row gap-1">
                                    {chipRow.map((entry) => {
                                      const active = isOverride && row.harness === entry.harness;
                                      return (
                                        <Button
                                          testID={`leaf-role-${row.role}-engine-${entry.slug}`}
                                          role="radio"
                                          accessibilityState={{ checked: active }}
                                          onPress={() => {
                                            if (active) return;
                                            props.onChangeLeafRole(row.role, {
                                              mode: "override",
                                              harness: entry.harness,
                                            });
                                          }}
                                          style={CHIP_GRID_CELL}
                                          class={chipClass(active, true)}
                                        >
                                          <Text class={chipTextClass(active)}>
                                            {entry.harness}
                                          </Text>
                                        </Button>
                                      );
                                    })}
                                  </View>
                                ))}
                              </View>
                              <Text class="text-(length:--text-label) text-ink-dim">
                                {isOverride
                                  ? `当前：单独指定 ${row.harness}`
                                  : `当前：跟随执行席位（${seatDefault}）`}
                              </Text>
                            </View>
                          ) : null}
                        </View>
                      );
                    })}
                  </View>
                ))}
                <View class="flex-row items-center gap-1.5">
                  <MiniIcon name="info" />
                  <Text class="text-(length:--text-label) text-ink-faint">
                    {detailMode()
                      ? `12 个席位中 ${overrideCount()} 个单独指定驱动引擎。`
                      : `${props.snapshot.leafRoles.length - overrideCount()} 个专业角色跟随执行席位，使用 ${drtCard()?.harness ?? "默认方式"}。`}
                  </Text>
                </View>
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
      class="min-h-0 flex-1 bg-canvas-bg font-sans"
      contentClass="items-center px-4 py-5"
    >
      <View class="w-full max-w-[920px] gap-4 pb-20">
        {/* Header */}
        <View class="flex-row flex-wrap items-start justify-between gap-3">
          <View class="min-w-0 flex-1 gap-1">
            <Text class="text-(length:--text-title) font-semibold text-ink">
              {detailMode() ? "工作安排模板" : "团队分工"}
            </Text>
            <Text class="text-(length:--text-label) text-ink-dim">
              {detailMode()
                ? "为每个角色选择驱动引擎。保存后，新任务会按这套分工安排。"
                : "为每个角色选择驱动方式。保存后，新任务会按这套分工安排。"}
            </Text>
            {!detailMode() ? (
              <Text class="text-(length:--text-label) text-ink-faint">
                默认按推荐方式安排，无需手动调整。
              </Text>
            ) : null}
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

            {isDirty() ? (
              <Button
                testID="templates-undo-btn"
                onPress={undoChanges}
                class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface px-3 py-1 ${FOCUS_RING}`}
              >
                <Text class="text-(length:--text-label) text-ink-dim">撤销更改</Text>
              </Button>
            ) : null}

            {props.onSave ? (
              <Button
                testID="templates-save-btn"
                disabled={!isDirty()}
                onPress={() => props.onSave?.()}
                class={`min-h-8 items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1 disabled:opacity-40 ${FOCUS_RING}`}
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
            class="rounded-(--radius-sm) border border-edge-strong bg-surface px-3 py-2"
          >
            <Text class="text-(length:--text-label) text-ink-dim">
              {props.saveNotice}
            </Text>
          </View>
        ) : null}

        {/* Auto-managed policy banner */}
        <View
          testID="templates-auto-policy"
          class="rounded-(--radius-md) border border-edge bg-surface px-3.5 py-2.5"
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
          {detailMode() ? (
            <Text testID="templates-model-note" class="px-1 text-(length:--text-label) text-ink-faint">
              默认模型由驱动引擎自身配置决定；模板不指定模型。
            </Text>
          ) : null}
        </View>

        {/* Task auto-routing card */}
        <SettingsSection testID="templates-routing-card" title="任务自动路由">
          <View class="flex-row flex-wrap gap-2">
            {TASK_ROUTING_ROWS.map((row) => (
              <View class="flex-row items-center gap-1.5 rounded-(--radius-sm) border border-edge bg-surface-raised px-3 py-1.5">
                <Text class="text-(length:--text-label) font-semibold text-ink">
                  {row.task}
                </Text>
                <DecorativeGlyph
                  glyph="→"
                  class="text-(length:--text-label) text-ink-faint"
                />
                <Text class="text-(length:--text-label) text-ink-faint">
                  {row.target}
                </Text>
              </View>
            ))}
          </View>
        </SettingsSection>

        {/* Default-collapsed read-only local template import preview */}
        {detailMode() ? (
          <View class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3">
            <DisclosureButton
              testID="toggle-imported-templates"
              label="兼容导入：~/.config/herdr-core/templates/*.md（只读预览）"
              expanded={importedOpen()}
              onPress={() => importedOpen.set(!importedOpen())}
              class="min-h-8 px-1 py-1"
            />

            {importedOpen() ? (
              <View
                testID="imported-templates-preview"
                class="gap-1.5 rounded-(--radius-sm) bg-surface-raised p-3"
              >
                {props.snapshot.importedFiles.length === 0 ? (
                  <Text class="text-(length:--text-label) text-ink-faint">
                    当前未发现本地模板文件
                  </Text>
                ) : (
                  props.snapshot.importedFiles.map((entry) => (
                    <View class="flex-row items-start gap-1.5">
                      <DecorativeGlyph
                        glyph="•"
                        class="text-(length:--text-label) text-ink-dim"
                      />
                      <Text class="min-w-0 flex-1 text-(length:--text-label) text-ink-dim">
                        {entry}
                      </Text>
                    </View>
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
