import { Canvas, Path2D, Scroll, Text, View, effect, keymap, signal, token, untracked, type JSX, type ViewProps } from "nsh";
import { Button, Input } from "nsh/base";
import type { AttachedRepo } from "../factory-exec";
import type { FactoryId } from "../../../../packages/node/src/domain/ids.ts";
import type { SingleProcessHub } from "../single-process-hub";
import { factoryRefusalText } from "../console-state";
import type { SceneHubV08Extensions } from "../console-state-ports";

export interface RepoMountPanelProps {
  readonly hub: SingleProcessHub | null;
  readonly open?: boolean;
  readonly factories?: readonly { readonly id: string; readonly name: string }[];
  readonly selectedFactoryId?: string | null;
  readonly orchestratorCounts?: Readonly<Record<string, number>>;
  readonly onFactoryCreated?: () => void | Promise<void>;
  readonly onFallbackLaunchOrche?: (factoryId: string) => void;
  readonly engineDispatchNotice?: string | null;
  readonly onClose?: () => void;
  readonly detailMode?: boolean;
}

export interface RepoProjectGroup {
  readonly factoryId: string;
  readonly factoryName: string;
  readonly repos: readonly AttachedRepo[];
  readonly orchestratorCount: number;
}

export interface RepoProjectGrouping {
  readonly groups: readonly RepoProjectGroup[];
  readonly unboundRepos: readonly AttachedRepo[];
}

export function groupMountedReposByProject(input: {
  readonly repos: readonly AttachedRepo[];
  readonly factories: readonly { readonly id: string; readonly name: string }[];
  readonly bindingFor: (repoHandle: string) => string | null;
  readonly orchestratorCounts?: Readonly<Record<string, number>>;
}): RepoProjectGrouping {
  const byId = new Map<string, AttachedRepo[]>();
  for (const factory of input.factories) byId.set(factory.id, []);
  const unboundRepos: AttachedRepo[] = [];
  for (const repo of input.repos) {
    const boundId = input.bindingFor(repo.repoHandle);
    const bucket = boundId !== null ? byId.get(boundId) : undefined;
    if (bucket !== undefined) bucket.push(repo);
    else unboundRepos.push(repo);
  }
  return {
    groups: input.factories.map((factory) => ({
      factoryId: factory.id,
      factoryName: factory.name,
      repos: byId.get(factory.id) ?? [],
      orchestratorCount: input.orchestratorCounts?.[factory.id] ?? 0,
    })),
    unboundRepos,
  };
}

export function resolveLaunchRepoHandle(
  repos: readonly AttachedRepo[],
  selectedRepoHandle: string | null | undefined,
): string | null {
  if (repos.length === 0) return null;
  if (
    selectedRepoHandle !== null &&
    selectedRepoHandle !== undefined &&
    repos.some((repo) => repo.repoHandle === selectedRepoHandle)
  ) {
    return selectedRepoHandle;
  }
  return repos[0]?.repoHandle ?? null;
}

export function explicitLaunchFailure(result: unknown): string | null {
  if (result === null || typeof result !== "object") return null;
  const record = result as Record<string, unknown>;
  const code = typeof record.code === "string" && record.code.trim() !== "" ? record.code.trim() : null;
  // Only Chinese prose is user-facing; raw codes, status enums and stderr must never render.
  const message =
    typeof record.message === "string" && /[\u4e00-\u9fff]/.test(record.message)
      ? record.message.trim()
      : null;
  const detail = message ?? (code !== null ? factoryRefusalText(code) : null);
  if (record.ok === false) return detail ?? "新开工头未完成，请稍后重试";
  if (record.status === "refused" || record.status === "failed" || record.status === "blocked") {
    return detail ?? "新开工头被拒绝或未完成";
  }
  return null;
}

export const ZERO_REPO_LAUNCH_COPY = "请先为该项目挂载至少一个代码仓库目录后再发起工头";

export async function executeLaunchOrche(input: {
  readonly hub: SingleProcessHub | null;
  readonly factoryId: string;
  readonly repoHandle: string | null | undefined;
  readonly task: string;
  readonly onFallbackLaunchOrche?: (factoryId: string) => void;
}): Promise<{ readonly launched: boolean; readonly clearDraft: boolean; readonly notice: string }> {
  const trimmedTask = input.task.trim();
  if (trimmedTask === "") {
    return { launched: false, clearDraft: false, notice: "请先填写开工任务内容" };
  }
  const trimmedRepoHandle = input.repoHandle?.trim() ?? "";
  if (trimmedRepoHandle === "") {
    return { launched: false, clearDraft: false, notice: ZERO_REPO_LAUNCH_COPY };
  }
  const hub = input.hub;
  const launch = hub ? (hub as unknown as SceneHubV08Extensions).launchFactoryOrche : undefined;
  try {
    if (typeof launch !== "function") {
      if (input.onFallbackLaunchOrche !== undefined) {
        input.onFallbackLaunchOrche(input.factoryId);
        return {
          launched: false,
          clearDraft: false,
          notice: "一键开工头接口暂未接入，已转入小星派活入口并填入草稿，确认后发送",
        };
      }
      return {
        launched: false,
        clearDraft: false,
        notice: "一键新开工头暂不可用：当前连接未提供开工头接口",
      };
    }
    const result = await launch.call(hub, {
      factoryId: input.factoryId as FactoryId,
      repoHandle: trimmedRepoHandle,
      task: trimmedTask,
    });
    const failure = explicitLaunchFailure(result);
    return {
      launched: failure === null,
      clearDraft: failure === null,
      notice: failure ?? "已发起新开工头请求，工头上线进度请在画布确认",
    };
  } catch {
    return { launched: false, clearDraft: false, notice: "新开工头请求失败，请稍后重试" };
  }
}

const FOCUS_RING = "focus-visible:ring-2 focus-visible:ring-focus";
const SECONDARY_BUTTON = `min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-3 py-1 ${FOCUS_RING}`;
const PRIMARY_BUTTON = `min-h-9 items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1 disabled:opacity-40 ${FOCUS_RING}`;
const INPUT_CLASS = `min-h-9 min-w-0 flex-1 rounded-(--radius-xs) border border-edge-strong bg-code-bg px-2.5 py-1 text-(length:--text-copy) text-ink ${FOCUS_RING}`;

const FOLDER_GLYPH_PATH = "M3 5a1 1 0 0 1 1-1h5l2.5 3H20a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 10h18";
const FOLDER_GLYPH_SIDE = 16;
let folderGlyphPath: Path2D | null = null;

function FolderGlyph() {
  folderGlyphPath ??= new Path2D(FOLDER_GLYPH_PATH);
  return (
    <Canvas
      accessibilityElementsHidden
      style={{ width: FOLDER_GLYPH_SIDE, height: FOLDER_GLYPH_SIDE, pointerEvents: "none" }}
      draw={(cx, box) => {
        cx.save();
        cx.scale(box.width / 24, box.height / 24);
        cx.strokeStyle = token("ink-dim");
        cx.lineWidth = 1.8;
        cx.lineCap = "round";
        cx.lineJoin = "round";
        cx.stroke(folderGlyphPath!);
        cx.restore();
      }}
    />
  );
}

const PATH_CACHE = new Map<string, Path2D>();

function cachedPath(d: string): Path2D {
  let path = PATH_CACHE.get(d);
  if (path === undefined) {
    path = new Path2D(d);
    PATH_CACHE.set(d, path);
  }
  return path;
}

const MINI_ICON_SIDE = 12;

const MINI_ICON_PATHS = {
  scan: "M20 10a8.2 8.2 0 0 0-14-4L3 9m0-5v5h5m-4 5a8.2 8.2 0 0 0 14 4l3-3m0 5v-5h-5",
  catalog: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  next: "m9 6 6 6-6 6",
  copy: "M8 8h12v13H8zM15 5V3H3v12h2",
  laptop: "M4 16V5h16v11M2 18h20l-1 2H3z",
  desk: "M4 5h16v12H4ZM2 20h20m-12 0h4",
  info: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 11v6m0-10v.4",
} as const;

export type MiniIconName = keyof typeof MINI_ICON_PATHS;

/** 12x12 token-only line icon ported from onboarding-p1.html `paths`. */
export function MiniIcon(props: {
  readonly name: MiniIconName;
  readonly tone?: "ink" | "ink-dim";
  readonly rotate?: number;
  readonly testID?: string;
}) {
  const path = cachedPath(MINI_ICON_PATHS[props.name]);
  return (
    <Canvas
      testID={props.testID}
      accessibilityElementsHidden
      style={{ width: MINI_ICON_SIDE, height: MINI_ICON_SIDE, pointerEvents: "none" }}
      draw={(cx, box) => {
        cx.save();
        cx.scale(box.width / 24, box.height / 24);
        if (props.rotate !== undefined) {
          cx.translate(12, 12);
          cx.rotate((props.rotate * Math.PI) / 180);
          cx.translate(-12, -12);
        }
        cx.strokeStyle = token(props.tone ?? "ink-dim");
        cx.lineWidth = 1.8;
        cx.lineCap = "round";
        cx.lineJoin = "round";
        cx.stroke(path);
        cx.restore();
      }}
    />
  );
}

/** Decorative glyph kept out of the accessibility tree; pair it with readable state text. */
export function DecorativeGlyph(props: {
  readonly glyph: string;
  readonly testID?: string;
  readonly class?: string;
}) {
  return (
    <Text testID={props.testID} accessibilityElementsHidden class={props.class}>
      {props.glyph}
    </Text>
  );
}

export interface SectionLabelProps {
  readonly label: string;
  readonly count?: number | string;
  readonly testID?: string;
}

/** Small group label shared by secondary modules. */
export function SectionLabel(props: SectionLabelProps): JSX.Element {
  return (
    <View testID={props.testID} class="flex-row items-center gap-2 px-1">
      <Text class="text-(length:--text-label) font-semibold text-ink-dim">{props.label}</Text>
      {props.count !== undefined ? (
        <Text class="text-(length:--text-label) text-ink-faint">{String(props.count)}</Text>
      ) : null}
    </View>
  );
}

export interface SettingsSectionProps {
  readonly title?: string;
  readonly subtitle?: string;
  readonly testID?: string;
  readonly actions?: ViewProps["children"];
  readonly children?: ViewProps["children"];
}

/** Card boundary on canvas-bg; nested rows use tone only (no cards-in-cards). */
export function SettingsSection(props: SettingsSectionProps): JSX.Element {
  return (
    <View testID={props.testID} class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3">
      {props.title !== undefined || props.actions !== undefined ? (
        <View class="flex-row items-start gap-2 px-1">
          <View class="min-w-0 flex-1 gap-0.5">
            {props.title !== undefined ? (
              <Text class="text-(length:--text-heading) font-semibold text-ink">{props.title}</Text>
            ) : null}
            {props.subtitle !== undefined ? (
              <Text class="text-(length:--text-label) text-ink-dim">{props.subtitle}</Text>
            ) : null}
          </View>
          {props.actions}
        </View>
      ) : null}
      {props.children}
    </View>
  );
}

export interface SettingsRowProps {
  readonly testID?: string;
  readonly class?: string;
  readonly children?: ViewProps["children"];
}

/** Nested row separated from its section card by surface-raised tone alone. */
export function SettingsRow(props: SettingsRowProps): JSX.Element {
  return (
    <View
      testID={props.testID}
      class={`min-h-11 flex-row items-center gap-3 rounded-(--radius-sm) bg-surface-raised px-3 py-2 ${props.class ?? ""}`}
    >
      {props.children}
    </View>
  );
}

export interface SegmentedTabsOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly testID?: string;
}

export interface SegmentedTabsProps<T extends string> {
  readonly options: readonly SegmentedTabsOption<T>[];
  readonly value: T;
  readonly onChange: (value: T) => void;
  readonly accessibilityLabel?: string;
  readonly testID?: string;
}

/** Native tab strip used by unified in-page settings and secondary modules. */
export function SegmentedTabs<T extends string>(props: SegmentedTabsProps<T>): JSX.Element {
  return (
    <View
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      class="flex-row items-center gap-0.5 self-start rounded-(--radius-sm) bg-canvas-bg p-0.5"
    >
      {props.options.map((option) => {
        const selected = option.value === props.value;
        return (
          <Button
            testID={option.testID}
            accessibilityState={{ selected }}
            onPress={() => props.onChange(option.value)}
            class={`min-h-6 items-center justify-center rounded-(--radius-xs) px-2.5 py-0.5 ${FOCUS_RING} ${
              selected ? "bg-surface-hover" : ""
            }`}
          >
            <Text class={`text-(length:--text-label) ${selected ? "font-semibold text-ink" : "text-ink-dim"}`}>
              {option.label}
            </Text>
          </Button>
        );
      })}
    </View>
  );
}

export interface ToggleRowProps {
  readonly testID: string;
  readonly label: string;
  readonly labelClassName?: string;
  readonly labelTestID?: string;
  readonly detail?: string;
  readonly lead?: ViewProps["children"];
  readonly state: string;
  readonly stateTestID?: string;
  readonly actionLabel: string;
  readonly toggleTestID: string;
  readonly checked: boolean;
  readonly accessibilityLabel: string;
  readonly disabled?: boolean;
  readonly onToggle: () => void;
}

/** Boolean setting row: current state reads on the left, the action verb on the right. */
export function ToggleRow(props: ToggleRowProps): JSX.Element {
  return (
    <SettingsRow testID={props.testID} class="flex-wrap">
      <View class="min-w-0 flex-1 gap-1">
        <View class="flex-row flex-wrap items-center gap-2">
          <Text
            testID={props.labelTestID}
            class={props.labelClassName ?? "w-24 shrink-0 text-(length:--text-label) text-ink-faint"}
          >
            {props.label}
          </Text>
          {props.lead}
          <Text testID={props.stateTestID} class="text-(length:--text-copy) text-ink-dim">
            {props.state}
          </Text>
        </View>
        {props.detail !== undefined ? (
          <Text class="text-(length:--text-label) text-ink-dim">{props.detail}</Text>
        ) : null}
      </View>
      <Button
        testID={props.toggleTestID}
        accessibilityLabel={props.accessibilityLabel}
        role="switch"
        accessibilityState={{ checked: props.checked }}
        disabled={props.disabled}
        onPress={props.onToggle}
        class={`min-h-7 items-center justify-center rounded-(--radius-full) border px-3 py-1 disabled:opacity-40 ${FOCUS_RING} ${
          props.checked ? "border-accent bg-bubble" : "border-edge-strong bg-surface"
        }`}
      >
        <Text
          class={`text-(length:--text-label) font-semibold ${
            props.checked ? "text-accent" : "text-ink-dim"
          }`}
        >
          {props.actionLabel}
        </Text>
      </Button>
    </SettingsRow>
  );
}

export interface DisclosureButtonProps {
  readonly testID: string;
  readonly label: string;
  readonly expanded: boolean;
  readonly onPress: () => void;
  readonly class?: string;
}

/** Disclosure trigger; the chevron stays out of the accessibility tree. */
export function DisclosureButton(props: DisclosureButtonProps): JSX.Element {
  return (
    <Button
      testID={props.testID}
      expanded={props.expanded}
      onPress={props.onPress}
      class={`w-full flex-row items-center justify-between gap-2 rounded-(--radius-sm) bg-surface-raised ${FOCUS_RING} ${props.class ?? ""}`}
    >
      <Text class="min-w-0 flex-1 text-left text-(length:--text-label) font-semibold text-ink-dim">
        {props.label}
      </Text>
      <View class="shrink-0 flex-row items-center gap-1">
        <Text class="text-(length:--text-label) text-ink-faint">
          {props.expanded ? "收起" : "展开"}
        </Text>
        <DecorativeGlyph
          glyph={props.expanded ? "▴" : "▾"}
          class="text-(length:--text-label) text-ink-faint"
        />
      </View>
    </Button>
  );
}

export function RepoMountPanel(props: RepoMountPanelProps) {
  const path = signal("");
  const repos = signal<readonly AttachedRepo[]>([]);
  const repoPaths = signal<Readonly<Record<string, string>>>({});
  const attachError = signal<string | null>(null);
  const rowErrors = signal<Readonly<Record<string, string | undefined>>>({});
  const chosenFactoryId = signal<string | null | undefined>(undefined);
  const newProjectName = signal("");
  const newProjectOpen = signal(false);
  const projectNotice = signal<{ readonly text: string; readonly tone: "success" | "error" } | null>(
    null,
  );
  const creatingProject = signal(false);
  const launchingFactoryId = signal<string | null>(null);
  const launchDraft = signal<{
    readonly factoryId: string;
    readonly repoHandle: string | null;
    readonly task: string;
  } | null>(null);
  const localFactories = signal<readonly { readonly id: string; readonly name: string }[]>([]);
  // detailMode undefined means a legacy caller (ForemanConsole/probes); explicit boolean is the in-shell page mode.
  const pageMode = () => props.detailMode !== undefined;
  const showDetail = () => props.detailMode === true;

  const allFactories = (): readonly { readonly id: string; readonly name: string }[] => {
    const base = props.factories ?? [];
    const ids = new Set(base.map((factory) => factory.id));
    return [...base, ...localFactories().filter((factory) => !ids.has(factory.id))];
  };

  const effectiveFactoryId = (): string | null => {
    const chosen = chosenFactoryId();
    if (chosen !== undefined) return chosen;
    return props.selectedFactoryId ?? allFactories()[0]?.id ?? null;
  };

  const bindingLabel = (repoHandle: string): string => {
    const factoryIdValue = props.hub?.repoBindingFor?.(repoHandle) ?? null;
    if (pageMode()) {
      if (factoryIdValue === null) return "未关联项目";
      const factory = allFactories().find((item) => item.id === factoryIdValue);
      if (!showDetail()) return `所属项目：${factory?.name ?? factoryIdValue}`;
      return factory !== undefined ? `所属项目：${factory.name} (${factoryIdValue})` : `所属项目：${factoryIdValue}`;
    }
    if (factoryIdValue === null) return "未绑定工厂";
    const factory = allFactories().find((item) => item.id === factoryIdValue);
    return factory !== undefined
      ? `绑定工厂：${factory.name} (${factoryIdValue})`
      : `绑定工厂：${factoryIdValue}`;
  };

  effect(() => {
    if (props.open === false || pageMode() || props.onClose === undefined) return;
    return keymap.bind("escape", () => props.onClose?.());
  });

  effect(() => {
    if (props.open === false) return;
    const hub = props.hub;
    untracked(() => {
      chosenFactoryId.set(undefined);
      attachError.set(null);
      rowErrors.set({});
      newProjectName.set("");
      newProjectOpen.set(false);
      projectNotice.set(null);
      creatingProject.set(false);
      launchingFactoryId.set(null);
      launchDraft.set(null);
      localFactories.set([]);
      repoPaths.set({});
      repos.set(hub?.listMountedRepos?.() ?? []);
    });
  });

  const setRowError = (handle: string, code: string | null): void => {
    rowErrors.set({
      ...rowErrors(),
      [handle]: code === null ? undefined : factoryRefusalText(code),
    });
  };

  const attach = async (): Promise<void> => {
    const hub = props.hub;
    const value = untracked(() => path()).trim();
    if (value === "") {
      attachError.set(factoryRefusalText("INVALID_INPUT"));
      return;
    }
    if (hub?.attachRepo === undefined) {
      attachError.set(factoryRefusalText("IO_FAILED"));
      return;
    }
    const factoryId = effectiveFactoryId();
    const result = await hub.attachRepo(
      value,
      factoryId === null ? undefined : (factoryId as FactoryId),
    );
    if (props.hub !== hub) return;
    if (!result.ok) {
      attachError.set(factoryRefusalText(result.code));
      return;
    }
    path.set("");
    attachError.set(null);
    repos.set([...(hub.listMountedRepos?.() ?? [...repos(), result.value])]);
    repoPaths.set({ ...repoPaths(), [result.value.repoHandle]: value });
  };

  const verify = async (handle: string): Promise<void> => {
    const hub = props.hub;
    if (hub?.verifyRepo === undefined) {
      setRowError(handle, "IO_FAILED");
      return;
    }
    const result = await hub.verifyRepo(handle);
    if (props.hub !== hub) return;
    if (!result.ok) {
      setRowError(handle, result.code);
      return;
    }
    setRowError(handle, null);
    const mounted = hub.listMountedRepos?.();
    repos.set(
      mounted !== undefined
        ? [...mounted]
        : repos().map((item) => (item.repoHandle === handle ? result.value : item)),
    );
  };

  const detach = async (handle: string): Promise<void> => {
    const hub = props.hub;
    if (hub?.detachRepo === undefined) {
      setRowError(handle, "IO_FAILED");
      return;
    }
    const result = await hub.detachRepo(handle);
    if (props.hub !== hub) return;
    if (!result.ok) {
      setRowError(handle, result.code);
      return;
    }
    setRowError(handle, null);
    const mounted = hub.listMountedRepos?.();
    repos.set((mounted ?? repos()).filter((item) => item.repoHandle !== handle));
    const nextPaths = { ...repoPaths() };
    delete nextPaths[handle];
    repoPaths.set(nextPaths);
  };

  const createProject = async (): Promise<void> => {
    const name = newProjectName().trim();
    if (name === "") {
      projectNotice.set({ text: "请输入项目名称", tone: "error" });
      return;
    }
    const hub = props.hub;
    const create = hub?.createFactory;
    if (hub === null || typeof create !== "function") {
      projectNotice.set({
        text: "新建项目暂不可用：当前连接未提供创建项目接口",
        tone: "error",
      });
      return;
    }
    if (creatingProject()) return;
    creatingProject.set(true);
    projectNotice.set(null);
    try {
      const created = await create.call(hub, name);
      if (props.hub !== hub) return;
      if (created === null || created === undefined) {
        projectNotice.set({ text: "新建项目未完成，请稍后重试", tone: "error" });
        return;
      }
      localFactories.set([...localFactories(), { id: created.id, name: created.name }]);
      chosenFactoryId.set(created.id);
      newProjectName.set("");
      newProjectOpen.set(false);
      projectNotice.set({
        text: pageMode()
          ? `已创建项目「${created.name}」，当前已选为关联目录的目标项目`
          : `已创建项目「${created.name}」，当前已选为目录挂载目标`,
        tone: "success",
      });
      await props.onFactoryCreated?.();
    } catch {
      projectNotice.set({ text: "新建项目未完成，请稍后重试", tone: "error" });
    } finally {
      creatingProject.set(false);
    }
  };

  const openLaunchDraft = (group: RepoProjectGroup): void => {
    projectNotice.set(null);
    const current = launchDraft();
    launchDraft.set(
      current?.factoryId === group.factoryId
        ? current
        : {
            factoryId: group.factoryId,
            repoHandle: group.repos[0]?.repoHandle ?? null,
            task: `新开工头推进项目「${group.factoryName}」任务`,
          },
    );
  };

  const launchOrche = async (factoryId: string, repoHandle: string | undefined, task: string): Promise<void> => {
    if (launchingFactoryId() !== null) return;
    const trimmedTask = task.trim();
    if (trimmedTask === "") {
      projectNotice.set({ text: "请先填写开工任务内容", tone: "error" });
      return;
    }
    const trimmedRepoHandle = repoHandle?.trim() ?? "";
    if (trimmedRepoHandle === "") {
      projectNotice.set({ text: ZERO_REPO_LAUNCH_COPY, tone: "error" });
      return;
    }
    const hub = props.hub;
    launchingFactoryId.set(factoryId);
    projectNotice.set(null);
    try {
      const outcome = await executeLaunchOrche({
        hub,
        factoryId,
        repoHandle: trimmedRepoHandle,
        task: trimmedTask,
        onFallbackLaunchOrche: props.onFallbackLaunchOrche,
      });
      if (props.hub !== hub) return;
      projectNotice.set({
        text: outcome.notice,
        tone: outcome.launched ? "success" : "error",
      });
      if (outcome.clearDraft) launchDraft.set(null);
    } finally {
      launchingFactoryId.set(null);
    }
  };

  const renderLaunchDraft = (group: RepoProjectGroup) => {
    const draft = launchDraft();
    if (draft === null || draft.factoryId !== group.factoryId) return null;
    const targetRepoHandle = () => resolveLaunchRepoHandle(group.repos, launchDraft()?.repoHandle);
    const dispatchNotice = () => {
      const raw = props.engineDispatchNotice;
      return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;
    };
    return (
      <View
        testID={`repo-launch-draft-${group.factoryId}`}
        class="gap-2 border-t border-edge bg-surface-raised px-3 py-2.5"
      >
        <Text class="text-(length:--text-label) font-semibold text-ink">确认新开工头任务与关联目录</Text>
        {dispatchNotice() !== null ? (
          <Text
            testID={`repo-launch-engine-notice-${group.factoryId}`}
            class="text-(length:--text-label) text-warn"
          >
            {dispatchNotice()}
          </Text>
        ) : null}
        {group.repos.length > 0 ? (
          <View class="flex-row flex-wrap items-center gap-1.5">
            <Text class="text-(length:--text-label) text-ink-dim">目标关联目录</Text>
            {group.repos.map((repo) => {
              const isTarget = () => targetRepoHandle() === repo.repoHandle;
              return (
                <Button
                  testID={`repo-launch-dir-${group.factoryId}-${repo.repoHandle}`}
                  accessibilityState={{ selected: isTarget() }}
                  onPress={() => {
                    const current = launchDraft();
                    if (current !== null) launchDraft.set({ ...current, repoHandle: repo.repoHandle });
                  }}
                  class={`min-h-6 items-center justify-center rounded-(--radius-full) border px-2.5 py-0.5 ${FOCUS_RING} ${
                    isTarget() ? "border-accent bg-bubble" : "border-edge bg-surface"
                  }`}
                >
                  <Text class={`text-(length:--text-label) ${isTarget() ? "font-semibold text-accent" : "text-ink-dim"}`}>
                    {repo.displayName}
                  </Text>
                </Button>
              );
            })}
          </View>
        ) : (
          <Text testID={`repo-launch-empty-${group.factoryId}`} class="text-(length:--text-label) text-warn">
            {ZERO_REPO_LAUNCH_COPY}
          </Text>
        )}
        <Input
          testID={`repo-launch-task-${group.factoryId}`}
          accessibilityLabel="新开工头任务"
          value={draft.task}
          placeholder="输入工头要推进的任务"
          onChange={(event) => {
            const current = launchDraft();
            if (current !== null) launchDraft.set({ ...current, task: event.value });
          }}
          class={`min-h-8 min-w-0 rounded-(--radius-xs) border border-edge-strong bg-code-bg px-2 py-1 text-(length:--text-label) text-ink ${FOCUS_RING}`}
        />
        <View class="flex-row items-center gap-2">
          <Button
            testID={`repo-launch-confirm-${group.factoryId}`}
            disabled={
              launchingFactoryId() !== null ||
              group.repos.length === 0 ||
              targetRepoHandle() === null ||
              draft.task.trim() === ""
            }
            onPress={() => {
              const current = launchDraft();
              if (current === null) return;
              const selectedHandle = resolveLaunchRepoHandle(group.repos, current.repoHandle);
              void launchOrche(current.factoryId, selectedHandle ?? undefined, current.task);
            }}
            class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-accent bg-bubble px-3 py-1 disabled:opacity-40 ${FOCUS_RING}`}
          >
            <Text class="text-(length:--text-label) font-semibold text-accent">
              {launchingFactoryId() === group.factoryId ? "发起中..." : "确认开工"}
            </Text>
          </Button>
          <Button
            testID={`repo-launch-cancel-${group.factoryId}`}
            onPress={() => launchDraft.set(null)}
            class={SECONDARY_BUTTON}
          >
            <Text class="text-(length:--text-label) text-ink">取消</Text>
          </Button>
        </View>
      </View>
    );
  };

  const renderRepoRow = (repo: AttachedRepo) => (
    <View
      testID={`repo-row-${repo.repoHandle}`}
      class="gap-2 border-t border-edge bg-surface-raised px-3 py-2.5"
    >
      <View class="flex-row items-center gap-3">
        <FolderGlyph />
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-(length:--text-copy) font-semibold text-ink">{repo.displayName}</Text>
          <Text class="text-(length:--text-label) text-ink-faint">
            {repoPaths()[repo.repoHandle] ?? "本机选择的文件夹"}
          </Text>
          <Text testID={`repo-binding-${repo.repoHandle}`} class="text-(length:--text-label) text-ink-dim">
            {bindingLabel(repo.repoHandle)}
          </Text>
        </View>
        <View class="flex-row shrink-0 items-center gap-1.5">
          <DecorativeGlyph glyph="✓" class="text-(length:--text-label) font-semibold text-positive" />
          <Text class="text-(length:--text-label) font-semibold text-positive">已关联</Text>
        </View>
      </View>
      {showDetail() ? (
        <View class="gap-2">
          <View class="flex-row flex-wrap items-center gap-2">
            <Text testID={`repo-detail-${repo.repoHandle}`} class="text-(length:--text-label) text-ink-dim">
              {`${repo.defaultBranch} · ${repo.headCommit}`}
            </Text>
            {repo.ignoresMstar ? (
              <Text testID="repo-gitignore-ok" class="text-(length:--text-label) text-positive">
                已忽略 .mstar/
              </Text>
            ) : (
              <Text testID="repo-gitignore-missing" class="text-(length:--text-label) text-warn">
                未忽略 .mstar/
              </Text>
            )}
          </View>
          {rowErrors()[repo.repoHandle] !== undefined ? (
            <Text testID={`repo-error-${repo.repoHandle}`} role="alert" class="text-(length:--text-label) text-danger">
              {rowErrors()[repo.repoHandle]}
            </Text>
          ) : null}
          <View class="flex-row gap-2">
            <Button
              testID={`repo-verify-${repo.repoHandle}`}
              onPress={() => void verify(repo.repoHandle)}
              class={SECONDARY_BUTTON}
            >
              <Text class="text-(length:--text-label) text-ink">校验</Text>
            </Button>
            <Button
              testID={`repo-detach-${repo.repoHandle}`}
              onPress={() => void detach(repo.repoHandle)}
              class={SECONDARY_BUTTON}
            >
              <Text class="text-(length:--text-label) text-ink">卸载</Text>
            </Button>
          </View>
        </View>
      ) : null}
    </View>
  );

  const projectGroups = (): RepoProjectGrouping => {
    const hub = props.hub;
    return groupMountedReposByProject({
      repos: repos(),
      factories: allFactories(),
      bindingFor: (handle) => hub?.repoBindingFor?.(handle) ?? null,
      ...(props.orchestratorCounts !== undefined ? { orchestratorCounts: props.orchestratorCounts } : {}),
    });
  };

  return (
    <>
      {props.open !== false ? (
        <View
          testID="repo-mount-panel"
          accessibilityLabel="项目与关联目录"
          class="absolute left-0 right-0 top-0 bottom-0 flex-col bg-canvas-bg"
        >
          <Scroll testID="repo-mount-scroll" class="min-h-0 flex-1" contentClass="items-center px-4 py-5">
            <View class="w-full max-w-[920px] gap-4">
              <View class="flex-row items-center gap-3">
                <View class="min-w-0 flex-1 gap-0.5">
                  <Text class="text-(length:--text-title) font-semibold text-ink">项目</Text>
                  <Text class="text-(length:--text-label) text-ink-dim">
                    {allFactories().length > 0
                      ? `${allFactories().length} 个项目 · ${repos().length} 个关联目录`
                      : "先创建项目，再关联目录。"}
                  </Text>
                </View>
                <View class="flex-row items-center gap-2">
                  {!pageMode() && props.onClose !== undefined ? (
                    <Button
                      testID="repo-panel-close"
                      onPress={() => props.onClose?.()}
                      class={SECONDARY_BUTTON}
                    >
                      <Text class="text-(length:--text-label) text-ink">返回</Text>
                    </Button>
                  ) : null}
                  {newProjectOpen() ? null : (
                    <Button
                      testID="repo-new-project"
                      onPress={() => {
                        newProjectOpen.set(true);
                        projectNotice.set(null);
                      }}
                      class={PRIMARY_BUTTON}
                    >
                      <Text class="text-(length:--text-label) font-semibold text-primary-ink">+ 新建项目</Text>
                    </Button>
                  )}
                </View>
              </View>

              {projectNotice() !== null && projectNotice()!.tone === "error" ? (
                <Text testID="repo-project-notice" role="alert" class="text-(length:--text-label) text-danger">
                  {projectNotice()!.text}
                </Text>
              ) : projectNotice() !== null ? (
                <Text testID="repo-project-notice" class="text-(length:--text-label) text-positive">
                  {projectNotice()!.text}
                </Text>
              ) : null}

              {newProjectOpen() ? (
                <SettingsSection title="新建项目" subtitle="创建项目后，再把关联目录关联到它。">
                  <SettingsRow class="flex-wrap">
                    <Input
                      testID="repo-new-project-input"
                      accessibilityLabel="项目名称"
                      value={newProjectName()}
                      placeholder="输入项目名称，例如移动端改版"
                      onChange={(event) => newProjectName.set(event.value)}
                      onSubmit={() => void createProject()}
                      class={`min-h-9 min-w-0 flex-1 rounded-(--radius-xs) border border-edge-strong bg-code-bg px-2.5 py-1 text-(length:--text-label) text-ink ${FOCUS_RING}`}
                    />
                    <Button
                      testID="repo-create-project"
                      disabled={creatingProject()}
                      onPress={() => void createProject()}
                      class={PRIMARY_BUTTON}
                    >
                      <Text class="text-(length:--text-label) font-semibold text-primary-ink">
                        {creatingProject() ? "创建中..." : "创建项目"}
                      </Text>
                    </Button>
                    <Button
                      testID="repo-cancel-new-project"
                      onPress={() => {
                        newProjectOpen.set(false);
                        newProjectName.set("");
                        projectNotice.set(null);
                      }}
                      class={SECONDARY_BUTTON}
                    >
                      <Text class="text-(length:--text-label) text-ink">取消</Text>
                    </Button>
                  </SettingsRow>
                </SettingsSection>
              ) : null}

              <SettingsSection testID="repo-attach-section" title="关联目录">
                <View class="flex-row items-center gap-1.5 px-1">
                  <MiniIcon name="info" />
                  <Text class="text-(length:--text-label) text-ink-dim">
                    输入本机文件夹的完整路径（例如 ~/Developer/atlas/desktop），确认后关联到项目。
                  </Text>
                </View>
                <View testID="repo-factory-selector" class="flex-row flex-wrap items-center gap-1.5 px-1">
                  <Text class="text-(length:--text-label) text-ink-dim">
                    {pageMode() ? "关联到项目" : "绑定工厂"}
                  </Text>
                  {allFactories().map((factory) => {
                    const isSelected = effectiveFactoryId() === factory.id;
                    return (
                      <Button
                        testID={`repo-bind-factory-${factory.id}`}
                        accessibilityState={{ selected: isSelected }}
                        onPress={() => chosenFactoryId.set(factory.id)}
                        class={`min-h-6 items-center justify-center rounded-(--radius-full) border px-2.5 py-0.5 ${FOCUS_RING} ${
                          isSelected ? "border-accent bg-bubble" : "border-edge bg-surface-raised"
                        }`}
                      >
                        <Text
                          class={`text-(length:--text-label) ${
                            isSelected ? "font-semibold text-accent" : "text-ink-dim"
                          }`}
                        >
                          {factory.name}
                        </Text>
                      </Button>
                    );
                  })}
                  <Button
                    testID="repo-bind-factory-none"
                    accessibilityState={{ selected: effectiveFactoryId() === null }}
                    onPress={() => chosenFactoryId.set(null)}
                    class={`min-h-6 items-center justify-center rounded-(--radius-full) border px-2.5 py-0.5 ${FOCUS_RING} ${
                      effectiveFactoryId() === null ? "border-accent bg-bubble" : "border-edge bg-surface-raised"
                    }`}
                  >
                    <Text
                      class={`text-(length:--text-label) ${
                        effectiveFactoryId() === null ? "font-semibold text-accent" : "text-ink-dim"
                      }`}
                    >
                      {pageMode() ? "暂不关联" : "不绑定"}
                    </Text>
                  </Button>
                </View>
                <SettingsRow class="min-h-14">
                  <Input
                    testID="repo-path-input"
                    accessibilityLabel="关联目录路径"
                    value={path()}
                    placeholder="输入关联目录路径，例如 ~/Developer/atlas/desktop"
                    onChange={(event) => path.set(event.value)}
                    onSubmit={() => void attach()}
                    class={INPUT_CLASS}
                  />
                  <Button testID="repo-attach" onPress={() => void attach()} class={SECONDARY_BUTTON}>
                    <Text class="text-(length:--text-label) font-semibold text-ink">确认关联</Text>
                  </Button>
                </SettingsRow>
                {attachError() !== null ? (
                  <Text testID="repo-mount-error" role="alert" class="text-(length:--text-label) text-danger">
                    {attachError()}
                  </Text>
                ) : null}
              </SettingsSection>

              {projectGroups().groups.map((group) => (
                <SettingsSection testID={`repo-project-group-${group.factoryId}`}>
                  <View class="flex-row flex-wrap items-center gap-2 px-1">
                    <View class="min-w-0 flex-1 flex-row items-center gap-2">
                      <FolderGlyph />
                      <View class="min-w-0 flex-1 gap-0.5">
                        <Text class="text-(length:--text-heading) font-semibold text-ink">
                          {group.factoryName}
                        </Text>
                        <Text
                          testID={`repo-project-counts-${group.factoryId}`}
                          class="text-(length:--text-label) text-ink-dim"
                        >
                          {pageMode()
                            ? `${group.repos.length} 个关联目录 · ${group.orchestratorCount} 个工头`
                            : `${group.repos.length} 目录 · ${group.orchestratorCount} 工头`}
                        </Text>
                      </View>
                    </View>
                    <View class="flex-row items-center gap-2">
                      <Button
                        testID={`repo-attach-target-${group.factoryId}`}
                        onPress={() => {
                          chosenFactoryId.set(group.factoryId);
                          projectNotice.set({
                            text: pageMode()
                              ? `关联目标已设为「${group.factoryName}」，输入路径后点击确认关联`
                              : `目录挂载目标已设为「${group.factoryName}」，输入路径后点击挂载仓库`,
                            tone: "success",
                          });
                        }}
                        class={SECONDARY_BUTTON}
                      >
                        <Text class="text-(length:--text-label) text-ink">关联目录</Text>
                      </Button>
                      <Button
                        testID={`repo-launch-orche-${group.factoryId}`}
                        disabled={launchingFactoryId() !== null}
                        onPress={() => openLaunchDraft(group)}
                        class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-3 py-1 disabled:opacity-40 ${FOCUS_RING}`}
                      >
                        <Text class="text-(length:--text-label) font-semibold text-ink">+ 新开工头</Text>
                      </Button>
                    </View>
                  </View>
                  {renderLaunchDraft(group)}
                  {group.repos.length > 0 ? group.repos.map((repo) => renderRepoRow(repo)) : null}
                </SettingsSection>
              ))}

              {projectGroups().unboundRepos.length > 0 ? (
                <SettingsSection testID="repo-project-unbound">
                  <View class="flex-row items-center gap-2 px-1">
                    <Text class="text-(length:--text-heading) font-semibold text-ink">
                      未关联项目的关联目录
                    </Text>
                    <Text class="text-(length:--text-label) text-ink-faint">
                      {projectGroups().unboundRepos.length}
                    </Text>
                  </View>
                  {projectGroups().unboundRepos.map((repo) => renderRepoRow(repo))}
                </SettingsSection>
              ) : null}

              {allFactories().length === 0 || repos().length === 0 ? (
                <View
                  testID="repo-empty"
                  class="min-h-14 items-center justify-center gap-2 rounded-(--radius-md) border border-edge bg-surface px-4 py-5"
                >
                  <FolderGlyph />
                  {allFactories().length === 0 ? (
                    <View testID="repo-empty-projects" class="items-center gap-1">
                      <Text class="text-(length:--text-heading) font-semibold text-ink">还没有项目</Text>
                      <Text class="text-(length:--text-label) text-ink-dim">
                        先创建项目，再输入路径关联目录。
                      </Text>
                    </View>
                  ) : (
                    <View class="items-center gap-1">
                      <Text class="text-(length:--text-heading) font-semibold text-ink">还没有关联目录</Text>
                      <Text class="text-(length:--text-label) text-ink-dim">
                        输入本机文件夹路径并确认关联，就可以把任务交给工头。
                      </Text>
                    </View>
                  )}
                </View>
              ) : null}
            </View>
          </Scroll>
        </View>
      ) : null}
    </>
  );
}
