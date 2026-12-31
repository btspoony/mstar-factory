import { Scroll, Text, View, effect, keymap, signal, untracked } from "nsh";
import { Button, Input } from "nsh/base";
import type { AttachedRepo } from "../factory-exec";
import type { FactoryId } from "../../../../packages/node/src/domain/ids.ts";
import type { SingleProcessHub } from "../single-process-hub";
import { factoryRefusalText } from "../console-state";
import type { SceneHubV08Extensions } from "../console-state-ports";

interface RepoMountPanelProps {
  readonly hub: SingleProcessHub | null;
  readonly open: boolean;
  readonly factories?: readonly { readonly id: string; readonly name: string }[];
  readonly selectedFactoryId?: string | null;
  readonly orchestratorCounts?: Readonly<Record<string, number>>;
  readonly onFactoryCreated?: () => void | Promise<void>;
  readonly onFallbackLaunchOrche?: (factoryId: string) => void;
  readonly engineDispatchNotice?: string | null;
  readonly onClose: () => void;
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

const focusRing = "focus-visible:ring-2 focus-visible:ring-focus";
const secondaryButton = `min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge-strong px-3 py-1 ${focusRing}`;

export function RepoMountPanel(props: RepoMountPanelProps) {
  const path = signal("");
  const repos = signal<readonly AttachedRepo[]>([]);
  const attachError = signal<string | null>(null);
  const rowErrors = signal<Readonly<Record<string, string | undefined>>>({});
  const chosenFactoryId = signal<string | null | undefined>(undefined);
  const newProjectName = signal("");
  const projectNotice = signal<string | null>(null);
  const creatingProject = signal(false);
  const launchingFactoryId = signal<string | null>(null);
  const launchDraft = signal<{
    readonly factoryId: string;
    readonly repoHandle: string | null;
    readonly task: string;
  } | null>(null);
  const localFactories = signal<readonly { readonly id: string; readonly name: string }[]>([]);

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
    if (factoryIdValue === null) return "未绑定工厂";
    const factory = allFactories().find((item) => item.id === factoryIdValue);
    return factory !== undefined
      ? `绑定工厂：${factory.name} (${factoryIdValue})`
      : `绑定工厂：${factoryIdValue}`;
  };

  effect(() => {
    if (!props.open) return;
    return keymap.bind("escape", () => props.onClose());
  });

  effect(() => {
    if (!props.open) return;
    const hub = props.hub;
    untracked(() => {
      chosenFactoryId.set(undefined);
      attachError.set(null);
      rowErrors.set({});
      newProjectName.set("");
      projectNotice.set(null);
      creatingProject.set(false);
      launchingFactoryId.set(null);
      launchDraft.set(null);
      localFactories.set([]);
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
  };

  const createProject = async (): Promise<void> => {
    const name = newProjectName().trim();
    if (name === "") {
      projectNotice.set("请输入项目名称");
      return;
    }
    const hub = props.hub;
    const create = hub?.createFactory;
    if (hub === null || typeof create !== "function") {
      projectNotice.set("新建项目暂不可用：当前连接未提供创建项目接口");
      return;
    }
    if (creatingProject()) return;
    creatingProject.set(true);
    projectNotice.set(null);
    try {
      const created = await create.call(hub, name);
      if (props.hub !== hub) return;
      if (created === null || created === undefined) {
        projectNotice.set("新建项目未完成，请稍后重试");
        return;
      }
      localFactories.set([...localFactories(), { id: created.id, name: created.name }]);
      chosenFactoryId.set(created.id);
      newProjectName.set("");
      projectNotice.set(`已创建项目「${created.name}」，当前已选为目录挂载目标`);
      await props.onFactoryCreated?.();
    } catch {
      projectNotice.set("新建项目未完成，请稍后重试");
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
      projectNotice.set("请先填写开工任务内容");
      return;
    }
    const trimmedRepoHandle = repoHandle?.trim() ?? "";
    if (trimmedRepoHandle === "") {
      projectNotice.set(ZERO_REPO_LAUNCH_COPY);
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
      projectNotice.set(outcome.notice);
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
        class="gap-2 rounded-(--radius-sm) border border-edge bg-surface-raised p-3"
      >
        <Text class="text-(length:--text-label) font-semibold text-ink">确认新开工头任务与目录</Text>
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
            <Text class="text-(length:--text-label) text-ink-dim">目标目录</Text>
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
                  class={`min-h-7 items-center justify-center rounded-(--radius-full) border px-2.5 py-0.5 ${focusRing} ${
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
          class={`min-h-8 min-w-0 rounded-(--radius-sm) border border-edge-strong bg-surface px-2 py-1 text-(length:--text-label) text-ink ${focusRing}`}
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
            class={`min-h-8 items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1 disabled:opacity-40 ${focusRing}`}
          >
            <Text class="text-(length:--text-label) font-semibold text-primary-ink">
              {launchingFactoryId() === group.factoryId ? "发起中..." : "确认开工"}
            </Text>
          </Button>
          <Button
            testID={`repo-launch-cancel-${group.factoryId}`}
            onPress={() => launchDraft.set(null)}
            class={secondaryButton}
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
      class="gap-2 rounded-(--radius-md) border border-edge bg-surface-raised p-3"
    >
      <View class="flex-row items-center gap-2">
        <Text class="min-w-0 flex-1 text-(length:--text-copy) font-semibold text-ink">
          {repo.displayName}
        </Text>
        <Text class="text-(length:--text-label) text-ink-dim">{repo.defaultBranch}</Text>
      </View>
      <Text class="text-(length:--text-label) text-ink-faint">{repo.headCommit}</Text>
      <Text
        testID={`repo-binding-${repo.repoHandle}`}
        class="text-(length:--text-label) text-ink-dim"
      >
        {bindingLabel(repo.repoHandle)}
      </Text>
      {repo.ignoresMstar ? (
        <Text testID="repo-gitignore-ok" class="text-(length:--text-label) text-ink-dim">
          已忽略 .mstar/
        </Text>
      ) : (
        <Text testID="repo-gitignore-missing" class="text-(length:--text-label) text-warn">
          未忽略 .mstar/
        </Text>
      )}
      {rowErrors()[repo.repoHandle] !== undefined ? (
        <Text
          testID={`repo-error-${repo.repoHandle}`}
          class="text-(length:--text-label) text-warn"
        >
          {rowErrors()[repo.repoHandle]}
        </Text>
      ) : null}
      <View class="flex-row gap-2">
        <Button
          testID={`repo-verify-${repo.repoHandle}`}
          onPress={() => void verify(repo.repoHandle)}
          class={secondaryButton}
        >
          <Text class="text-(length:--text-label) text-ink">校验</Text>
        </Button>
        <Button
          testID={`repo-detach-${repo.repoHandle}`}
          onPress={() => void detach(repo.repoHandle)}
          class={secondaryButton}
        >
          <Text class="text-(length:--text-label) text-ink">卸载</Text>
        </Button>
      </View>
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
      {props.open ? (
        <View
          testID="repo-mount-panel"
          role="dialog"
          accessibilityLabel="挂载代码仓库"
          class="absolute left-0 right-0 top-0 bottom-0 flex-col bg-surface"
        >
          <View class="flex-row items-center gap-2 border-b border-edge px-4 py-3">
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-(length:--text-heading) font-semibold text-ink">仓库管理</Text>
              <Text class="text-(length:--text-label) text-ink-dim">1 个项目可挂多个目录，目录下可同时运行多个工头</Text>
            </View>
            <Button testID="repo-panel-close" onPress={props.onClose} class={secondaryButton}>
              <Text class="text-(length:--text-label) text-ink">关闭</Text>
            </Button>
          </View>

          <View class="gap-2 border-b border-edge px-4 py-3">
            <View testID="repo-factory-selector" class="flex-row flex-wrap items-center gap-1.5">
              <Text class="text-(length:--text-label) text-ink-dim">绑定工厂</Text>
              {allFactories().map((factory) => {
                const isSelected = effectiveFactoryId() === factory.id;
                return (
                  <Button
                    testID={`repo-bind-factory-${factory.id}`}
                    accessibilityState={{ selected: isSelected }}
                    onPress={() => chosenFactoryId.set(factory.id)}
                    class={`min-h-7 items-center justify-center rounded-(--radius-full) border px-2.5 py-0.5 ${focusRing} ${
                      isSelected ? "border-accent bg-bubble" : "border-edge bg-surface"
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
                class={`min-h-7 items-center justify-center rounded-(--radius-full) border px-2.5 py-0.5 ${focusRing} ${
                  effectiveFactoryId() === null ? "border-accent bg-bubble" : "border-edge bg-surface"
                }`}
              >
                <Text
                  class={`text-(length:--text-label) ${
                    effectiveFactoryId() === null ? "font-semibold text-accent" : "text-ink-dim"
                  }`}
                >
                  不绑定
                </Text>
              </Button>
            </View>
            <View class="flex-row gap-2">
              <Input
                testID="repo-path-input"
                accessibilityLabel="仓库路径"
                value={path()}
                placeholder="输入仓库根目录路径"
                onChange={(event) => path.set(event.value)}
                onSubmit={() => void attach()}
                class={`min-h-9 min-w-0 flex-1 rounded-(--radius-sm) border border-edge-strong bg-surface px-2 py-1 text-(length:--text-copy) text-ink ${focusRing}`}
              />
              <Button
                testID="repo-attach"
                onPress={() => void attach()}
                class={`min-h-9 items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1 ${focusRing}`}
              >
                <Text class="text-(length:--text-label) font-semibold text-primary-ink">挂载仓库</Text>
              </Button>
            </View>
            <View class="flex-row gap-2">
              <Input
                testID="repo-new-project-input"
                accessibilityLabel="新建项目名称"
                value={newProjectName()}
                placeholder="输入新项目名"
                onChange={(event) => newProjectName.set(event.value)}
                onSubmit={() => void createProject()}
                class={`min-h-8 min-w-0 flex-1 rounded-(--radius-sm) border border-edge-strong bg-surface px-2 py-1 text-(length:--text-label) text-ink ${focusRing}`}
              />
              <Button
                testID="repo-create-project"
                disabled={creatingProject()}
                onPress={() => void createProject()}
                class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-accent bg-surface px-3 py-1 disabled:opacity-40 ${focusRing}`}
              >
                <Text class="text-(length:--text-label) font-semibold text-accent">
                  {creatingProject() ? "创建中..." : "新建项目"}
                </Text>
              </Button>
            </View>
            {attachError() !== null ? (
              <Text testID="repo-mount-error" class="text-(length:--text-label) text-warn">
                {attachError()}
              </Text>
            ) : null}
            {projectNotice() !== null ? (
              <Text testID="repo-project-notice" class="text-(length:--text-label) text-ink-dim">
                {projectNotice()}
              </Text>
            ) : null}
          </View>

          <Scroll testID="repo-mount-scroll" class="flex-1" contentClass="gap-3 px-4 py-3">
            {projectGroups().groups.map((group) => (
              <View
                testID={`repo-project-group-${group.factoryId}`}
                class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3"
              >
                <View class="flex-row flex-wrap items-center gap-2">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-(length:--text-copy) font-semibold text-ink">{group.factoryName}</Text>
                    <Text
                      testID={`repo-project-counts-${group.factoryId}`}
                      class="text-(length:--text-label) text-ink-dim"
                    >
                      {`${group.repos.length} 目录 · ${group.orchestratorCount} 工头`}
                    </Text>
                  </View>
                  <Button
                    testID={`repo-attach-target-${group.factoryId}`}
                    onPress={() => {
                      chosenFactoryId.set(group.factoryId);
                      projectNotice.set(`目录挂载目标已设为「${group.factoryName}」，输入路径后点击挂载仓库`);
                    }}
                    class={secondaryButton}
                  >
                    <Text class="text-(length:--text-label) text-ink">挂载目录</Text>
                  </Button>
                  <Button
                    testID={`repo-launch-orche-${group.factoryId}`}
                    disabled={launchingFactoryId() !== null}
                    onPress={() => openLaunchDraft(group)}
                    class={`min-h-8 items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1 disabled:opacity-40 ${focusRing}`}
                  >
                    <Text class="text-(length:--text-label) font-semibold text-primary-ink">+ 新开工头</Text>
                  </Button>
                </View>
                {renderLaunchDraft(group)}
                {group.repos.length > 0 ? group.repos.map((repo) => renderRepoRow(repo)) : null}
              </View>
            ))}
            {projectGroups().unboundRepos.length > 0 ? (
              <View
                testID="repo-project-unbound"
                class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3"
              >
                <Text class="text-(length:--text-copy) font-semibold text-ink">未绑定项目的目录</Text>
                {projectGroups().unboundRepos.map((repo) => renderRepoRow(repo))}
              </View>
            ) : null}
            {repos().length === 0 ? (
              <Text testID="repo-empty" class="py-4 text-(length:--text-copy) text-ink-dim">
                还没有挂载仓库
              </Text>
            ) : null}
          </Scroll>
        </View>
      ) : null}
    </>
  );
}
