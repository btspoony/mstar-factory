# ADR: v0.3 Attention Hub, unified assistant persona, 4-card work templates, and cross-platform multi-process Mindcore

Status: implemented — the Attention Hub, unified assistant timeline, event kernel, renderer themes and multi-process Mindcore are assembled

Date: 2026-12-25
Related: [Foreman, agents-hub, HC and Mindcore boundary](2026-12-12-foreman-dsh-hc-boundary.md), [Factory work surfaces](../../proposed/feature/2026-12-13-factory-work-surfaces.md), [Continuous timeline and cache episodes](../../proposed/architecture/2026-12-03-foreman-continuous-timeline-and-cache-episodes.md), [Factory positioning layers](../../proposed/feature/2026-12-02-factory-positioning-layers.md), [Factory sleep semantics](../../proposed/architecture/2026-12-01-factory-sleep-semantics.md), [Slot and port lease carrier](../../archived/architecture/2026-12-01-slot-and-port-lease-carrier.md), [Factory and harness lifecycle authority](2026-12-01-factory-and-harness-lifecycle-authority.md), [Factory Soft design language](../../implemented/architecture/2026-12-13-factory-soft-design-language.md)

## Problem



## Decision

The product is an event-driven Attention Hub in one Native Shell process. Persistent `hub_inbox` and `hub_outbox` in `mstar-store` receive `hc events --json`, atomic per-factory outbox drops and owner messages idempotently. A zero-LLM steady-state gate batches, deduplicates and classifies events as L0 silent Canvas state, L1 assistant-feed updates or L2 owner decisions. L2 cards lead with conclusion and deliverable, carry no preselected option and remain bounded.

The single resident `hub_chief` assistant and the Pet overlay share one persona and one timeline. `HubAssistantPanel` renders user messages, L1 briefs, L2 cards and OpenUI dynamic snapshot cards; it offers no new-chat action. The production App supplies `dataDir` and `mstarView: {}`, mounts `hcEvents`, per-factory `outboxIngestor` and `handoffCompact`, and drives Pet cues from scene events and snapshots.

Layout 3a provides a wide Canvas stage beside the collapsible assistant feed and degrades to a compact single-primary pane without losing actions. `SceneRenderer` ships `factory-soft-dashboard` and `plain-list` over one `FactorySceneIR`; Canvas, List, Templates and Settings are production views. The minimal node drawer shows identity, conclusion/blocker, pending decision, explicit external actions and collapsed technical details. The former `WorkerPanel` is retired. `PetCue` and `PetSkinRenderer` provide the current skin extension point; complex animation, wardrobe stores and multi-theme assets remain later work.

Four-card Work Arrangement Templates map Foreman to `orche`, R&D to `pm`, Management to `mgr` and Specialist to `drt`, with canonical leaf overrides collapsed by default. Interactive sessions use `hc --keep orche` and `factory-exec.runSession`; no raw `hc --keep` toggle is exposed. Takeover uses `herdr-app do agent.focus`, and `TAKING_OVER` suppresses automatic paths.

The desktop links `mindcore-nshm` for Hub and Factory Minds, serial `review`/`absorb`/`ingestStep` and cross-Mind `adopt`. Concurrent `hc orche`/`pm` terminals use upstream `mindcore-mcp` stdio or `mindcore-cli` for least-privilege recall/read/capture. There is no Unix socket, daemon or local TCP/HTTP port. `0.6E` asynchronous handoff compaction is wired through `handoffCompact`; durable constraints remain in Archive/Identity and Mindcore rather than in summaries alone.

## Alternatives considered



## Consequences

The unified attention path removes manual per-factory context switching and open-loop one-shot dispatch. Event-backed state, honest elapsed time and zero preselection keep the surfaces truthful; the plain-list renderer preserves a non-spatial route to every action.

Inbox noise and L2 interruption pressure remain operational risks. The deterministic gate, cooldown/deduplication and bounded cards are the controls; native usability and packaged cold-start behavior still require external evidence.

Mindcore co-link and multi-process access share one storage core and one authority model. Cross-process safety, live recall quality and the quantitative three-factory/recall targets require the separate live E2E evidence; this record does not claim those measurements have passed.
