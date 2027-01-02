import { Storage, Text, View, appInfo, computed, effect, host, mount, signal, untracked } from "nsh";
import { Button } from "nsh/base";
import { Application, Tray, Window, displays, type MenuItem, type WindowRef } from "nsh/desktop";
import statusIcon from "./assets/status-helmet.svg";
import {
  createAgentsHubClient,
  createAgentsHubEngine,
  type AgentsHubDiscoveryView,
  type AgentsHubEngineClient,
} from "./src/agents-hub-engine";
import { agentName } from "./src/agents-hub-catalog";
import { factoryPaths } from "./src/app-data";
import { engineAlertFor, monitorSavedEngine, startupView } from "./src/app-startup";
import { ForemanConsole } from "./src/components/ForemanConsole";
import { describeModelPreference, type CatalogTier } from "./src/model-catalog";
import { OnboardingView } from "./src/components/OnboardingView";
import { PetDock, type PetActivity } from "./src/components/PetDock";
import type { FactorySceneIR, PetCue, SceneEventIR } from "./src/components/scene-ir-contract";
import { engineDispatchCapability, watchPetActivity, workerProfileForEngine } from "./src/console-state";
import { PET_CUE_LABELS, petCueFromSceneEvent } from "./src/console-state-scene";
import {
  DEFAULT_ASSISTANT_NAME,
  normalizeAssistantName,
  readAssistantName,
  writeAssistantName,
} from "./src/console-state-v3";
import { createFactoryExec } from "./src/factory-exec";
import { createEngineFlow, type EngineFlow, type EngineViewModel } from "./src/engine-flow";
import { createLoginControl } from "./src/login";
import {
  CONSOLE_CONTENT,
  MIN_CONTENT,
  ONBOARDING_CONTENT,
  createAppActivation,
  createOnboardingWindow,
} from "./src/onboarding-window";
import {
  readPreferences,
  savePreferences,
  type PreferencesIo,
  type StoredModelPreference,
  type StoredPreferences,
} from "./src/preferences";
import { createShortcutRegistration, registerShortcut, shortcutState } from "./src/shortcut";
import {
  currentSingleProcessHub,
  holdSingleProcessHub,
  type SingleProcessHub,
} from "./src/single-process-hub";
import { appUpdater } from "./src/updater";

const TITLE = "Morning Star Factory";
const CONSOLE = "console";
const CONSOLE_SHORTCUT = "mod+alt+m";
const PET = "pet";
const PET_SHORTCUT = "mod+alt+p";

const login = createLoginControl(Application);
const petShortcut = createShortcutRegistration();

const petVisible = signal(true);

// First-run onboarding owns an engine flow; saved preferences enter the console directly.
const engineFlow = signal<EngineFlow | null>(null);
const journey = signal<EngineViewModel | null>(null);
const prefs = signal<StoredPreferences | null | undefined>(undefined);
const appliedEngineId = signal<string | null>(null);
const appliedCatalogTier = signal<CatalogTier>("unavailable");
const engineAlert = signal<string | null>(null);
const preferenceError = signal<{ readonly message: string; readonly retry: () => void } | null>(null);
const switcherOpen = signal(false);
const monitorNonce = signal(0);
const consoleReady = computed(() => startupView(prefs()) === "console");
const preferencesLoaded = computed(() => startupView(prefs()) !== "loading");
const initialContent = computed(() =>
  startupView(prefs()) === "console" ? CONSOLE_CONTENT : ONBOARDING_CONTENT,
);
const liveHub = signal<SingleProcessHub | null>(null);
const hubRetrySeq = signal(0);
function retryHub() {
  hubRetrySeq.set(hubRetrySeq() + 1);
}
const assistantName = signal(DEFAULT_ASSISTANT_NAME);
const petJumpSeq = signal(0);
const petCue = signal<PetCue>({ kind: "idle", label: PET_CUE_LABELS.idle });

function engineLabel(): string {
  const id = appliedEngineId();
  return id !== null ? agentName(id) : (journey()?.selectedEngine ?? "驱动引擎");
}

function withPreservedSync(
  existing: StoredPreferences | null | undefined,
  next: Omit<StoredPreferences, "syncHcLabels">,
): StoredPreferences {
  return {
    ...next,
    ...(existing?.syncHcLabels !== undefined ? { syncHcLabels: existing.syncHcLabels } : {}),
  };
}
const petActivity = signal<PetActivity>({ mode: "idle", label: "待命", count: 0 });

function applyModelSelection(pref: StoredModelPreference | null): void {
  const engine = appliedEngineId() ?? prefs()?.selectedEngineId ?? "";
  const next = withPreservedSync(prefs(), {
    selectedEngineId: engine,
    ...(pref ? { model: pref } : {}),
  });
  const run = async () => {
    preferenceError.set(null);
    if (!(await savePreferences(preferenceDataDir, next, preferenceIo))) {
      preferenceError.set({
        message: "无法保存模型设置：请检查磁盘空间与写入权限后重试。",
        retry: () => void run(),
      });
      return;
    }
    prefs.set(next);
    void liveHub()?.setChiefModel?.(pref ?? null);
  };
  void run();
}

// Test fixtures run only in development builds that explicitly opt in via
// `host.params.mstarAppFixtureMode === true` (headless `nsh test` opens with a
// per-app temp `process.dataDir` in NSH 0.12.0). Release builds have
// `appInfo().development === false`, and standalone `nsh dev`/`nsh run` runs
// leave `host.params` empty, so both keep NSH_IO and never read test fixtures.
const fixturePortsEnabled =
  appInfo().development && host.params["mstarAppFixtureMode"] === true;
const effectiveDataDir = fixturePortsEnabled ? null : process.dataDir;
const preferenceDataDir = fixturePortsEnabled ? "/mstar-preference-store" : effectiveDataDir;
let preferenceWriteFailures = 0;
const preferenceIo: PreferencesIo | undefined = fixturePortsEnabled
  ? {
      async mkdir() {},
      async readFile(path) {
        const value = await Storage.getItem(path);
        if (value === null) throw new Error("ENOENT");
        return value;
      },
      async writeFile(path, data) {
        if (preferenceWriteFailures > 0) {
          preferenceWriteFailures -= 1;
          throw new Error("fixture preference write failure");
        }
        await Storage.setItem(path, data);
      },
      async rename(from, to) {
        const value = await Storage.getItem(from);
        if (value === null) throw new Error("ENOENT");
        await Storage.setItem(to, value);
        await Storage.removeItem(from);
      },
      unlink: (path) => Storage.removeItem(path),
    }
  : undefined;

interface AppTestFixture {
  readonly discovery?: AgentsHubDiscoveryView;
  readonly probeErrors?: readonly string[];
  readonly failAfterFirstProbe?: readonly string[];
  readonly probeDelayMs?: number;
  readonly discoverDelayMs?: number;
  readonly prefsDelayMs?: number;
  readonly failPreferenceWrites?: number;
  /** Deterministic fixture seam invoking the production onSelectModel handler once at startup. */
  readonly selectModel?: StoredModelPreference;
  readonly scene?: {
    readonly snapshot: FactorySceneIR;
    readonly events: readonly { readonly delayMs: number; readonly event: SceneEventIR }[];
  };
}

const APP_FIXTURE_STORAGE_KEY = "mstar.appFixture";
const APP_FIXTURE_UNSUB_KEY = "mstar.appFixture.sceneUnsubscribed";
let appFixture: AppTestFixture | null = null;
let fixtureClient: AgentsHubEngineClient | null = null;
let fixtureSceneClaimed = false;

async function loadAppFixture(): Promise<AppTestFixture | null> {
  if (!fixturePortsEnabled) return null;
  const raw = await Storage.getItem(APP_FIXTURE_STORAGE_KEY);
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const fixture = parsed as AppTestFixture;
    if (fixture.prefsDelayMs !== undefined && fixture.prefsDelayMs > 0) {
      // shortcut: Promise.withResolvers is absent from the configured lib target; upgrade: lib >= es2024.
      await new Promise<void>((resolve) => setTimeout(resolve, fixture.prefsDelayMs));
    }
    return fixture;
  } catch {
    return null;
  }
}

function fixtureEngineClient(fixture: AppTestFixture): AgentsHubEngineClient {
  const probeCounts = new Map<string, number>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const delay = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        resolve();
      }, ms);
      timers.add(timer);
    });
  return {
    async discover() {
      if (fixture.discoverDelayMs !== undefined && fixture.discoverDelayMs > 0) {
        await delay(fixture.discoverDelayMs);
      }
      return (
        fixture.discovery ?? {
          runtimes: [],
          notInstalled: [],
          untrusted: [],
          probeFailed: [],
          adaptations: [],
        }
      );
    },
    async probeFor(runtime) {
      const count = (probeCounts.get(runtime.entry) ?? 0) + 1;
      probeCounts.set(runtime.entry, count);
      if (fixture.probeDelayMs !== undefined && fixture.probeDelayMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, fixture.probeDelayMs));
      }
      if (
        fixture.probeErrors?.includes(runtime.entry) ||
        (count > 1 && fixture.failAfterFirstProbe?.includes(runtime.entry))
      ) {
        throw new Error(`fixture probe failed for ${runtime.entry}`);
      }
      return { entry: runtime.entry, profile: "agentic" };
    },
    async close() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}

function cueFromSnapshot(snapshot: FactorySceneIR): PetCue {
  const { summary } = snapshot;
  const kind: PetCue["kind"] =
    summary.takingOverActors > 0
      ? "taking_over"
      : summary.pendingDecisions > 0
        ? "needs_control"
        : summary.runningActors > 0 || summary.externalActors > 0
          ? "working"
          : "idle";
  return { kind, label: PET_CUE_LABELS[kind] };
}

function wrapFixtureSceneHub(
  hub: SingleProcessHub,
  scene: NonNullable<AppTestFixture["scene"]>,
): SingleProcessHub {
  return new Proxy(hub, {
    get(target, prop, receiver) {
      if (prop === "getSceneSnapshot") return () => Promise.resolve(scene.snapshot);
      if (prop === "subscribeSceneEvents") {
        return (listener: (event: SceneEventIR) => void) => {
          const timers = scene.events.map(({ delayMs, event }) =>
            setTimeout(() => {
              listener(event);
            }, delayMs),
          );
          return () => {
            for (const timer of timers) clearTimeout(timer);
            void Storage.setItem(APP_FIXTURE_UNSUB_KEY, "yes");
          };
        };
      }
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const PET_SIZE = 64;
const PET_MARGIN = 16;

type BoundsShape = {
  origin: { x: number; y: number };
  size: { width: number; height: number };
};

const consoleWindow = signal<WindowRef | null>(null);
const petWindow = signal<WindowRef | null>(null);
let petPlaced = false;
let renameSeq = 0;
let assistantWriteChain: Promise<void> = Promise.resolve();

const windowPolicy = createOnboardingWindow({ hide: () => consoleWindow()?.hide() });
const activation = createAppActivation({ onEdge: (active) => engineFlow()?.setFocused(active) });

const overlaps = (a: BoundsShape, b: BoundsShape) =>
  a.origin.x < b.origin.x + b.size.width &&
  b.origin.x < a.origin.x + a.size.width &&
  a.origin.y < b.origin.y + b.size.height &&
  b.origin.y < a.origin.y + a.size.height;

/** The host opens the Pet at the display centre, which can sit over the console.
 * Before any user input, move it once to a free corner of the console's visible
 * display: NSH's own state, no permission, and no follow-up snapping. */
function settlePetPlacement() {
  if (petPlaced) return;
  const pet = petWindow()?.state();
  const consoleState = consoleWindow()?.state();
  const display = consoleState?.display ?? displays().find((item) => item.primary) ?? displays()[0];
  if (!pet || !consoleState || !display) return;
  petPlaced = true;
  if (!overlaps(pet.bounds, consoleState.bounds)) return;
  const { origin: visible, size } = display.visibleBounds;
  const corners = [
    { x: visible.x + size.width - PET_SIZE - PET_MARGIN, y: visible.y + size.height - PET_SIZE - PET_MARGIN },
    { x: visible.x + PET_MARGIN, y: visible.y + size.height - PET_SIZE - PET_MARGIN },
    { x: visible.x + size.width - PET_SIZE - PET_MARGIN, y: visible.y + PET_MARGIN },
    { x: visible.x + PET_MARGIN, y: visible.y + PET_MARGIN },
  ];
  const origin = corners.find(
    (corner) => !overlaps({ origin: corner, size: { width: PET_SIZE, height: PET_SIZE } }, consoleState.bounds),
  );
  // A console covering every corner keeps the host's placement rather than guessing.
  if (origin) petWindow()?.setBounds({ origin });
}

/** Brings the console to the front: the tray's Open Console and the system's
 * reopen both go through here. */
function openConsole() {
  void login.refresh();
  engineFlow()?.reopenSnapshot();
  consoleWindow()?.show();
  consoleWindow()?.focus();
}

/** Raises the console from the 64x64 Pet overlay and asks ForemanConsole to
 * expand the Hub Assistant and highlight the first pending L2 decision card. */
function openConsoleFromPet() {
  openConsole();
  petJumpSeq.set(petJumpSeq() + 1);
}

/** Persists a normalized persona rename across both HubAssistantPanel and PetDock. */
function renameAssistant(nextName: string) {
  const normalized = normalizeAssistantName(nextName);
  if (normalized === null) return;
  renameSeq += 1;
  assistantName.set(normalized);
  assistantWriteChain = assistantWriteChain
    .then(async () => {
      const ok = await writeAssistantName(effectiveDataDir, normalized);
      if (!ok) {
        console.warn("Failed to persist assistant name; keeping in-memory value.");
      }
    })
    .catch(() => {
      console.warn("Failed to persist assistant name; keeping in-memory value.");
    });
}

/** Toggles the pet without focusing it: showing an overlay only shows it. */
function togglePet() {
  petVisible.set(!petVisible());
}

/** The journey's view model after every engine event; entering the console resets its Settings branch. */
function applyJourney() {
  const flow = engineFlow();
  if (flow === null) return;
  const next = flow.state();
  journey.set(next);
}

function Shell() {
  effect(() => {
    Application.on("reopen", openConsole);
    registerShortcut(CONSOLE_SHORTCUT, openConsole);
    petShortcut.register(PET_SHORTCUT, togglePet);
    void login.refresh();
    // The app has mounted once the shell renders: settle a pending update
    // attempt (the health file) and read the rollback state for Settings.
    void appUpdater().onAppMount();

    let disposed = false;
    let flowInstance: EngineFlow | null = null;
    let unsubscribeFlow: (() => void) | null = null;
    appFixture = null;
    fixtureClient = null;
    fixtureSceneClaimed = false;
    void readAssistantName(effectiveDataDir).then((savedName) => {
      if (disposed || renameSeq > 0) return;
      assistantName.set(savedName);
    });
    const fixtureLoad = fixturePortsEnabled ? loadAppFixture() : Promise.resolve(null);
    void Promise.all([readPreferences(preferenceDataDir, preferenceIo), fixtureLoad]).then(
      ([saved, fixture]) => {
        if (disposed) return;
        appFixture = fixturePortsEnabled ? fixture : null;
        preferenceWriteFailures = appFixture?.failPreferenceWrites ?? 0;
        fixtureClient = appFixture !== null ? fixtureEngineClient(appFixture) : null;
        prefs.set(saved);
        if (saved !== null && startupView(saved) === "console") {
          appliedEngineId.set(saved.selectedEngineId || null);
          windowPolicy.setPhase("console", false);
          if (appFixture?.selectModel !== undefined) applyModelSelection(appFixture.selectModel);
          return;
        }
        windowPolicy.setPhase("onboarding", false);
        const flow = createEngineFlow({
          engines: [
            createAgentsHubEngine({
              ...(fixturePortsEnabled && fixtureClient !== null ? { client: fixtureClient } : {}),
              onSetupComplete: async (entry) => {
                const next = withPreservedSync(prefs(), { selectedEngineId: entry });
                if (!(await savePreferences(preferenceDataDir, next, preferenceIo))) return false;
                prefs.set(next);
                appliedEngineId.set(entry);
                windowPolicy.setPhase("console", true);
                return true;
              },
            }),
          ],
        });
        flowInstance = flow;
        engineFlow.set(flow);
        // Subscribe before starting so the journey's own first busy state is never missed.
        unsubscribeFlow = flow.subscribe(applyJourney);
        applyJourney();
        flow.start();
      },
    );

    return () => {
      disposed = true;
      unsubscribeFlow?.();
      flowInstance?.dispose();
      windowPolicy.dispose();
    };
  });
  // Background monitor resolves the applied engine's tier and availability without blocking the console.
  effect(() => {
    if (!consoleReady()) return;
    const engineId = appliedEngineId();
    monitorNonce();
    if (engineId === null) return;
    let stale = false;
    const client = (fixturePortsEnabled ? fixtureClient : null) ?? createAgentsHubClient();
    void (async () => {
      try {
        const result = await monitorSavedEngine(engineId, client);
        if (stale) return;
        appliedCatalogTier.set(result.catalogTier);
        engineAlert.set(engineAlertFor(engineId, result));
      } finally {
        await client.close?.();
      }
    })();
    return () => {
      stale = true;
    };
  });
  // Hold the in-process Hub whenever the console shows a concrete applied engine.
  effect(() => {
    if (!consoleReady()) return;
    const engineId = appliedEngineId();
    if (engineId === null) return;
    hubRetrySeq();
    const releaseHub = holdSingleProcessHub({
      ...(effectiveDataDir ? { dataDir: effectiveDataDir } : {}),
      // NSH 0.12.0 gives headless `nsh test` a temp `process.dataDir`, which would make
      // the default `openHubStore()` open a real SQLite DB and fall through to `AgentsHub.open()`.
      ...(fixturePortsEnabled ? { openDb: async () => null } : {}),
      mstarView: {},
      target: { id: engineId, executable: engineId },
      resolveChiefModel: () => prefs()?.model ?? null,
      assistantName: () => assistantName(),
      sessionRequest: (factoryId) => {
        const paths = factoryPaths(effectiveDataDir, factoryId);
        const model = prefs()?.model;
        return {
          ...(paths ? { cwd: paths.workspace } : {}),
          ...(model ? { model } : {}),
        };
      },
      factoryExec: createFactoryExec(),
      intentContext: (_factoryId, ids) => {
        const workerProfile = workerProfileForEngine(appliedEngineId());
        return workerProfile === null ? null : { ...ids, workerProfile };
      },
    });
    let cancelled = false;
    let attempts = 0;
    const attach = (): void => {
      if (cancelled) return;
      const hub = currentSingleProcessHub();
      if (hub !== null) {
        const sceneFixture =
          fixturePortsEnabled && !fixtureSceneClaimed && appFixture?.scene ? appFixture.scene : null;
        if (sceneFixture !== null) fixtureSceneClaimed = true;
        liveHub.set(sceneFixture !== null ? wrapFixtureSceneHub(hub, sceneFixture) : hub);
        return;
      }
      attempts += 1;
      if (attempts < 200) setTimeout(attach, 25);
    };
    attach();
    return () => {
      cancelled = true;
      untracked(() => liveHub.set(null));
      releaseHub();
    };
  });
  // The Pet aggregate follows persisted open alarms, Hub turns and active workers.
  effect(() => {
    const hub = liveHub();
    if (hub === null) {
      untracked(() => petActivity.set({ mode: "idle", label: "待命", count: 0 }));
      return;
    }
    return watchPetActivity(hub, (next) => untracked(() => petActivity.set(next)));
  });
  // PetCue follows scene events and the initial snapshot without replacing activity badges.
  effect(() => {
    const hub = liveHub();
    if (hub === null) {
      untracked(() => petCue.set({ kind: "idle", label: PET_CUE_LABELS.idle }));
      return;
    }
    let cancelled = false;
    let sawEvent = false;
    const unsubscribe = hub.subscribeSceneEvents?.((event) => {
      if (cancelled) return;
      sawEvent = true;
      petCue.set(petCueFromSceneEvent(event, petCue()));
    });
    const snapshot = hub.getSceneSnapshot?.();
    if (snapshot !== undefined) {
      void snapshot
        .then((scene) => {
          if (!cancelled && !sawEvent) petCue.set(cueFromSnapshot(scene));
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  });
  // The tray offers updates only after setup: before it, no update or Settings path exists.
  effect(() => {
    const menu: MenuItem[] = [{ label: "打开控制台", onSelect: openConsole }];
    if (consoleReady()) menu.push({ label: "检查更新", onSelect: () => void appUpdater().check() });
    menu.push({ type: "separator" }, { label: "退出", onSelect: () => Application.quit() });
    Tray.set({ tooltip: TITLE, icon: statusIcon, menu });
  });
  // Application-level activation drives the one recheck after an installation: a Pet press or a
  // redraw reads the same state and is not a return.
  effect(() => {
    activation.follow();
  });
  effect(() => {
    if (consoleWindow() !== null) settlePetPlacement();
  });
  return null;
}

mount(() => {
  // The console window opens only once preferences resolve, at its phase's own
  // content size, so a saved-prefs start never flashes the compact onboarding frame.
  return (
  <>
    <Shell />
    <Window
      id={CONSOLE}
      title={TITLE}
      open={preferencesLoaded()}
      defaultSize={{ width: initialContent().width, height: initialContent().height }}
      minSize={{ width: MIN_CONTENT.width, height: MIN_CONTENT.height }}
      closeOnPress={false}
      ref={(node) => {
        consoleWindow.set(node);
        windowPolicy.attach(node);
      }}
      onClosePress={() => windowPolicy.close(consoleReady())}
    >
      <View class="flex-1 flex-col bg-surface font-sans">
        {startupView(prefs()) === "console" ? (
          <ForemanConsole
            hub={liveHub()}
            dataDir={effectiveDataDir}
            login={login.state}
            updater={{
              updater: appUpdater().state,
              onCheckUpdate: () => void appUpdater().check(),
              onDownloadUpdate: () => void appUpdater().download(),
              onRestartToUpdate: () => void appUpdater().restart(),
              onSettleUpdate: () => void appUpdater().settle(),
              onWithdrawUpdate: () => void appUpdater().withdraw(),
            }}
            onToggleLogin={login.toggle}
            onRetryHub={retryHub}
            consoleShortcutState={shortcutState}
            petShortcutState={petShortcut.state}
            onRetryConsoleShortcut={() => registerShortcut(CONSOLE_SHORTCUT, openConsole)}
            onRetryPetShortcut={() => petShortcut.register(PET_SHORTCUT, togglePet)}
            engineName={engineLabel()}
            catalogTier={appliedCatalogTier()}
            modelSelection={prefs()?.model ?? null}
            onSelectModel={applyModelSelection}
            modelSummary={describeModelPreference(prefs()?.model, engineLabel())}
            engineAlert={engineAlert()}
            engineDispatchNotice={engineDispatchCapability(appliedEngineId()).notice}
            engineSwitcherOpen={switcherOpen}
            onOpenEngineSwitcher={() => {
              preferenceError.set(null);
              switcherOpen.set(true);
            }}
            onCancelEngineSwitcher={() => {
              preferenceError.set(null);
              switcherOpen.set(false);
            }}
            onApplyEngine={(entry) => {
              const next = withPreservedSync(prefs(), { selectedEngineId: entry });
              const run = async (): Promise<boolean> => {
                preferenceError.set(null);
                if (!(await savePreferences(preferenceDataDir, next, preferenceIo))) {
                  preferenceError.set({
                    message: "无法保存驱动引擎设置：请检查磁盘空间与写入权限后重试。",
                    retry: () => void run(),
                  });
                  return false;
                }
                engineAlert.set(null);
                prefs.set(next);
                appliedEngineId.set(entry);
                switcherOpen.set(false);
                monitorNonce.set(monitorNonce() + 1);
                return true;
              };
              return run();
            }}
            engineSwitcherClient={fixturePortsEnabled ? (fixtureClient ?? undefined) : undefined}
            onChangeEngine={() => {
              preferenceError.set(null);
              switcherOpen.set(true);
            }}
            assistantName={assistantName()}
            onRenameAssistant={renameAssistant}
            petJumpSeq={petJumpSeq}
            petVisible={petVisible}
            onTogglePet={togglePet}
          />
        ) : startupView(prefs()) === "onboarding" && engineFlow() !== null ? (
          <OnboardingView flow={engineFlow()!} />
        ) : null}
        {preferenceError() !== null ? (
          <View class="absolute left-0 right-0 top-3 z-50 flex-row items-start justify-center px-3.5">
            <View
              testID="preference-error"
              role="alert"
              accessibilityLiveRegion="polite"
              class="max-w-[560px] flex-row items-center gap-3 rounded-(--radius-sm) border border-danger bg-surface-raised px-4 py-2.5"
            >
              <Text class="min-w-0 flex-1 text-(length:--text-label) text-danger">{preferenceError()!.message}</Text>
              <Button
                testID="preference-retry"
                accessibilityLabel="重试保存偏好设置"
                onPress={preferenceError()!.retry}
                class="min-h-9 shrink-0 items-center justify-center rounded-(--radius-xs) bg-accent px-4 py-1"
              >
                <Text class="text-(length:--text-label) font-semibold text-primary-ink">重试</Text>
              </Button>
              <Button
                testID="preference-error-close"
                accessibilityLabel="关闭偏好设置错误提示"
                onPress={() => preferenceError.set(null)}
                class="min-h-9 shrink-0 items-center justify-center rounded-(--radius-xs) border border-edge-strong px-3 py-1"
              >
                <Text class="text-(length:--text-label) text-ink-dim">关闭</Text>
              </Button>
            </View>
          </View>
        ) : null}
      </View>
    </Window>
    <Window
      id={PET}
      kind="overlay"
      open={petVisible()}
      defaultSize={{ width: 64, height: 64 }}
      pointerEvents="box-none"
      ref={(node) => {
        petWindow.set(node);
      }}
    >
      <PetDock
        onOpenConsole={openConsoleFromPet}
        assistantName={assistantName()}
        activity={{ ...petActivity(), assistantName: assistantName() }}
        cue={petCue()}
      />
    </Window>
  </>
  );
});
