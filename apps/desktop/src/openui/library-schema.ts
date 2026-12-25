/**
 * Closed 12-component OpenUI library schema, honesty guardrails, and structural
 * limits for Morning Star Factory dynamic canvas boards.
 *
 * Framework-agnostic and QuickJS/NSH compatible (no DOM globals, no Node builtins,
 * no React dependency).
 *
 * Every nested child-component slot in `OPENUI_LIBRARY_JSON_SCHEMA` uses
 * `anyOf: [{ $ref: "#/$defs/..." }]` — never bare `{ type: "object" }`.
 */
import type { LibraryJSONSchema } from "@openuidev/lang-core";
import { z } from "zod";

export const MAX_BOARD_COMPONENTS = 48;
export const MAX_BOARD_DEPTH = 6;
export const MAX_DSL_BYTES = 32_768;

/** Closed whitelist of the 12 preset OpenUI components allowed on the canvas. */
export const OPENUI_COMPONENT_NAMES = [
  "CanvasBoard",
  "SplitGrid",
  "MetricStrip",
  "CompareTable",
  "DecisionCard",
  "FactoryLiveCard",
  "ArtifactLink",
  "Checklist",
  "Timeline",
  "MindCandidateCard",
  "Callout",
  "ActionBar",
] as const;

export type OpenUIComponentName = (typeof OPENUI_COMPONENT_NAMES)[number];

/** Child components permitted inside container slots (`CanvasBoard`, `SplitGrid`). */
export const OPENUI_CHILD_COMPONENT_NAMES = [
  "SplitGrid",
  "MetricStrip",
  "CompareTable",
  "DecisionCard",
  "FactoryLiveCard",
  "ArtifactLink",
  "Checklist",
  "Timeline",
  "MindCandidateCard",
  "Callout",
  "ActionBar",
] as const;

export type OpenUIChildComponentName = (typeof OPENUI_CHILD_COMPONENT_NAMES)[number];

const COMPONENT_NAME_SET: ReadonlySet<string> = new Set(OPENUI_COMPONENT_NAMES);

export function isAllowedOpenUIComponent(name: string): name is OpenUIComponentName {
  return COMPONENT_NAME_SET.has(name);
}

/**
 * Forbidden preselection fields that MUST NEVER appear on `DecisionCard`.
 * Every L2 decision requires an explicit human click with zero default choice.
 */
export const DECISION_CARD_FORBIDDEN_PRESELECTION_FIELDS = [
  "selectedOptionId",
  "defaultOption",
  "defaultOptionId",
  "preselected",
  "selected",
] as const;

export const DECISION_CARD_PRESELECTION_FIELD_SET: ReadonlySet<string> = new Set(
  DECISION_CARD_FORBIDDEN_PRESELECTION_FIELDS,
);

const TONE_ENUM = ["info", "warn", "danger", "positive"] as const;
const CHECKLIST_STATUS_ENUM = ["pass", "warn", "blocked", "pending"] as const;
const ARTIFACT_TARGET_ENUM = ["mstar_view", "mind"] as const;
const ACTION_TONE_ENUM = ["primary", "secondary", "danger", "ghost"] as const;

/** Zod v4 runtime schemas for high-risk prop validation. */
export const OPENUI_ZOD_SCHEMAS = {
  metricItem: z.object({
    label: z.string(),
    value: z.union([z.string(), z.number()]),
    tone: z.enum(TONE_ENUM).optional(),
    queryRef: z.string().optional(),
  }),
  decisionOption: z.object({
    id: z.string().min(1),
    label: z.string().min(1),
    detail: z.string(),
  }),
  checklistItem: z.object({
    label: z.string().min(1),
    status: z.enum(CHECKLIST_STATUS_ENUM),
    detail: z.string().optional(),
  }),
  timelineItem: z.object({
    at: z.string(),
    label: z.string().min(1),
    detail: z.string().optional(),
    tone: z.enum(TONE_ENUM).optional(),
  }),
  artifactLink: z.object({
    label: z.string().min(1),
    targetType: z.enum(ARTIFACT_TARGET_ENUM),
    factoryId: z.string().optional(),
    nodeId: z.string().optional(),
    path: z.string().optional(),
    planId: z.string().optional(),
  }),
  actionDescriptor: z.object({
    label: z.string().min(1),
    action: z.string().min(1),
    tone: z.enum(ACTION_TONE_ENUM).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
  }),
} as const;

const CHILD_COMPONENT_ANY_OF: Record<string, unknown>[] = OPENUI_CHILD_COMPONENT_NAMES.map(
  (name) => ({ $ref: `#/$defs/${name}` }),
);

const CHILD_ARRAY_SCHEMA: Record<string, unknown> = {
  type: "array",
  items: {
    anyOf: CHILD_COMPONENT_ANY_OF,
  },
};

/**
 * JSON Schema passed directly to `@openuidev/lang-core` `createStreamingParser`.
 *
 * `properties` enumerates the 12 component names so `lang-core` keeps component
 * `$ref` entries intact rather than inlining them recursively. Every nested
 * child slot uses `anyOf: [{ $ref: "#/$defs/..." }]` (F4 Guardrail #2).
 */
export const OPENUI_LIBRARY_JSON_SCHEMA: LibraryJSONSchema = {
  properties: {
    CanvasBoard: { $ref: "#/$defs/CanvasBoard" },
    SplitGrid: { $ref: "#/$defs/SplitGrid" },
    MetricStrip: { $ref: "#/$defs/MetricStrip" },
    CompareTable: { $ref: "#/$defs/CompareTable" },
    DecisionCard: { $ref: "#/$defs/DecisionCard" },
    FactoryLiveCard: { $ref: "#/$defs/FactoryLiveCard" },
    ArtifactLink: { $ref: "#/$defs/ArtifactLink" },
    Checklist: { $ref: "#/$defs/Checklist" },
    Timeline: { $ref: "#/$defs/Timeline" },
    MindCandidateCard: { $ref: "#/$defs/MindCandidateCard" },
    Callout: { $ref: "#/$defs/Callout" },
    ActionBar: { $ref: "#/$defs/ActionBar" },
  },
  $defs: {
    CanvasBoard: {
      type: "object",
      description: "Root dynamic canvas board container.",
      required: ["title", "children"],
      properties: {
        title: { type: "string" },
        children: CHILD_ARRAY_SCHEMA,
        subtitle: { type: "string" },
        boardId: { type: "string" },
        summary: { type: "string" },
      },
    },
    SplitGrid: {
      type: "object",
      description: "Responsive 2-column grid for child cards.",
      required: ["children"],
      properties: {
        children: CHILD_ARRAY_SCHEMA,
        columns: { type: "number" },
      },
    },
    MetricStrip: {
      type: "object",
      description: "Honest live metrics strip; factual values should cite a Live-Ref queryRef.",
      required: ["items"],
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            required: ["label", "value"],
            properties: {
              label: { type: "string" },
              value: { type: ["string", "number"] },
              tone: { type: "string", enum: [...TONE_ENUM] },
              queryRef: { type: "string" },
            },
          },
        },
      },
    },
    CompareTable: {
      type: "object",
      description: "Structured option or trade-off comparison matrix.",
      required: ["columns", "rows"],
      properties: {
        columns: { type: "array", items: { type: "string" } },
        rows: {
          type: "array",
          items: {
            type: "array",
            items: { type: ["string", "number", "boolean"] },
          },
        },
        caption: { type: "string" },
      },
    },
    DecisionCard: {
      type: "object",
      description: "L2 decision card. Strictly zero preselection: never set a default option.",
      required: ["title", "action", "target", "scope", "risk", "reversible", "options"],
      properties: {
        title: { type: "string" },
        action: { type: "string" },
        target: { type: "string" },
        scope: { type: "string" },
        risk: { type: "string" },
        reversible: { type: "string" },
        options: {
          type: "array",
          items: {
            type: "object",
            required: ["id", "label", "detail"],
            properties: {
              id: { type: "string" },
              label: { type: "string" },
              detail: { type: "string" },
            },
          },
        },
        cardId: { type: "string" },
        bundle: { type: "string" },
        tone: { type: "string", enum: ["attention", "blocked"] },
      },
    },
    FactoryLiveCard: {
      type: "object",
      description: "Live factory or orchestrator snapshot bound to a read-only Live-Ref query.",
      properties: {
        factoryId: { type: "string" },
        laneId: { type: "string" },
        title: { type: "string" },
        note: { type: "string" },
        queryRef: { type: "string" },
      },
    },
    ArtifactLink: {
      type: "object",
      description: "Safe local link to an mstar view or Mindcore node (no external URLs).",
      required: ["label", "targetType"],
      properties: {
        label: { type: "string" },
        targetType: { type: "string", enum: [...ARTIFACT_TARGET_ENUM] },
        factoryId: { type: "string" },
        nodeId: { type: "string" },
        path: { type: "string" },
        planId: { type: "string" },
      },
    },
    Checklist: {
      type: "object",
      description: "Readiness or PR check list with honest statuses.",
      required: ["items"],
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            required: ["label", "status"],
            properties: {
              label: { type: "string" },
              status: { type: "string", enum: [...CHECKLIST_STATUS_ENUM] },
              detail: { type: "string" },
            },
          },
        },
        title: { type: "string" },
      },
    },
    Timeline: {
      type: "object",
      description: "Ordered sequence of observed events or steps.",
      required: ["items"],
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            required: ["at", "label"],
            properties: {
              at: { type: "string" },
              label: { type: "string" },
              detail: { type: "string" },
              tone: { type: "string", enum: [...TONE_ENUM] },
            },
          },
        },
        title: { type: "string" },
      },
    },
    MindCandidateCard: {
      type: "object",
      description: "Mindcore cognition snapshot and pending capture candidates card.",
      properties: {
        factoryId: { type: "string" },
        title: { type: "string" },
        queryRef: { type: "string" },
      },
    },
    Callout: {
      type: "object",
      description: "Tone-coded informational, warning, danger, or positive banner.",
      required: ["body"],
      properties: {
        body: { type: "string" },
        tone: { type: "string", enum: [...TONE_ENUM] },
        title: { type: "string" },
      },
    },
    ActionBar: {
      type: "object",
      description: "Safe action button row; never hardcode optionId for decide_l2.",
      required: ["actions"],
      properties: {
        actions: {
          type: "array",
          items: {
            type: "object",
            required: ["label", "action"],
            properties: {
              label: { type: "string" },
              action: { type: "string" },
              tone: { type: "string", enum: [...ACTION_TONE_ENUM] },
              params: { type: "object" },
            },
          },
        },
      },
    },
  },
  actions: {
    open_mstar_view: {
      description: "Open a local mstar view for a factory or node.",
      params: {
        type: "object",
        properties: {
          factoryId: { type: "string" },
          nodeId: { type: "string" },
          planId: { type: "string" },
          path: { type: "string" },
        },
      },
    },
    focus_herdr: {
      description: "Focus an existing Herdr terminal session for takeover.",
      params: {
        type: "object",
        properties: {
          factoryId: { type: "string" },
          nodeId: { type: "string" },
          address: { type: "string" },
        },
      },
    },
    inspect_mind: {
      description: "Inspect a factory Mindcore snapshot and pending candidates.",
      params: {
        type: "object",
        properties: {
          factoryId: { type: "string" },
        },
      },
    },
    pin_board: {
      description: "Pin the current dynamic canvas board.",
      params: {
        type: "object",
        properties: {
          boardId: { type: "string" },
        },
      },
    },
    dismiss_board: {
      description: "Dismiss the current dynamic canvas board.",
      params: {
        type: "object",
        properties: {
          boardId: { type: "string" },
        },
      },
    },
  },
};

/**
 * Pure UTF-8 byte length helper (safe on QuickJS/NSH where Node `Buffer` is absent).
 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

interface ForbiddenCopyRule {
  readonly id: string;
  readonly pattern: RegExp;
}

const FORBIDDEN_COPY_RULES: readonly ForbiddenCopyRule[] = [
  { id: "legacy_hub_name", pattern: /\bagents\s+hub\b/i },
  { id: "legacy_brain_zh", pattern: /\u5927\u8111/ },
  { id: "legacy_foreman_brain", pattern: /foreman\s*\u8111/i },
  { id: "attribution_leak", pattern: /designme\.dev/i },
  { id: "raw_hc_keep_flag", pattern: /hc\s+--keep/i },
  { id: "internal_skill_prefix", pattern: /\/skill:/i },
];

/** Returns the rule IDs / matched snippets of forbidden UI copy found in `text`. */
export function findForbiddenCopy(text: string): readonly string[] {
  if (typeof text !== "string" || text.length === 0) return [];
  const hits: string[] = [];
  for (const rule of FORBIDDEN_COPY_RULES) {
    const match = rule.pattern.exec(text);
    if (match !== null) {
      hits.push(match[0]);
    }
  }
  return hits;
}

/** True when `text` contains any forbidden legacy term, flag, or attribution leak. */
export function hasForbiddenUiText(text: string): boolean {
  return findForbiddenCopy(text).length > 0;
}

interface FakeMetricRule {
  readonly pattern: RegExp;
}

const FAKE_METRIC_RULES: readonly FakeMetricRule[] = [
  { pattern: /\u9884\u8ba1(?:\u5b8c\u6210|\u5269\u4f59|\u8017\u65f6)/ },
  { pattern: /\bETA\b/i },
  { pattern: /\u8fdb\u5ea6\s*\d{1,3}\s*%/ },
  { pattern: /\b\d{1,3}\s*%\s*(?:\u5b8c\u6210|done|progress|complete|completed)\b/i },
  { pattern: /\$\s*\d+(?:\.\d{1,2})?/ },
  { pattern: /\bUSD\s*\d+(?:\.\d{1,2})?/i },
  { pattern: /\u9884\u4f30(?:\u8d39\u7528|\u6210\u672c|\u91d1\u989d)/ },
];

/**
 * Flags obvious fabricated ETA, cost, or completion-percentage claims while
 * ignoring honest factual values such as standalone zoom readouts (`100%`).
 */
export function detectFakeMetrics(text: string): readonly string[] {
  if (typeof text !== "string" || text.length === 0) return [];
  const hits: string[] = [];
  for (const rule of FAKE_METRIC_RULES) {
    const match = rule.pattern.exec(text);
    if (match !== null) {
      hits.push(match[0]);
    }
  }
  return hits;
}
