/**
 * Streaming OpenUI parser, authority guard, S6 plain-QA suppression, AST
 * sanitizer, and graceful fallback for Morning Star Factory dynamic canvas.
 *
 * Wraps `@openuidev/lang-core` `createStreamingParser(OPENUI_LIBRARY_JSON_SCHEMA, "CanvasBoard")`.
 * Never throws on malformed or streaming input.
 */
import {
  createStreamingParser,
  isElementNode,
  type ElementNode,
  type ParseResult,
  type StreamParser,
} from "@openuidev/lang-core";
import { validateOpenUIAction, type SafeOpenUIAction } from "./actions";
import {
  DECISION_CARD_PRESELECTION_FIELD_SET,
  MAX_BOARD_COMPONENTS,
  MAX_BOARD_DEPTH,
  MAX_DSL_BYTES,
  OPENUI_LIBRARY_JSON_SCHEMA,
  detectFakeMetrics,
  findForbiddenCopy,
  isAllowedOpenUIComponent,
  utf8ByteLength,
  type OpenUIComponentName,
} from "./library-schema";
import {
  extractLiveRefQueries,
  parseLiveRefQueryExpr,
  type LiveRefQuerySpec,
} from "./live-ref";

export type OpenUIWarningCode =
  | "UNKNOWN_COMPONENT_DROPPED"
  | "COMPONENT_CAP_EXCEEDED"
  | "DEPTH_CAP_EXCEEDED"
  | "DECISION_CARD_PRESELECTION_STRIPPED"
  | "LIVE_REF_QUERY_DENIED"
  | "ACTION_REJECTED"
  | "ARTIFACT_LINK_REJECTED"
  | "FORBIDDEN_COPY_DETECTED"
  | "FAKE_METRIC_DETECTED"
  | "PARSER_DIAGNOSTIC";

export interface OpenUIWarning {
  readonly code: OpenUIWarningCode;
  readonly component?: string;
  readonly message: string;
}

export interface SanitizedOpenUINode {
  readonly type: "element";
  readonly typeName: OpenUIComponentName;
  readonly props: Readonly<Record<string, unknown>>;
  readonly partial: boolean;
  readonly statementId?: string;
  readonly componentId?: string;
}

export interface OpenUIBoardOutcome {
  readonly kind: "board";
  readonly surfaceId: string;
  readonly dsl: string;
  readonly root: SanitizedOpenUINode;
  readonly title: string;
  readonly warnings: readonly OpenUIWarning[];
  readonly liveRefs: readonly LiveRefQuerySpec[];
  readonly componentCount: number;
  readonly streaming: boolean;
}

export interface OpenUIFallbackOutcome {
  readonly kind: "fallback";
  readonly surfaceId: string;
  readonly dsl: string;
  readonly reason: string;
  readonly summary: string;
  readonly warnings: readonly OpenUIWarning[];
}

export interface OpenUIPlainTextOutcome {
  readonly kind: "plain_text";
  readonly text: string;
}

export interface OpenUIRejectedOutcome {
  readonly kind: "rejected";
  readonly code: "OPENUI_AUTHORITY_DENIED";
  readonly message: string;
}

export type OpenUIParseOutcome =
  | OpenUIBoardOutcome
  | OpenUIFallbackOutcome
  | OpenUIPlainTextOutcome
  | OpenUIRejectedOutcome;

export interface ParseOpenUIReplyInput {
  readonly text: string;
  readonly source: string;
  readonly surfaceId?: string;
  readonly streaming?: boolean;
}

const FENCE_OPEN_RE = /(?:^|\n)[ \t]*```openui(?:-lang)?[ \t]*(?:\n|$)/i;
const ROOT_CANVAS_RE = /(?:^|\n)[ \t]*root[ \t]*=[ \t]*CanvasBoard[ \t]*\(/;
const DANGEROUS_ARTIFACT_URL_RE = /(?:https?:\/\/|javascript:|vbscript:|data:text\/html)/i;
const HTML_TAG_RE = /<\s*\/?[a-z][a-z0-9-]*\b[^>]*>/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Extracts OpenUI DSL from either a fenced ```openui block (closed or streaming)
 * or raw statements containing `root = CanvasBoard(`. Returns `null` when the
 * reply is plain QA text (S6 suppression).
 */
export function extractOpenUIDsl(text: string): string | null {
  if (typeof text !== "string" || text.trim().length === 0) return null;

  const fenceMatch = FENCE_OPEN_RE.exec(text);
  if (fenceMatch !== null) {
    const startIdx = fenceMatch.index + fenceMatch[0].length;
    const afterOpen = text.slice(startIdx);
    const closeIdx = afterOpen.search(/(?:^|\n)[ \t]*```[ \t]*(?:\n|$)/);
    const body = closeIdx >= 0 ? afterOpen.slice(0, closeIdx) : afterOpen;
    return body.trim();
  }

  const rootMatch = ROOT_CANVAS_RE.exec(text);
  if (rootMatch !== null) {
    const lines = text.split("\n");
    const rootLineIdx = lines.findIndex((line) =>
      /^[ \t]*root[ \t]*=[ \t]*CanvasBoard[ \t]*\(/.test(line),
    );
    if (rootLineIdx < 0) return null;
    // Include any preceding helper assignment statements in the same block.
    let firstStmtIdx = rootLineIdx;
    for (let i = rootLineIdx - 1; i >= 0; i--) {
      const trimmed = lines[i].trim();
      if (trimmed.length === 0) break;
      if (/^[A-Za-z_][\w]*[ \t]*=/.test(trimmed)) {
        firstStmtIdx = i;
      } else {
        break;
      }
    }
    return lines.slice(firstStmtIdx).join("\n").trim();
  }

  return null;
}

/** Unwraps `@openuidev/lang-core` AST value nodes into plain JS values. */
function unwrapAstValue(value: unknown, depth = 0): unknown {
  if (depth > 12 || value === null || value === undefined) return value;
  if (isElementNode(value)) return value;
  if (Array.isArray(value)) {
    return value.map((item) => unwrapAstValue(item, depth + 1));
  }
  if (!isPlainRecord(value)) return value;

  if (typeof value.k === "string") {
    switch (value.k) {
      case "Str":
        return typeof value.v === "string" ? value.v : "";
      case "Num":
        return typeof value.v === "number" ? value.v : 0;
      case "Bool":
        return Boolean(value.v);
      case "Null":
        return null;
      case "Arr":
        return Array.isArray(value.els)
          ? value.els.map((el) => unwrapAstValue(el, depth + 1))
          : [];
      case "Obj": {
        const out: Record<string, unknown> = {};
        if (Array.isArray(value.entries)) {
          for (const entry of value.entries) {
            if (Array.isArray(entry) && typeof entry[0] === "string") {
              out[entry[0]] = unwrapAstValue(entry[1], depth + 1);
            }
          }
        }
        return out;
      }
      case "Comp": {
        const name = typeof value.name === "string" ? value.name : "";
        const params: Record<string, unknown> = {};
        if (isPlainRecord(value.mappedProps)) {
          for (const [pk, pv] of Object.entries(value.mappedProps)) {
            params[pk] = unwrapAstValue(pv, depth + 1);
          }
        }
        if (name === "Query") {
          const rawQueryName = Array.isArray(value.args) && value.args.length > 0
            ? unwrapAstValue(value.args[0], depth + 1)
            : params.name;
          if (typeof rawQueryName === "string") {
            return `Query("${rawQueryName}")`;
          }
        }
        if (name === "ToAssistant") {
          const msg = typeof params.message === "string"
            ? params.message
            : Array.isArray(value.args) && value.args.length > 0
              ? String(unwrapAstValue(value.args[0], depth + 1) ?? "")
              : "";
          return { action: "@ToAssistant", params: { message: msg } };
        }
        return {
          action: name,
          params: Object.keys(params).length > 0 ? params : undefined,
        };
      }
      default:
        return value;
    }
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = unwrapAstValue(v, depth + 1);
  }
  return out;
}

function scanTextGuardrails(
  value: unknown,
  component: string,
  warnings: OpenUIWarning[],
  depth = 0,
): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === "string") {
    const forbidden = findForbiddenCopy(value);
    if (forbidden.length > 0) {
      warnings.push({
        code: "FORBIDDEN_COPY_DETECTED",
        component,
        message: `Forbidden UI copy detected in ${component}: ${forbidden.join(", ")}.`,
      });
    }
    const fakeMetrics = detectFakeMetrics(value);
    if (fakeMetrics.length > 0) {
      warnings.push({
        code: "FAKE_METRIC_DETECTED",
        component,
        message: `Potential fabricated metric detected in ${component}: ${fakeMetrics.join(", ")}.`,
      });
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) scanTextGuardrails(item, component, warnings, depth + 1);
    return;
  }
  if (isPlainRecord(value) && !isElementNode(value)) {
    for (const val of Object.values(value)) {
      scanTextGuardrails(val, component, warnings, depth + 1);
    }
  }
}

interface SanitizeState {
  componentCount: number;
  readonly warnings: OpenUIWarning[];
}

function sanitizeActionBarItems(
  rawActions: unknown,
  warnings: OpenUIWarning[],
): readonly SafeOpenUIAction[] {
  if (!Array.isArray(rawActions)) return [];
  const safe: SafeOpenUIAction[] = [];
  for (const entry of rawActions) {
    const unwrapped = unwrapAstValue(entry);
    if (!isPlainRecord(unwrapped)) {
      warnings.push({
        code: "ACTION_REJECTED",
        component: "ActionBar",
        message: "Dropped malformed ActionBar entry (expected object).",
      });
      continue;
    }
    const rawActionField = unwrapped.action;
    let actionName = "";
    let params = isPlainRecord(unwrapped.params) ? { ...unwrapped.params } : undefined;
    if (typeof rawActionField === "string") {
      actionName = rawActionField;
    } else if (isPlainRecord(rawActionField) && typeof rawActionField.action === "string") {
      actionName = rawActionField.action;
      if (isPlainRecord(rawActionField.params)) {
        params = { ...(params ?? {}), ...rawActionField.params };
      }
    }
    const check = validateOpenUIAction(
      {
        label: typeof unwrapped.label === "string" ? unwrapped.label : undefined,
        action: actionName,
        tone:
          unwrapped.tone === "primary" ||
          unwrapped.tone === "secondary" ||
          unwrapped.tone === "danger" ||
          unwrapped.tone === "ghost"
            ? unwrapped.tone
            : undefined,
        params,
      },
      "ActionBar",
    );
    if (!check.ok) {
      warnings.push({
        code: "ACTION_REJECTED",
        component: "ActionBar",
        message: `[${check.code}] ${check.message}`,
      });
      continue;
    }
    safe.push(check.value);
  }
  return safe;
}

function sanitizeElement(
  el: ElementNode,
  depth: number,
  state: SanitizeState,
): SanitizedOpenUINode | null {
  if (!isAllowedOpenUIComponent(el.typeName)) {
    state.warnings.push({
      code: "UNKNOWN_COMPONENT_DROPPED",
      component: el.typeName,
      message: `Dropped unknown component "${el.typeName}" outside the 12-component whitelist.`,
    });
    return null;
  }

  if (depth > MAX_BOARD_DEPTH) {
    state.warnings.push({
      code: "DEPTH_CAP_EXCEEDED",
      component: el.typeName,
      message: `Dropped "${el.typeName}" exceeding max depth ${MAX_BOARD_DEPTH}.`,
    });
    return null;
  }

  if (state.componentCount >= MAX_BOARD_COMPONENTS) {
    state.warnings.push({
      code: "COMPONENT_CAP_EXCEEDED",
      component: el.typeName,
      message: `Dropped "${el.typeName}" exceeding max component cap ${MAX_BOARD_COMPONENTS}.`,
    });
    return null;
  }

  state.componentCount += 1;
  const typeName = el.typeName;
  const sanitizedProps: Record<string, unknown> = {};

  for (const [key, rawVal] of Object.entries(el.props ?? {})) {
    if (typeName === "DecisionCard" && DECISION_CARD_PRESELECTION_FIELD_SET.has(key)) {
      state.warnings.push({
        code: "DECISION_CARD_PRESELECTION_STRIPPED",
        component: "DecisionCard",
        message: `Stripped forbidden preselection field "${key}" from DecisionCard.`,
      });
      continue;
    }

    if (key === "children" && Array.isArray(rawVal)) {
      const nextChildren: SanitizedOpenUINode[] = [];
      for (const child of rawVal) {
        if (isElementNode(child)) {
          const clean = sanitizeElement(child, depth + 1, state);
          if (clean !== null) nextChildren.push(clean);
        }
      }
      sanitizedProps.children = nextChildren;
      continue;
    }

    if (typeName === "ActionBar" && key === "actions") {
      sanitizedProps.actions = sanitizeActionBarItems(rawVal, state.warnings);
      continue;
    }

    const unwrapped = unwrapAstValue(rawVal);

    if (key === "queryRef" && typeof unwrapped === "string") {
      const parsedQuery = parseLiveRefQueryExpr(unwrapped);
      if (!parsedQuery.ok) {
        state.warnings.push({
          code: "LIVE_REF_QUERY_DENIED",
          component: typeName,
          message: parsedQuery.message,
        });
        continue;
      }
      sanitizedProps.queryRef = parsedQuery.query.raw;
      continue;
    }

    if (typeName === "MetricStrip" && key === "items" && Array.isArray(unwrapped)) {
      sanitizedProps.items = unwrapped.map((item) => {
        if (!isPlainRecord(item)) return item;
        const nextItem = { ...item };
        if (typeof nextItem.queryRef === "string") {
          const parsedQuery = parseLiveRefQueryExpr(nextItem.queryRef);
          if (!parsedQuery.ok) {
            state.warnings.push({
              code: "LIVE_REF_QUERY_DENIED",
              component: "MetricStrip",
              message: parsedQuery.message,
            });
            delete nextItem.queryRef;
          } else {
            nextItem.queryRef = parsedQuery.query.raw;
          }
        }
        return nextItem;
      });
      continue;
    }

    if (typeName === "DecisionCard" && key === "options" && Array.isArray(unwrapped)) {
      sanitizedProps.options = unwrapped.map((opt) => {
        if (!isPlainRecord(opt)) return opt;
        const cleanedOpt: Record<string, unknown> = {};
        for (const [ok, ov] of Object.entries(opt)) {
          if (DECISION_CARD_PRESELECTION_FIELD_SET.has(ok)) {
            state.warnings.push({
              code: "DECISION_CARD_PRESELECTION_STRIPPED",
              component: "DecisionCard",
              message: `Stripped forbidden preselection field "${ok}" from DecisionCard option.`,
            });
            continue;
          }
          cleanedOpt[ok] = ov;
        }
        return cleanedOpt;
      });
      continue;
    }

    sanitizedProps[key] = unwrapped;
  }

  if (typeName === "ArtifactLink") {
    const targetType = sanitizedProps.targetType;
    const path = typeof sanitizedProps.path === "string" ? sanitizedProps.path : "";
    const label = typeof sanitizedProps.label === "string" ? sanitizedProps.label : "";
    if (
      (targetType !== "mstar_view" && targetType !== "mind") ||
      DANGEROUS_ARTIFACT_URL_RE.test(path) ||
      DANGEROUS_ARTIFACT_URL_RE.test(label) ||
      HTML_TAG_RE.test(path) ||
      HTML_TAG_RE.test(label)
    ) {
      state.warnings.push({
        code: "ARTIFACT_LINK_REJECTED",
        component: "ArtifactLink",
        message: "Dropped ArtifactLink with invalid targetType or unsafe URL/HTML.",
      });
      return null;
    }
  }

  scanTextGuardrails(sanitizedProps, typeName, state.warnings);

  return {
    type: "element",
    typeName,
    props: sanitizedProps,
    partial: el.partial,
    statementId: el.statementId,
    componentId: el.componentId,
  };
}

function buildFallback(
  surfaceId: string,
  dsl: string,
  reason: string,
  warnings: readonly OpenUIWarning[],
): OpenUIFallbackOutcome {
  const preview = dsl.trim().slice(0, 240);
  const summary = preview.length > 0
    ? `未能渲染动态画板（${reason}）。原始内容摘要：${preview}`
    : `未能渲染动态画板（${reason}）。`;
  return {
    kind: "fallback",
    surfaceId,
    dsl,
    reason,
    summary,
    warnings,
  };
}

function finalizeParseResult(
  parseResult: ParseResult,
  dsl: string,
  surfaceId: string,
  streaming: boolean,
): OpenUIParseOutcome {
  const warnings: OpenUIWarning[] = [];
  for (const err of parseResult.meta.errors ?? []) {
    warnings.push({
      code: "PARSER_DIAGNOSTIC",
      component: err.component || undefined,
      message: err.message,
    });
  }

  if (parseResult.root === null) {
    return buildFallback(surfaceId, dsl, "no valid CanvasBoard root parsed", warnings);
  }

  if (parseResult.root.typeName !== "CanvasBoard") {
    return buildFallback(
      surfaceId,
      dsl,
      `root component "${parseResult.root.typeName}" must be CanvasBoard`,
      warnings,
    );
  }

  const state: SanitizeState = { componentCount: 0, warnings };
  const sanitizedRoot = sanitizeElement(parseResult.root, 1, state);
  if (sanitizedRoot === null) {
    return buildFallback(surfaceId, dsl, "CanvasBoard root dropped by safety sanitizer", warnings);
  }

  const rawTitle = sanitizedRoot.props.title;
  const title = typeof rawTitle === "string" && rawTitle.trim().length > 0
    ? rawTitle.trim()
    : "动态画板";
  const liveRefs = extractLiveRefQueries(sanitizedRoot);

  return {
    kind: "board",
    surfaceId,
    dsl,
    root: sanitizedRoot,
    title,
    warnings,
    liveRefs,
    componentCount: state.componentCount,
    streaming: streaming || parseResult.meta.incomplete,
  };
}

/**
 * Parses an assistant reply into a sanitized OpenUI board, graceful fallback
 * card, plain QA text (S6 suppression), or authority rejection.
 */
export function parseOpenUIReply(input: ParseOpenUIReplyInput): OpenUIParseOutcome {
  if (input.source !== "assistant") {
    return {
      kind: "rejected",
      code: "OPENUI_AUTHORITY_DENIED",
      message: `Only source "assistant" may render OpenUI boards; received "${input.source}".`,
    };
  }

  const surfaceId = input.surfaceId ?? "surface-default";
  const dsl = extractOpenUIDsl(input.text);
  if (dsl === null) {
    return { kind: "plain_text", text: input.text };
  }

  const bytes = utf8ByteLength(dsl);
  if (bytes > MAX_DSL_BYTES) {
    return buildFallback(
      surfaceId,
      dsl.slice(0, 512),
      `DSL payload ${bytes} bytes exceeds limit ${MAX_DSL_BYTES}`,
      [],
    );
  }

  if (dsl.length === 0) {
    return buildFallback(surfaceId, dsl, "empty OpenUI block", []);
  }

  try {
    const parser = createStreamingParser(OPENUI_LIBRARY_JSON_SCHEMA, "CanvasBoard");
    const result = parser.push(dsl, !(input.streaming ?? false));
    return finalizeParseResult(result, dsl, surfaceId, input.streaming ?? false);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return buildFallback(surfaceId, dsl, `parser exception: ${message}`, []);
  }
}

export interface IncrementalOpenUIParser {
  push(chunk: string, complete?: boolean): OpenUIParseOutcome;
  set(fullText: string, complete?: boolean): OpenUIParseOutcome;
  reset(): void;
}

/**
 * Stateful streaming wrapper for feeding 20/40/60/80/100% chunks progressively
 * without ever throwing on incomplete or malformed trailing syntax.
 */
export function createIncrementalOpenUIParser(
  source: string = "assistant",
  surfaceId: string = "surface-stream",
): IncrementalOpenUIParser {
  let rawBuffer = "";
  let inner: StreamParser | null = null;
  let lastDsl = "";

  function resetInner(): void {
    inner = null;
    lastDsl = "";
  }

  function evaluate(complete: boolean): OpenUIParseOutcome {
    if (source !== "assistant") {
      return {
        kind: "rejected",
        code: "OPENUI_AUTHORITY_DENIED",
        message: `Only source "assistant" may render OpenUI boards; received "${source}".`,
      };
    }

    const dsl = extractOpenUIDsl(rawBuffer);
    if (dsl === null) {
      resetInner();
      return { kind: "plain_text", text: rawBuffer };
    }

    const bytes = utf8ByteLength(dsl);
    if (bytes > MAX_DSL_BYTES) {
      return buildFallback(
        surfaceId,
        dsl.slice(0, 512),
        `DSL payload ${bytes} bytes exceeds limit ${MAX_DSL_BYTES}`,
        [],
      );
    }

    if (dsl.length === 0) {
      return buildFallback(surfaceId, dsl, "streaming OpenUI block awaiting content", []);
    }

    try {
      if (inner === null || !dsl.startsWith(lastDsl)) {
        inner = createStreamingParser(OPENUI_LIBRARY_JSON_SCHEMA, "CanvasBoard");
        lastDsl = "";
      }
      const delta = dsl.slice(lastDsl.length);
      const parseResult = delta.length > 0
        ? inner.push(delta, complete)
        : inner.getResult(complete);
      lastDsl = dsl;
      return finalizeParseResult(parseResult, dsl, surfaceId, !complete);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      resetInner();
      return buildFallback(surfaceId, dsl, `streaming parser exception: ${message}`, []);
    }
  }

  return {
    push(chunk: string, complete = false): OpenUIParseOutcome {
      rawBuffer += chunk;
      return evaluate(complete);
    },
    set(fullText: string, complete = false): OpenUIParseOutcome {
      if (!fullText.startsWith(rawBuffer)) {
        resetInner();
      }
      rawBuffer = fullText;
      return evaluate(complete);
    },
    reset(): void {
      rawBuffer = "";
      resetInner();
    },
  };
}
