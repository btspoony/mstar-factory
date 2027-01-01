import { Text, View, mount, signal } from "nsh";
import { Button } from "nsh/base";
import { Window } from "nsh/desktop";
import { createBus } from "../../../../packages/hub/src/bus.ts";
import type { AttachedRepo } from "../factory-exec";
import type { FactoryId } from "../../../../packages/node/src/domain/ids.ts";
import type { SingleProcessHub } from "../single-process-hub";
import { RepoMountPanel } from "./RepoMountPanel";

const attachLog = signal<readonly string[]>([]);

function createRepoHub(): SingleProcessHub {
  const mounted: AttachedRepo[] = [];
  const bindings = new Map<string, FactoryId | null>();
  const repos: Record<string, AttachedRepo> = {
    alpha: { repoHandle: "repo_alpha", displayName: "alpha", defaultBranch: "main", headCommit: "111122223333", ignoresMstar: true },
    beta: { repoHandle: "repo_beta", displayName: "beta", defaultBranch: "develop", headCommit: "444455556666", ignoresMstar: false },
    locked: { repoHandle: "repo_locked", displayName: "locked", defaultBranch: "main", headCommit: "777788889999", ignoresMstar: true },
  };
  const makeRepo = (path: string): AttachedRepo =>
    repos[path.includes("beta") ? "beta" : path.includes("locked") ? "locked" : "alpha"]!;

  return {
    bus: createBus(),
    store: null as unknown as SingleProcessHub["store"],
    episodes: null,
    reasoner: null,
    activeWork: () => 0,
    whenReady: async () => {},
    turnActive: () => false,
    drain: async () => {},
    resume: async () => {},
    dispose: async () => {},
    listFactories: () => [],
    createFactory: async () => null,
    prepareFactory: async () => {},
    readConversation: async () => null,
    sendMessage: async () => ({ status: "refused", reason: "unavailable" }),
    cancelTurn: async () => {},
    listAlarms: () => [],
    acknowledgeAlarm: () => false,
    listModels: async () => ({ ok: false, code: "UNSUPPORTED", message: "fixture" }),
    advertisedModels: async () => ({ ok: false, code: "UNSUPPORTED", message: "fixture" }),
    currentModel: async () => ({ ok: false, code: "UNSUPPORTED", message: "fixture" }),
    attachRepo: async (path, factoryIdValue) => {
      if (path.includes("not-a-repo")) return { ok: false, code: "REPO_INVALID" };
      if (path.includes("missing-ignore")) return { ok: false, code: "GITIGNORE_MISSING_MSTAR" };
      const repo = makeRepo(path);
      const index = mounted.findIndex((item) => item.repoHandle === repo.repoHandle);
      if (index >= 0) mounted[index] = repo;
      else mounted.push(repo);
      bindings.set(repo.repoHandle, factoryIdValue ?? null);
      attachLog.set([...attachLog(), `${repo.repoHandle}:${factoryIdValue ?? "none"}`]);
      return { ok: true, value: repo };
    },
    listMountedRepos: () => [...mounted],
    repoBindingFor: (handle) => bindings.get(handle) ?? null,
    verifyRepo: async (handle) => {
      const index = mounted.findIndex((item) => item.repoHandle === handle);
      if (index < 0) return { ok: false, code: "REPO_NOT_ATTACHED" };
      const next = {
        ...mounted[index],
        ignoresMstar: true,
        headCommit: "999900001111",
      };
      mounted[index] = next;
      return { ok: true, value: next };
    },
    detachRepo: async (handle) => {
      if (handle === "repo_locked") return { ok: false, code: "REPO_NOT_ATTACHED" };
      const index = mounted.findIndex((item) => item.repoHandle === handle);
      if (index < 0) return { ok: false, code: "REPO_NOT_ATTACHED" };
      mounted.splice(index, 1);
      bindings.delete(handle);
      return { ok: true, value: { detached: true } };
    },
  };
}

const hub = createRepoHub();
const open = signal(true);
const boundFactory = signal<string | null>("factory-1");
const detailMode = signal<boolean | undefined>(false);
const factoriesOn = signal(true);
const probeState = signal<"mount-error" | "focus-path" | null>(null);

mount(() => (
  <Window
    id="repo-mount-test"
    title="RepoMountPanel test"
    defaultSize={{ width: 720, height: 560 }}
    minSize={{ width: 720, height: 560 }}
  >
    <View class="relative h-full w-full bg-surface">
      <Button testID="repo-reopen" onPress={() => open.set(true)}>
        <Text class="text-(length:--text-copy) text-ink">重开</Text>
      </Button>
      <Text testID="repo-attach-log" style={{ opacity: 0 }}>
        {attachLog().join(" ")}
      </Text>
      <RepoMountPanel
        hub={hub}
        open={open()}
        detailMode={detailMode()}
        factories={
          factoriesOn()
            ? [{ id: "factory-1", name: "一号工厂" }, { id: "factory-2", name: "二号工厂" }]
            : []
        }
        selectedFactoryId={factoriesOn() ? boundFactory() : null}
        onClose={() => open.set(false)}
        probeState={probeState}
      />
      <View class="absolute bottom-1 left-1 z-50 flex-row gap-1 rounded-(--radius-sm) border border-edge bg-surface px-1 py-0.5">
        <Button testID="repo-mode-page" onPress={() => detailMode.set(false)}>
          <Text class="text-(length:--text-label) text-ink-dim">page</Text>
        </Button>
        <Button testID="repo-mode-detail" onPress={() => detailMode.set(true)}>
          <Text class="text-(length:--text-label) text-ink-dim">detail</Text>
        </Button>
        <Button testID="repo-mode-legacy" onPress={() => detailMode.set(undefined)}>
          <Text class="text-(length:--text-label) text-ink-dim">legacy</Text>
        </Button>
        <Button testID="repo-mode-no-projects" onPress={() => factoriesOn.set(false)}>
          <Text class="text-(length:--text-label) text-ink-dim">empty</Text>
        </Button>
        <Button
          testID="repo-probe-error"
          onPress={() => {
            open.set(true);
            probeState.set("mount-error");
          }}
        >
          <Text class="text-(length:--text-label) text-ink-dim">error</Text>
        </Button>
        <Button
          testID="repo-probe-focus"
          onPress={() => {
            open.set(true);
            probeState.set("focus-path");
          }}
        >
          <Text class="text-(length:--text-label) text-ink-dim">focus</Text>
        </Button>
      </View>
    </View>
  </Window>
));
