import { Scroll, Text, View, effect, keymap, signal, untracked } from "nsh";
import { Button, Input } from "nsh/base";
import type { AttachedRepo } from "../factory-exec";
import type { FactoryId } from "../../../../packages/node/src/domain/ids.ts";
import type { SingleProcessHub } from "../single-process-hub";
import { factoryRefusalText } from "../console-state";

interface RepoMountPanelProps {
  readonly hub: SingleProcessHub | null;
  readonly open: boolean;
  readonly factories?: readonly { readonly id: string; readonly name: string }[];
  readonly selectedFactoryId?: string | null;
  readonly onClose: () => void;
}

const focusRing = "focus-visible:ring-2 focus-visible:ring-focus";
const secondaryButton = `min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge-strong px-3 py-1 ${focusRing}`;

export function RepoMountPanel(props: RepoMountPanelProps) {
  const path = signal("");
  const repos = signal<readonly AttachedRepo[]>([]);
  const attachError = signal<string | null>(null);
  const rowErrors = signal<Readonly<Record<string, string | undefined>>>({});
  const chosenFactoryId = signal<string | null | undefined>(undefined);

  const effectiveFactoryId = (): string | null => {
    const chosen = chosenFactoryId();
    if (chosen !== undefined) return chosen;
    return props.selectedFactoryId ?? props.factories?.[0]?.id ?? null;
  };

  const bindingLabel = (repoHandle: string): string => {
    const factoryIdValue = props.hub?.repoBindingFor?.(repoHandle) ?? null;
    if (factoryIdValue === null) return "未绑定工厂";
    const factory = props.factories?.find((item) => item.id === factoryIdValue);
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
              <Text class="text-(length:--text-heading) font-semibold text-ink">挂载代码仓库</Text>
              <Text class="text-(length:--text-label) text-ink-dim">
                挂载本机 Git 仓库后，工厂可以在独立工作树中运行任务
              </Text>
            </View>
            <Button testID="repo-panel-close" onPress={props.onClose} class={secondaryButton}>
              <Text class="text-(length:--text-label) text-ink">关闭</Text>
            </Button>
          </View>

          <View class="gap-2 border-b border-edge px-4 py-3">
            <View testID="repo-factory-selector" class="flex-row flex-wrap items-center gap-1.5">
              <Text class="text-(length:--text-label) text-ink-dim">绑定工厂</Text>
              {(props.factories ?? []).map((factory) => {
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
                <Text class="text-(length:--text-label) font-semibold text-primary-ink">挂载</Text>
              </Button>
            </View>
            {attachError() !== null ? (
              <Text testID="repo-mount-error" class="text-(length:--text-label) text-warn">
                {attachError()}
              </Text>
            ) : null}
          </View>

          <Scroll testID="repo-mount-scroll" class="flex-1" contentClass="gap-3 px-4 py-3">
            {repos().length === 0 ? (
              <Text testID="repo-empty" class="py-4 text-(length:--text-copy) text-ink-dim">
                还没有挂载仓库
              </Text>
            ) : (
              repos().map((repo) => (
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
              ))
            )}
          </Scroll>
        </View>
      ) : null}
    </>
  );
}
