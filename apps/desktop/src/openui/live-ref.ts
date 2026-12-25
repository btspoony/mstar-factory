/**
 * Zero-hallucination read-only Live-Ref `Query` whitelist and resolver.
 *
 * All factual runtime values (factory status, worker lanes, elapsed times,
 * Mindcore revisions, pending L2 cards, and gate counts) are hydrated directly
 * from live `SingleProcessHub` / `console-state-v3` snapshots at 0 LLM Token.
 */
import type {
  CanvasNodeItem,
  FactoryClusterItem,
  HubGateEventLine,
  L2DecisionCardItem,
} from "../console-state-v3";

/** Exact 5 read-only Live-Ref queries permitted inside OpenUI canvas boards. */
export const LIVE_REF_QUERY_WHITELIST = [
  "factory.live",
  "orche.live",
  "view.brief",
  "mind.candidates",
  "inbox.pending",
] as const;

export type LiveRefQueryName = (typeof LIVE_REF_QUERY_WHITELIST)[number];

const QUERY_NAME_SET: ReadonlySet<string> = new Set(LIVE_REF_QUERY_WHITELIST);

export function isAllowedLiveRefQuery(name: string): name is LiveRefQueryName {
  return QUERY_NAME_SET.has(name);
}

export interface LiveRefQuerySpec {
  readonly name: LiveRefQueryName;
  readonly factoryId?: string;
  readonly laneId?: string;
  readonly nodeId?: string;
  readonly raw: string;
}

export type LiveRefParseResult =
  | { readonly ok: true; readonly query: LiveRefQuerySpec }
  | {
      readonly ok: false;
      readonly code: "LIVE_REF_QUERY_DENIED" | "LIVE_REF_QUERY_INVALID";
      readonly raw: string;
      readonly message: string;
    };

export interface LiveRefDataSource {
  readonly clusters: readonly FactoryClusterItem[];
  readonly pendingL2Cards: readonly L2DecisionCardItem[];
  readonly allL2Cards?: readonly L2DecisionCardItem[];
  readonly gateEvents?: readonly HubGateEventLine[];
  readonly selectedFactoryId?: string | null;
  readonly selectedNodeId?: string | null;
  readonly updatedAt?: string;
}

export interface FactoryLiveSnapshotItem {
  readonly factoryId: string;
  readonly name: string;
  readonly repoLabel: string;
  readonly status: FactoryClusterItem["status"];
  readonly statusText: string;
  readonly activeLaneCount: number;
  readonly activeWorkerCount: number;
  readonly pendingL2Count: number;
  readonly hasOpenAlarm: boolean;
}

export interface OrcheLiveLaneSnapshot {
  readonly factoryId: string;
  readonly laneId: string;
  readonly orcheId: string;
  readonly title: string;
  readonly status: CanvasNodeItem["status"];
  readonly statusText: string;
  readonly elapsed: string;
  readonly harness: string;
  readonly model: string;
  readonly worktree: string;
  readonly brief: string;
  readonly workers: readonly {
    readonly id: string;
    readonly title: string;
    readonly status: CanvasNodeItem["status"];
    readonly statusText: string;
    readonly elapsed: string;
    readonly harness: string;
    readonly worktree: string;
    readonly brief: string;
  }[];
}

export interface ViewBriefSnapshot {
  readonly factoryId: string | null;
  readonly nodeId: string | null;
  readonly title: string;
  readonly statusText: string;
  readonly brief: string;
  readonly sourceKind: "node" | "l2_card" | "empty";
}

export interface MindCandidatesSnapshotItem {
  readonly factoryId: string;
  readonly label: string;
  readonly rev: number;
  readonly cognitionCount: number;
  readonly liveConnected: boolean;
  readonly pendingCandidates: readonly {
    readonly id: string;
    readonly kind: string;
    readonly source: string;
    readonly text: string;
  }[];
}

export interface InboxPendingSnapshot {
  readonly pendingL2Count: number;
  readonly pendingL2Cards: readonly {
    readonly id: string;
    readonly factoryId: string;
    readonly title: string;
    readonly tone: L2DecisionCardItem["tone"];
    readonly badge: string;
  }[];
  readonly gateEventCount: number;
  readonly recentGateLines: readonly HubGateEventLine[];
}

export type LiveRefPayload =
  | { readonly kind: "factory.live"; readonly factories: readonly FactoryLiveSnapshotItem[] }
  | { readonly kind: "orche.live"; readonly lanes: readonly OrcheLiveLaneSnapshot[] }
  | { readonly kind: "view.brief"; readonly summary: ViewBriefSnapshot }
  | { readonly kind: "mind.candidates"; readonly minds: readonly MindCandidatesSnapshotItem[] }
  | { readonly kind: "inbox.pending"; readonly inbox: InboxPendingSnapshot };

export type LiveRefResult =
  | {
      readonly ok: true;
      readonly query: LiveRefQuerySpec;
      readonly data: LiveRefPayload;
      readonly tokenCost: 0;
      readonly updatedAt: string | null;
    }
  | {
      readonly ok: false;
      readonly code: "LIVE_REF_QUERY_DENIED" | "LIVE_REF_NOT_FOUND";
      readonly queryName: string;
      readonly message: string;
    };

function parseSimpleQueryParams(queryString: string): {
  readonly factoryId?: string;
  readonly laneId?: string;
  readonly nodeId?: string;
} {
  let factoryId: string | undefined;
  let laneId: string | undefined;
  let nodeId: string | undefined;
  for (const part of queryString.split("&")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const rawVal = part.slice(eqIndex + 1).trim();
    if (rawVal.length === 0) continue;
    let decoded = rawVal;
    try {
      decoded = decodeURIComponent(rawVal);
    } catch {
      decoded = rawVal;
    }
    if (key === "factoryId") factoryId = decoded;
    else if (key === "laneId") laneId = decoded;
    else if (key === "nodeId") nodeId = decoded;
  }
  return { factoryId, laneId, nodeId };
}

function parseObjectStringField(objectBody: string, field: string): string | undefined {
  const re = new RegExp(`["']?${field}["']?\\s*:\\s*["']([^"']+)["']`);
  const match = re.exec(objectBody);
  return match !== null ? match[1] : undefined;
}

/**
 * Parses a Live-Ref query expression from either:
 * - shorthand string: `"factory.live"` or `"orche.live?factoryId=f1&laneId=l1"`
 * - DSL call string: `Query("factory.live", { factoryId: "f1" })`
 *
 * Unknown query names strictly fail closed with `LIVE_REF_QUERY_DENIED`.
 */
export function parseLiveRefQueryExpr(raw: string): LiveRefParseResult {
  if (typeof raw !== "string") {
    return {
      ok: false,
      code: "LIVE_REF_QUERY_INVALID",
      raw: String(raw),
      message: "Live-Ref query expression must be a string.",
    };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      code: "LIVE_REF_QUERY_INVALID",
      raw,
      message: "Live-Ref query expression cannot be empty.",
    };
  }

  const callMatch = /^Query\s*\(\s*["']([^"']+)["'](?:\s*,\s*\{([^}]*)\})?\s*\)$/.exec(trimmed);
  if (callMatch !== null) {
    const candidateName = callMatch[1].trim();
    if (!isAllowedLiveRefQuery(candidateName)) {
      return {
        ok: false,
        code: "LIVE_REF_QUERY_DENIED",
        raw,
        message: `Live-Ref query "${candidateName}" is not in the read-only whitelist.`,
      };
    }
    const body = callMatch[2] ?? "";
    const spec: LiveRefQuerySpec = {
      name: candidateName,
      factoryId: parseObjectStringField(body, "factoryId"),
      laneId: parseObjectStringField(body, "laneId"),
      nodeId: parseObjectStringField(body, "nodeId"),
      raw: trimmed,
    };
    return { ok: true, query: spec };
  }

  if (trimmed.startsWith("Query(")) {
    return {
      ok: false,
      code: "LIVE_REF_QUERY_INVALID",
      raw,
      message: `Malformed Live-Ref Query expression: "${trimmed}".`,
    };
  }

  const qIndex = trimmed.indexOf("?");
  const candidateName = (qIndex >= 0 ? trimmed.slice(0, qIndex) : trimmed).trim();
  if (!isAllowedLiveRefQuery(candidateName)) {
    return {
      ok: false,
      code: "LIVE_REF_QUERY_DENIED",
      raw,
      message: `Live-Ref query "${candidateName}" is not in the read-only whitelist.`,
    };
  }

  const params = qIndex >= 0 ? parseSimpleQueryParams(trimmed.slice(qIndex + 1)) : {};
  return {
    ok: true,
    query: {
      name: candidateName,
      factoryId: params.factoryId,
      laneId: params.laneId,
      nodeId: params.nodeId,
      raw: trimmed,
    },
  };
}

function findNodeInClusters(
  clusters: readonly FactoryClusterItem[],
  nodeId: string,
): { readonly factoryId: string; readonly node: CanvasNodeItem } | null {
  for (const cluster of clusters) {
    for (const lane of cluster.lanes) {
      if (lane.orche.id === nodeId) {
        return { factoryId: cluster.id, node: lane.orche };
      }
      for (const worker of lane.workers) {
        if (worker.id === nodeId) {
          return { factoryId: cluster.id, node: worker };
        }
      }
    }
  }
  return null;
}

/**
 * Resolves a whitelisted read-only Live-Ref query directly against live state.
 * Always reports `tokenCost: 0`. Unknown query names fail closed.
 */
export function resolveLiveRef(
  query: LiveRefQuerySpec,
  source: LiveRefDataSource,
): LiveRefResult {
  if (!isAllowedLiveRefQuery(query.name)) {
    return {
      ok: false,
      code: "LIVE_REF_QUERY_DENIED",
      queryName: String(query.name),
      message: `Live-Ref query "${String(query.name)}" is not permitted.`,
    };
  }

  const updatedAt = source.updatedAt ?? null;
  const scopedFactoryId = query.factoryId ?? undefined;

  switch (query.name) {
    case "factory.live": {
      const targetClusters = scopedFactoryId !== undefined
        ? source.clusters.filter((cluster) => cluster.id === scopedFactoryId)
        : source.clusters;
      if (scopedFactoryId !== undefined && targetClusters.length === 0) {
        return {
          ok: false,
          code: "LIVE_REF_NOT_FOUND",
          queryName: query.name,
          message: `Factory "${scopedFactoryId}" not found in live snapshot.`,
        };
      }
      const factories: FactoryLiveSnapshotItem[] = targetClusters.map((cluster) => ({
        factoryId: cluster.id,
        name: cluster.name,
        repoLabel: cluster.repoLabel,
        status: cluster.status,
        statusText: cluster.statusText,
        activeLaneCount: cluster.lanes.length,
        activeWorkerCount: cluster.activeWorkerCount,
        pendingL2Count: cluster.pendingL2Count,
        hasOpenAlarm: cluster.hasOpenAlarm,
      }));
      return {
        ok: true,
        query,
        data: { kind: "factory.live", factories },
        tokenCost: 0,
        updatedAt,
      };
    }

    case "orche.live": {
      const targetClusters = scopedFactoryId !== undefined
        ? source.clusters.filter((cluster) => cluster.id === scopedFactoryId)
        : source.clusters;
      const lanes: OrcheLiveLaneSnapshot[] = [];
      for (const cluster of targetClusters) {
        for (const lane of cluster.lanes) {
          if (query.laneId !== undefined && lane.id !== query.laneId) continue;
          lanes.push({
            factoryId: cluster.id,
            laneId: lane.id,
            orcheId: lane.orche.id,
            title: lane.orche.title,
            status: lane.orche.status,
            statusText: lane.orche.statusText,
            elapsed: lane.orche.elapsed,
            harness: lane.orche.harness,
            model: lane.orche.model,
            worktree: lane.orche.worktree,
            brief: lane.orche.brief,
            workers: lane.workers.map((worker) => ({
              id: worker.id,
              title: worker.title,
              status: worker.status,
              statusText: worker.statusText,
              elapsed: worker.elapsed,
              harness: worker.harness,
              worktree: worker.worktree,
              brief: worker.brief,
            })),
          });
        }
      }
      return {
        ok: true,
        query,
        data: { kind: "orche.live", lanes },
        tokenCost: 0,
        updatedAt,
      };
    }

    case "view.brief": {
      const targetNodeId = query.nodeId ?? source.selectedNodeId ?? null;
      if (targetNodeId !== null) {
        const hit = findNodeInClusters(source.clusters, targetNodeId);
        if (hit !== null) {
          return {
            ok: true,
            query,
            data: {
              kind: "view.brief",
              summary: {
                factoryId: hit.factoryId,
                nodeId: hit.node.id,
                title: hit.node.title,
                statusText: hit.node.statusText,
                brief: hit.node.brief,
                sourceKind: "node",
              },
            },
            tokenCost: 0,
            updatedAt,
          };
        }
      }
      const pending = source.pendingL2Cards.filter(
        (card) =>
          card.resolvedOptionId === null &&
          (scopedFactoryId === undefined || card.factoryId === scopedFactoryId),
      );
      if (pending.length > 0) {
        const lead = pending[0];
        return {
          ok: true,
          query,
          data: {
            kind: "view.brief",
            summary: {
              factoryId: lead.factoryId,
              nodeId: lead.nodeId,
              title: lead.title,
              statusText: lead.badge,
              brief: `${lead.action} — ${lead.scope}`,
              sourceKind: "l2_card",
            },
          },
          tokenCost: 0,
          updatedAt,
        };
      }
      return {
        ok: true,
        query,
        data: {
          kind: "view.brief",
          summary: {
            factoryId: scopedFactoryId ?? source.selectedFactoryId ?? null,
            nodeId: targetNodeId,
            title: "暂无选中简报",
            statusText: "待命",
            brief: "当前没有可展示的节点简报或待拍板 L2 卡片。",
            sourceKind: "empty",
          },
        },
        tokenCost: 0,
        updatedAt,
      };
    }

    case "mind.candidates": {
      const targetClusters = scopedFactoryId !== undefined
        ? source.clusters.filter((cluster) => cluster.id === scopedFactoryId)
        : source.clusters;
      const minds: MindCandidatesSnapshotItem[] = targetClusters.map((cluster) => ({
        factoryId: cluster.id,
        label: cluster.mind.label,
        rev: cluster.mind.rev,
        cognitionCount: cluster.mind.cognitionCount,
        liveConnected: cluster.mind.liveConnected,
        pendingCandidates: cluster.mind.candidates
          .filter((item) => item.status === "pending")
          .map((item) => ({
            id: item.id,
            kind: item.kind,
            source: item.source,
            text: item.text,
          })),
      }));
      return {
        ok: true,
        query,
        data: { kind: "mind.candidates", minds },
        tokenCost: 0,
        updatedAt,
      };
    }

    case "inbox.pending": {
      const pending = source.pendingL2Cards.filter(
        (card) =>
          card.resolvedOptionId === null &&
          (scopedFactoryId === undefined || card.factoryId === scopedFactoryId),
      );
      const gateEvents = source.gateEvents ?? [];
      return {
        ok: true,
        query,
        data: {
          kind: "inbox.pending",
          inbox: {
            pendingL2Count: pending.length,
            pendingL2Cards: pending.map((card) => ({
              id: card.id,
              factoryId: card.factoryId,
              title: card.title,
              tone: card.tone,
              badge: card.badge,
            })),
            gateEventCount: gateEvents.length,
            recentGateLines: gateEvents.slice(-5),
          },
        },
        tokenCost: 0,
        updatedAt,
      };
    }
  }
}

/**
 * Extracts all valid, deduplicated Live-Ref queries referenced inside a parsed
 * or sanitized OpenUI board tree so the UI can display live 0-Token refresh badges.
 */
export function extractLiveRefQueries(root: unknown): readonly LiveRefQuerySpec[] {
  const seen = new Set<string>();
  const collected: LiveRefQuerySpec[] = [];

  function record(raw: string): void {
    const parsed = parseLiveRefQueryExpr(raw);
    if (!parsed.ok) return;
    if (seen.has(parsed.query.raw)) return;
    seen.add(parsed.query.raw);
    collected.push(parsed.query);
  }

  function visit(node: unknown, depth: number): void {
    if (depth > 16 || node === null || node === undefined) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    if (typeof node !== "object") return;
    const recordObj = node as Record<string, unknown>;
    if (typeof recordObj.queryRef === "string") {
      record(recordObj.queryRef);
    }
    for (const key of Object.keys(recordObj)) {
      if (key === "queryRef") continue;
      visit(recordObj[key], depth + 1);
    }
  }

  visit(root, 0);
  return collected;
}
