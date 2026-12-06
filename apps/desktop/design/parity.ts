import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { ConversationEntry, ConversationSnapshot } from "@mstar-factory/hub";

import {
  conversationModel,
  conversationState,
  conversationView,
  focusTransition,
  type ConversationEvent,
  type ConversationState,
  type ConversationView,
  type FocusTarget,
  type MessageOutcome,
} from "../src/conversation.ts";
import {
  parseUnits,
  type ConversationFixture,
  type FixtureCounts,
  type StateRule,
  type StateVariant,
  type UnitNode,
} from "./fixture.ts";

export type Layer = "structure" | "appearance" | "behaviour";

export interface ParityDifference {
  readonly layer: Layer;
  readonly unit: string;
  readonly detail: string;
}

export interface ParityCounts {
  readonly structure: {
    readonly units: number;
    readonly product: number;
    readonly fixtureOnly: number;
    readonly controls: number;
    readonly templates: number;
  };
  readonly appearance: {
    readonly declarations: number;
    readonly tokens: number;
    readonly breakpoints: number;
    readonly documentTokens: number;
    readonly globals: number;
  };
  readonly behaviour: { readonly states: number; readonly rules: number };
}

export interface ImplementedState {
  readonly send: "text" | "off";
  readonly retry: "hidden" | "available" | "disabled";
  readonly composer: "editable" | "cleared";
  readonly focus: "none" | "composer" | "draft";
  /** The fixture copy key the implementation shows, or null. */
  readonly status: string | null;
}

export type ParityReport =
  | { readonly ok: true; readonly counts: ParityCounts; readonly differences: readonly [] }
  | {
      readonly ok: false;
      readonly reason: "baseline-missing";
      readonly owed: FixtureCounts | "unknown";
      readonly differences: readonly ParityDifference[];
    }
  | {
      readonly ok: false;
      readonly reason: "differences";
      readonly counts: ParityCounts;
      readonly differences: readonly ParityDifference[];
    };

/** Baseline token name without its `--`, then the `colors` key of `DESIGN.md` that carries its value. */
export const DESIGN_TOKEN_NAMES: Readonly<Record<string, string>> = {
  panel: "background-100",
  card: "background-200",
  "bubble-bot": "background-300",
  "panel-edge": "gray-400",
  "bubble-bot-edge": "gray-500",
  "ink-faint": "gray-800",
  "ink-dim": "gray-900",
  ink: "gray-1000",
  "bubble-user": "blue-700",
  danger: "amber-700",
};

/** `danger` is carried by two semantic names in DESIGN.md; the second color key is checked beside the map. */
const DANGER_SECOND_COLOR = "red-700";

/** One declaration per layer summary is compared; these are the units with no host document of their own. */
const HOST_PLACEMENT: Readonly<Record<string, true>> = { position: true };

const UNIT_SELECTOR = /\[data-unit="([^"]*)"\]/g;

function normalizeValue(value: string, tokens: Readonly<Record<string, string>>): string {
  return value
    .replace(/var\((--[A-Za-z0-9-]+)\)/g, (match, name: string) => tokens[name.slice(2)] ?? match)
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeSelector(selector: string): string {
  return selector
    .replace(/\[hidden(?:="hidden")?\]/g, "[hidden]")
    .replace(/#(?:foreman-conversation|conversation)\b/g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*([>+~])\s*/g, " $1 ")
    .trim();
}

/** Words that continue an at-rule prelude; no selector in either document starts with one. */
const CONTEXT_WORD = /^(?:and|or|not|only|to|all|print|screen|speech)$/i;

/** The index just past the parentheses that open at `index`, nesting counted outside strings and escapes. */
function skipParentheses(text: string, index: number): number {
  let depth = 0;
  while (index < text.length) {
    const character = text[index];
    // An escape consumes the next character, so `\"` or `\(` inside an identifier is not a delimiter.
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (character === '"' || character === "'") {
      index += 1;
      while (index < text.length && text[index] !== character) index += text[index] === "\\" ? 2 : 1;
      index += 1;
      continue;
    }
    if (character === "(") depth += 1;
    else if (character === ")") depth -= 1;
    index += 1;
    if (depth === 0) break;
  }
  return index;
}

/**
 * The fixture stores the at-rule context and the selector space-joined, so a prefix is split by
 * consuming each prelude in turn: `@name`, a balanced condition, a function-form token such as
 * `selector(...)`, or a prelude word, with any whitespace between tokens. The selector starts at
 * the first other token, so `@supports selector(body#conversation) @scope  (body)` keeps its
 * prelude whatever the spacing around it.
 */
function splitKeyPrefix(prefix: string): { readonly context: string; readonly selector: string } {
  if (!prefix.startsWith("@")) return { context: "", selector: prefix };
  let index = 0;
  while (index < prefix.length) {
    while (/\s/.test(prefix[index] ?? "")) index += 1;
    if (index >= prefix.length) break;
    const character = prefix[index];
    if (character === "@") {
      index += 1;
      while (/[A-Za-z-]/.test(prefix[index] ?? "")) index += 1;
      continue;
    }
    if (character === "(") {
      index = skipParentheses(prefix, index);
      continue;
    }
    const word = /^[A-Za-z-]+/.exec(prefix.slice(index))?.[0] ?? "";
    if (word.length === 0) break;
    const after = index + word.length;
    // A function-form prelude (`selector(...)`, `style(...)`) is context whatever the function is.
    if (prefix[after] === "(") {
      index = skipParentheses(prefix, after);
      continue;
    }
    if (!CONTEXT_WORD.test(word)) break;
    index = after;
  }
  return { context: prefix.slice(0, index).trim(), selector: prefix.slice(index).trim() };
}

/**
 * Both comparison directions build keys from structured parts: the context bytes as written
 * (whitespace included) and the selector normalized, so `@scope (body#conversation)` never compares
 * equal to `@scope (body)`.
 */
function declarationKey(context: string, selector: string, property: string): string {
  const normalized = normalizeSelector(selector);
  return `${context.length === 0 ? normalized : `${context} ${normalized}`}|${property}`;
}

function splitFixtureKey(key: string): {
  readonly context: string;
  readonly selector: string;
  readonly property: string;
} {
  const { selector, property } = splitDeclaration(key);
  return { ...splitKeyPrefix(selector), property };
}

function readStyle(html: string): string {
  return /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? "";
}

/** Every `@media` prelude as written, so unrecognized features and operators compare too. */
function readMediaConditions(css: string): readonly string[] {
  return [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/@media([^{]*)\{/g)]
    .map((match) => (match[1] ?? "").replace(/\s+/g, " ").trim())
    .filter((condition) => condition.length > 0);
}

const HOST_SCOPE = /#(foreman-conversation|conversation)(?![A-Za-z0-9_-])/g;

/** Split a selector at its top-level combinators, so the host's compound can be told from the unit's. */
function selectorCompounds(selector: string): readonly string[] {
  const compounds: string[] = [];
  let depth = 0;
  let current = "";
  for (const character of selector) {
    if (character === "[" || character === "(") depth += 1;
    else if (character === "]" || character === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && (character === ">" || character === "+" || character === "~" || /\s/.test(character))) {
      if (current.trim().length > 0) compounds.push(current.trim());
      current = "";
      continue;
    }
    current += character;
  }
  if (current.trim().length > 0) compounds.push(current.trim());
  return compounds;
}

/**
 * The baseline is a standalone page and its selectors carry no host ID; the implementation embeds
 * the same units under two hosts. A declaration under the other host no longer reaches the unit,
 * and neither does one that composes the host ID onto the unit itself instead of an ancestor
 * (only the launcher and panel elements carry their host ID).
 */
function scopeProblem(unit: string, selector: string): string | null {
  const required = unit === "launcher" ? "#foreman-conversation" : "#conversation";
  const hosts = [...selector.matchAll(HOST_SCOPE)].map((match) => match[0]);
  if (!hosts.includes(required) || hosts.some((host) => host !== required)) {
    return `scope: expected ${required}, declared ${hosts.length > 0 ? hosts.join(" ") : "none"}`;
  }
  const compounds = selectorCompounds(selector);
  const unitIndex = compounds.findLastIndex((compound) => compound.includes(`[data-unit="${unit}"]`));
  const hostIndexes = compounds.flatMap((compound, index) => (compound.match(HOST_SCOPE) === null ? [] : [index]));
  if (unit === "launcher" || unit === "panel") {
    return hostIndexes.includes(unitIndex) ? null : `scope: expected ${required} on the unit, declared as an ancestor`;
  }
  return hostIndexes.some((index) => index < unitIndex)
    ? null
    : `scope: expected ${required} as an ancestor, declared on the unit`;
}

/**
 * The fixture reader requires the baseline's XHTML subset; the implementation is ordinary HTML.
 * Quoting a bare boolean attribute is a document-language phantom, not a difference.
 */
function readImplementationUnits(html: string): readonly UnitNode[] {
  return parseUnits(html.replace(/\s(hidden|disabled)(?=[\s>])/g, ' $1="$1"'));
}

interface ImplementationCss {
  /** `${context}${context ? " " : ""}${selector}|${property}` to the declared value, its raw selector and at-rule context. */
  readonly declarations: ReadonlyMap<
    string,
    { readonly value: string; readonly selector: string; readonly context: string }
  >;
  readonly tokens: Readonly<Record<string, string>>;
  /** Every custom-property declaration in source order, with the rule that carries it. */
  readonly tokenDeclarations: ReadonlyMap<
    string,
    readonly { readonly selector: string; readonly context: string; readonly value: string }[]
  >;
  /** `${#host}|${property}` to every declaration on the host itself, with its at-rule context. */
  readonly hostDeclarations: ReadonlyMap<
    string,
    readonly { readonly context: string; readonly value: string }[]
  >;
  readonly breakpoints: readonly string[];
}

function readImplementationCss(css: string): ImplementationCss {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const declarations = new Map<
    string,
    { readonly value: string; readonly selector: string; readonly context: string }
  >();
  const tokens: Record<string, string> = {};
  const tokenDeclarations = new Map<
    string,
    { readonly selector: string; readonly context: string; readonly value: string }[]
  >();
  const hostDeclarations = new Map<string, { readonly context: string; readonly value: string }[]>();
  const breakpoints: string[] = [];
  const contexts: string[] = [];
  let buffer = "";
  let index = 0;

  const addBreakpoint = (kind: string, expression: string): void => {
    const key = `${kind}:${expression}`;
    if (!breakpoints.includes(key)) breakpoints.push(key);
  };

  const apply = (head: string, body: string, context: string): void => {
    for (const declaration of body.split(";")) {
      const trimmed = declaration.trim();
      if (trimmed.length === 0) continue;
      const colon = trimmed.indexOf(":");
      if (colon <= 0) continue;
      const property = trimmed.slice(0, colon).trim();
      const value = trimmed.slice(colon + 1).trim();
      if (property.length === 0 || value.length === 0) continue;
      if (property.startsWith("--") && head.includes("#conversation")) {
        const name = property.slice(2);
        tokens[name] = value;
        for (const part of head.split(",")) {
          const selector = part.trim();
          if (!selector.includes("#conversation")) continue;
          const bucket = tokenDeclarations.get(name) ?? [];
          bucket.push({ selector, context, value });
          tokenDeclarations.set(name, bucket);
        }
        continue;
      }
      for (const part of head.split(",")) {
        const rawSelector = part.trim();
        const selector = normalizeSelector(rawSelector);
        const host = restingHost(rawSelector);
        if (host !== null) {
          const key = `${host}|${property}`;
          const bucket = hostDeclarations.get(key) ?? [];
          bucket.push({ context, value });
          hostDeclarations.set(key, bucket);
        }
        const matches = [...selector.matchAll(UNIT_SELECTOR)];
        const last = matches[matches.length - 1];
        if (last === undefined || last[1] === undefined) continue;
        const key = declarationKey(context, rawSelector, property);
        declarations.set(key, { value, selector: rawSelector, context });
      }
    }
  };

  while (index < source.length) {
    const character = source[index];
    if (character === "{") {
      const head = buffer.trim();
      buffer = "";
      if (head.length === 0) {
        index += 1;
        continue;
      }
      if (head.startsWith("@")) {
        if (head.startsWith("@media")) {
          for (const match of head.matchAll(/\(([^)]+)\)/g)) {
            const condition = (match[1] ?? "").trim();
            const width = /^(?:max|min)-width:\s*(.+)$/.exec(condition);
            if (width !== null && width[1] !== undefined) {
              addBreakpoint("width", width[1].trim());
              continue;
            }
            const motion = /^prefers-reduced-motion:\s*(.+)$/.exec(condition);
            if (motion !== null && motion[1] !== undefined) addBreakpoint("motion", motion[1].trim());
          }
        }
        contexts.push(head);
        index += 1;
        continue;
      }
      const end = source.indexOf("}", index);
      if (end === -1) break;
      apply(head, source.slice(index + 1, end), contexts.join(" "));
      index = end + 1;
      continue;
    }
    if (character === "}") {
      if (contexts.length > 0) contexts.pop();
      index += 1;
      continue;
    }
    buffer += character;
    index += 1;
  }

  return { declarations, tokens, tokenDeclarations, hostDeclarations, breakpoints };
}

/**
 * The unit attribute each product host carries at rest. A declaration reaches the visible host
 * only from a rule that applies to it unconditionally: the host ID alone or with this attribute.
 */
const RESTING_HOST_ATTRIBUTE: Readonly<Record<string, string>> = {
  "#conversation": 'data-unit="panel"',
  "#foreman-conversation": 'data-unit="launcher"',
};

/** The host a selector reaches at rest, or `null` for a conditional, classed or descendant placement. */
function restingHost(selector: string): string | null {
  const compounds = selectorCompounds(selector);
  if (compounds.length !== 1) return null;
  const compound = compounds[0] ?? "";
  const host = /^#(foreman-conversation|conversation)(?![A-Za-z0-9_-])/.exec(compound)?.[0];
  if (host === undefined) return null;
  const rest = compound.slice(host.length);
  return rest.length === 0 || rest === `[${RESTING_HOST_ATTRIBUTE[host]}]` ? host : null;
}

function splitDeclaration(key: string): { readonly selector: string; readonly property: string } {
  const cut = key.lastIndexOf("|");
  return { selector: key.slice(0, cut), property: key.slice(cut + 1) };
}

/**
 * The baseline page's inherited declarations reach every unit through `body`; the implementation is
 * an overlay inside the console, so each product host re-establishes them itself. The launcher names
 * only the font family, because its own baseline rule already sets size and weight.
 */
const INHERITED_GLOBALS: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
  "body|color": [
    ["#conversation", "color"],
    ["#foreman-conversation", "color"],
  ],
  "body|font": [
    ["#conversation", "font"],
    ["#foreman-conversation", "font-family"],
  ],
};

/** The family list of a `font` shorthand, after its optional style/weight/size prefix. */
function fontFamily(value: string): string {
  return /^(?:[a-z-]+ )*\d[\d.]*[a-z%]*(?:\/[\d.]+)? (.*)$/i.exec(value)?.[1] ?? value;
}

/** A custom property reaches the visible panel only from a resting rule on the host itself. */
function tokenScopeProblem(selector: string, context: string): string | null {
  if (context.length > 0) return `declared under ${context}`;
  if (restingHost(selector) === "#conversation") return null;
  if (!/^#conversation(?![A-Za-z0-9_-])/.test(selector)) return "not on the #conversation host itself";
  const compounds = selectorCompounds(selector);
  const compound = compounds[0] ?? selector;
  return compounds.length === 1
    ? `declared with ${compound.slice("#conversation".length)}`
    : "not on the #conversation host itself";
}

interface StaticControl {
  readonly label: string;
  readonly english: boolean;
}

/** The implementation's `data-copy` controls, read the way the runtime paints them: aria-label or text. */
function readStaticControls(html: string): ReadonlyMap<string, StaticControl> {
  const controls = new Map<string, StaticControl>();
  const pattern = /<([a-z0-9-]+)([^>]*\sdata-copy="([^"]+)"[^>]*)>([\s\S]*?)<\/\1>/gi;
  for (const match of html.matchAll(pattern)) {
    const key = match[3];
    if (key === undefined) continue;
    const attrs = match[2] ?? "";
    const aria = /\saria-label="([^"]*)"/.exec(attrs)?.[1];
    const text = (match[4] ?? "").replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
    controls.set(key, { label: aria ?? text, english: /\slang="en"/.test(attrs) });
  }
  return controls;
}

/** The composer: its own language and placeholder, plus the label that actually names it. */
interface ComposerControl {
  readonly lang: boolean;
  readonly placeholder: string | null;
  readonly label: string | null;
}

/** Comments and template bodies are inert: neither can associate a label with the composer. */
function activeMarkup(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, "");
}

function readComposer(html: string): ComposerControl | null {
  const markup = activeMarkup(html);
  for (const match of markup.matchAll(/<textarea\b([^>]*)>/gi)) {
    const attrs = match[1] ?? "";
    if (!/\sdata-unit="input"/.test(attrs)) continue;
    const id = /\sid="([^"]*)"/.exec(attrs)?.[1] ?? null;
    let label: string | null = null;
    for (const candidate of markup.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label>/gi)) {
      if (id === null || /\sfor="([^"]*)"/.exec(candidate[1] ?? "")?.[1] !== id) continue;
      label = (candidate[2] ?? "").replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
    }
    return {
      lang: /\slang="en"/.test(attrs),
      placeholder: /\splaceholder="([^"]*)"/.exec(attrs)?.[1] ?? null,
      label,
    };
  }
  return null;
}

interface TemplateRoot {
  readonly tag: string;
  readonly marker: string | null;
}

/** The first element inside each `<template data-unit>`, which is what the runtime clones. */
function readTemplateRoots(html: string): ReadonlyMap<string, TemplateRoot> {
  const roots = new Map<string, TemplateRoot>();
  for (const match of html.matchAll(/<template\b([^>]*)>([\s\S]*?)<\/template>/gi)) {
    const name = /\sdata-unit="([^"]+)"/.exec(match[1] ?? "")?.[1];
    if (name === undefined) continue;
    // A comment before the clone's root does not change the element the runtime clones.
    const body = (match[2] ?? "").replace(/^\s*(?:<!--[\s\S]*?-->\s*)*/, "");
    const first = /^<([a-z0-9-]+)\b([^>]*)>/i.exec(body);
    if (first === null) {
      roots.set(name, { tag: "", marker: null });
      continue;
    }
    roots.set(name, {
      tag: first[1] ?? "",
      marker: /\sdata-unit="([^"]+)"/.exec(first[2] ?? "")?.[1] ?? null,
    });
  }
  return roots;
}

function readDarkColors(markdown: string): Readonly<Record<string, string>> {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)?.[1];
  if (frontmatter === undefined) return {};
  const colors: Record<string, string> = {};
  let inColors = false;
  for (const line of frontmatter.split(/\r?\n/)) {
    if (/^colors:\s*$/.test(line)) {
      inColors = true;
      continue;
    }
    if (!inColors) continue;
    const entry = /^\s{2}([A-Za-z0-9_-]+):\s*(.+)$/.exec(line);
    if (entry !== null) {
      const key = entry[1];
      const raw = entry[2];
      if (key !== undefined && raw !== undefined) colors[key] = raw.trim().replace(/^["']|["']$/g, "");
      continue;
    }
    if (/^\S/.test(line)) inColors = false;
  }
  return colors;
}

/** The view `main.ts` hands to its first event: nothing read, nothing sent. */
const EMPTY_VIEW: ConversationView = {
  factoryName: null,
  entries: [],
  connection: "ready",
  turn: { inFlight: false, humanSequence: null },
  candidate: null,
  lastOutcome: null,
  dismissedSuccess: false,
  restoredDraft: null,
  hasLoaded: false,
  admissionGeneration: 0,
  arrived: [],
  arrivalsVisible: false,
  unseen: [],
  reconnected: false,
};

const PROBE_TURN = "turn-1234";
const PROBE_AT = "2026-12-05T09:41:00Z";

function human(sequence: number, text = "hello"): ConversationEntry {
  return { sequence, occurredAt: PROBE_AT, role: "human", text };
}

function foreman(sequence: number, text = "hi"): ConversationEntry {
  return { sequence, occurredAt: PROBE_AT, role: "foreman", text };
}

function turnFailed(sequence: number): ConversationEntry {
  return { sequence, occurredAt: PROBE_AT, role: "turn-failed", text: "" };
}

function snapshot(
  entries: readonly ConversationEntry[] = [],
  turn: ConversationSnapshot["turn"] = { inFlight: false, humanSequence: null },
): ConversationSnapshot {
  return { factoryName: "acme", entries, turn };
}

function readEvent(value: ConversationSnapshot, generation = 0, visible = true): ConversationEvent {
  return { type: "read", generation, visible, outcome: { ok: true, snapshot: value } };
}

const READ_FAILED: ConversationEvent = { type: "read", generation: 0, visible: true, outcome: { ok: false } };
const RETRY_STARTED: ConversationEvent = { type: "retry-started" };
const RESTORED: ConversationEvent = { type: "draft-applied" };

function started(turnId = PROBE_TURN, text = "hello"): ConversationEvent {
  return { type: "send-started", turnId, text };
}

function settled(outcome: MessageOutcome, turnId = PROBE_TURN): ConversationEvent {
  return { type: "send-settled", turnId, outcome };
}

function lost(turnId = PROBE_TURN, text = "hello"): ConversationEvent {
  return { type: "send-failed", turnId, text };
}

/** One event sequence per fixture state row and per variant, each applied from the empty view. */
export const PROBES: Readonly<Record<string, readonly ConversationEvent[]>> = {
  empty: [readEvent(snapshot())],
  "loading history": [],
  sending: [readEvent(snapshot()), started()],
  thinking: [readEvent(snapshot([human(3)], { inFlight: true, humanSequence: 3 }))],
  busy: [readEvent(snapshot([human(3), foreman(4)], { inFlight: true, humanSequence: 5 }))],
  success: [
    readEvent(snapshot([human(3)], { inFlight: true, humanSequence: 3 })),
    readEvent(snapshot([human(3), foreman(4)], { inFlight: false, humanSequence: 3 })),
  ],
  "failure before admission": [
    readEvent(snapshot()),
    started(),
    settled({ status: "refused", reason: "over-bound" }),
    RESTORED,
  ],
  "failure after admission": [
    readEvent(snapshot([human(3), turnFailed(4)], { inFlight: false, humanSequence: 3 })),
  ],
  stale: [readEvent(snapshot([human(3)])), READ_FAILED],
  unavailable: [READ_FAILED],
  reconnect: [readEvent(snapshot()), RETRY_STARTED],
  "reconnect/lost": [readEvent(snapshot()), started(), lost()],
};

function drive(events: readonly ConversationEvent[], from: ConversationView = EMPTY_VIEW): ConversationView {
  return events.reduce(conversationView, from);
}

function copyKey(fixture: ConversationFixture, text: string | null): string | null {
  if (text === null) return null;
  for (const [key, copy] of Object.entries(fixture.copy)) if (copy === text) return key;
  return null;
}

/**
 * The focus the renderer's transition policy applies while the probe runs: the policy is spent
 * once per state change, so the compared value is what the panel would actually do, not the row.
 */
export function focusOutput(fixture: ConversationFixture, events: readonly ConversationEvent[]): FocusTarget {
  let view = EMPTY_VIEW;
  let previous: ConversationState | "idle" | null = null;
  let focus: FocusTarget = "none";
  for (const event of events) {
    view = conversationView(view, event);
    const model = conversationModel(view, fixture);
    focus = focusTransition(previous, model);
    previous = model.state;
  }
  return focus;
}

function implementedState(
  fixture: ConversationFixture,
  row: StateRule,
  variant: StateVariant | null,
): ImplementedState {
  const key = variant === null ? row.name : `${row.name}/${variant.status}`;
  const events = PROBES[key] ?? [];
  const model = conversationModel(drive(events), fixture);
  return {
    send: model.controls.sendDisabled ? "off" : "text",
    retry: model.controls.retryVisible
      ? model.controls.retryDisabled
        ? "disabled"
        : "available"
      : "hidden",
    composer: model.controls.composerEditable ? "editable" : "cleared",
    focus: focusOutput(fixture, events),
    status: copyKey(fixture, model.status?.text ?? null),
  };
}

/** Strict: any difference fails. Every report carries the counts it compared. */
export function compareParity(input: {
  readonly baselineHtml: string | null;
  readonly fixture: ConversationFixture | null;
  readonly indexHtml: string;
  readonly designDark: string;
  readonly stateFor: (row: StateRule, variant: StateVariant | null) => ImplementedState;
}): ParityReport {
  const { baselineHtml, fixture, indexHtml, designDark, stateFor } = input;
  if (baselineHtml === null || fixture === null) {
    return {
      ok: false,
      reason: "baseline-missing",
      owed: fixture?.counts ?? "unknown",
      differences: [],
    };
  }

  const differences: ParityDifference[] = [];

  const productUnits = fixture.units.filter((unit) => unit.scope === "product");
  const fixtureOnlyUnits = fixture.units.filter((unit) => unit.scope === "fixture-only");
  const fixtureNames = new Set(fixture.units.map((unit) => unit.name));
  const topLevel = new Set(fixture.units.filter((unit) => unit.parent === null).map((unit) => unit.name));
  const implementedUnits = readImplementationUnits(indexHtml);
  const implementedByName = new Map(implementedUnits.map((unit) => [unit.name, unit]));

  for (const unit of productUnits) {
    const declared = implementedByName.get(unit.name);
    if (declared === undefined) {
      differences.push({ layer: "structure", unit: unit.name, detail: "missing: no data-unit declaration" });
      continue;
    }
    if (declared.parent !== unit.parent) {
      differences.push({
        layer: "structure",
        unit: unit.name,
        detail: `parent: expected ${unit.parent ?? "none"}, declared ${declared.parent ?? "none"}`,
      });
    }
    if (declared.tag !== unit.tag) {
      differences.push({
        layer: "structure",
        unit: unit.name,
        detail: `tag: expected ${unit.tag}, declared ${declared.tag}`,
      });
    }
    if (declared.children.join(",") !== unit.children.join(",")) {
      differences.push({
        layer: "structure",
        unit: unit.name,
        detail: `children: expected [${unit.children.join(", ")}], declared [${declared.children.join(", ")}]`,
      });
    }
  }
  for (const unit of implementedUnits) {
    if (!fixtureNames.has(unit.name)) {
      differences.push({ layer: "structure", unit: unit.name, detail: "extra: not in the fixture" });
    }
  }
  // The runtime clones a template's first element, so that element must be the unit, not the wrapper.
  const expectedTemplates = readTemplateRoots(baselineHtml);
  const declaredTemplates = readTemplateRoots(indexHtml);
  let templateCount = 0;
  for (const unit of productUnits) {
    const expected = expectedTemplates.get(unit.name);
    if (expected === undefined) continue;
    templateCount += 1;
    const declared = declaredTemplates.get(unit.name);
    // A missing template wrapper is already reported as a missing unit above.
    if (declared === undefined) continue;
    if (declared.marker !== unit.name) {
      differences.push({
        layer: "structure",
        unit: `template ${unit.name}`,
        detail: `cloned root: expected data-unit="${unit.name}", declared ${declared.marker === null ? "none" : `"${declared.marker}"`}`,
      });
    }
    if (declared.tag !== expected.tag) {
      differences.push({
        layer: "structure",
        unit: `template ${unit.name}`,
        detail: `cloned root tag: expected ${expected.tag}, declared ${declared.tag}`,
      });
    }
  }
  // Missing and extra units are reported above; compare the document order of the roots both sides carry.
  const productNames = new Set(productUnits.map((unit) => unit.name));
  const declaredRoots = implementedUnits
    .filter((unit) => unit.parent === null && productNames.has(unit.name))
    .map((unit) => unit.name);
  const declaredRootNames = new Set(declaredRoots);
  const expectedRoots = productUnits
    .filter((unit) => unit.parent === null && declaredRootNames.has(unit.name))
    .map((unit) => unit.name);
  const firstOutOfOrder = expectedRoots.find((name, index) => declaredRoots[index] !== name);
  if (firstOutOfOrder !== undefined) {
    differences.push({
      layer: "structure",
      unit: firstOutOfOrder,
      detail: `root order: expected [${expectedRoots.join(", ")}], declared [${declaredRoots.join(", ")}]`,
    });
  }

  const controls = readStaticControls(indexHtml);
  let controlCount = Object.keys(fixture.controls).length;
  for (const [key, expected] of Object.entries(fixture.controls)) {
    const declared = controls.get(key);
    if (declared === undefined) {
      differences.push({ layer: "structure", unit: `control ${key}`, detail: "missing: no data-copy marker" });
      continue;
    }
    if (declared.label !== expected) {
      differences.push({
        layer: "structure",
        unit: `control ${key}`,
        detail: `copy: expected ${expected}, declared ${declared.label}`,
      });
    }
    if (!declared.english) {
      differences.push({
        layer: "structure",
        unit: `control ${key}`,
        detail: 'lang: expected lang="en" on the control',
      });
    }
  }
  for (const key of controls.keys()) {
    if (!Object.hasOwn(fixture.controls, key)) {
      differences.push({ layer: "structure", unit: `control ${key}`, detail: "extra: not a fixture control" });
    }
  }
  if (implementedByName.has("input")) {
    controlCount += 1;
    const composer = readComposer(indexHtml);
    if (composer === null) {
      differences.push({
        layer: "structure",
        unit: "control composerLabel",
        detail: 'missing: no data-unit="input" textarea',
      });
    } else {
      for (const [field, declared, expected] of [
        ["placeholder", composer.placeholder, fixture.controls.composerLabel],
        ["label", composer.label, fixture.controls.composerLabel],
      ] as const) {
        if (declared !== expected) {
          differences.push({
            layer: "structure",
            unit: "control composerLabel",
            detail: `${field}: expected ${expected}, declared ${declared ?? "none"}`,
          });
        }
      }
      if (!composer.lang) {
        differences.push({
          layer: "structure",
          unit: "control composerLabel",
          detail: 'lang: expected lang="en" on the textarea',
        });
      }
    }
  }

  const css = readImplementationCss(readStyle(indexHtml));
  let declarationCount = 0;
  for (const [unit, bucket] of Object.entries(fixture.styles)) {
    if (!productUnits.some((node) => node.name === unit)) continue;
    for (const [key, expectedRaw] of Object.entries(bucket)) {
      const { context, selector: keySelector, property } = splitFixtureKey(key);
      // Phantom (README "Host placement"): the baseline is a standalone page; the implementation overlays the console.
      if (topLevel.has(unit) && HOST_PLACEMENT[property] === true) continue;
      declarationCount += 1;
      const declaredKey = declarationKey(context, keySelector, property);
      const expected = normalizeValue(expectedRaw, fixture.tokens);
      const declared = css.declarations.get(declaredKey);
      if (declared === undefined) {
        differences.push({
          layer: "appearance",
          unit,
          detail: `${declaredKey}: expected ${expected}, not declared`,
        });
      } else {
        const problem = scopeProblem(unit, declared.selector);
        if (problem !== null) {
          differences.push({ layer: "appearance", unit, detail: `${declaredKey}: ${problem}` });
        } else if (normalizeValue(declared.value, css.tokens) !== expected) {
          differences.push({
            layer: "appearance",
            unit,
            detail: `${declaredKey}: expected ${expected}, declared ${normalizeValue(declared.value, css.tokens)}`,
          });
        }
      }
    }
  }

  // Symmetric: a conditional declaration the baseline does not carry still changes the unit,
  // even while its unconditional declaration stays correct.
  const baselineConditional = new Set(
    Object.values(fixture.styles).flatMap((bucket) =>
      Object.keys(bucket).flatMap((key) => {
        const { context, selector, property } = splitFixtureKey(key);
        return context.length === 0 ? [] : [declarationKey(context, selector, property)];
      }),
    ),
  );
  for (const [key, declared] of css.declarations) {
    if (declared.context.length === 0 || baselineConditional.has(key)) continue;
    const matches = [...key.matchAll(UNIT_SELECTOR)];
    const unit = matches[matches.length - 1]?.[1] ?? "panel";
    differences.push({ layer: "appearance", unit, detail: `${key}: not in the baseline` });
  }

  for (const [name, expected] of Object.entries(fixture.tokens)) {
    const declared = css.tokenDeclarations.get(name) ?? [];
    const usableIndex = declared.findLastIndex(
      (declaration) => tokenScopeProblem(declaration.selector, declaration.context) === null,
    );
    if (usableIndex === -1) {
      const problems = declared
        .map((declaration) => tokenScopeProblem(declaration.selector, declaration.context))
        .filter((problem): problem is string => problem !== null);
      differences.push({
        layer: "appearance",
        unit: "panel",
        detail:
          declared.length === 0
            ? `token --${name}: expected ${expected}, not declared on #conversation`
            : `token --${name}: expected ${expected}, not available on the unconditional #conversation host (${problems.join("; ")})`,
      });
      continue;
    }
    const value = declared[usableIndex]?.value ?? "";
    if (normalizeValue(value, {}) !== normalizeValue(expected, {})) {
      differences.push({
        layer: "appearance",
        unit: "panel",
        detail: `token --${name}: expected ${expected}, declared ${value}`,
      });
    }
  }
  for (const name of Object.keys(css.tokens)) {
    if (!Object.hasOwn(fixture.tokens, name)) {
      differences.push({
        layer: "appearance",
        unit: "panel",
        detail: `token --${name}: extra, the baseline does not carry it`,
      });
    }
  }

  let globalCount = 0;
  for (const [key, targets] of Object.entries(INHERITED_GLOBALS)) {
    const expectedRaw = fixture.globals[key];
    if (expectedRaw === undefined) continue;
    const expected = normalizeValue(expectedRaw, fixture.tokens);
    for (const [host, property] of targets) {
      globalCount += 1;
      const unit = host === "#foreman-conversation" ? "launcher" : "panel";
      const declarations = css.hostDeclarations.get(`${host}|${property}`) ?? [];
      // A declaration inside any at-rule does not apply to the host unconditionally.
      const declared = declarations.findLast((declaration) => declaration.context.length === 0)?.value;
      const wanted = property === "font-family" ? fontFamily(expected) : expected;
      if (declared === undefined) {
        const contexts = declarations
          .map((declaration) => declaration.context)
          .filter((context) => context.length > 0);
        differences.push({
          layer: "appearance",
          unit,
          detail:
            contexts.length === 0
              ? `global ${key} on ${host}: expected ${wanted}, not declared`
              : `global ${key} on ${host}: expected ${wanted}, not available unconditionally (declared under ${contexts.join("; ")})`,
        });
        continue;
      }
      const actual = property === "font-family" ? fontFamily(normalizeValue(declared, css.tokens)) : normalizeValue(declared, css.tokens);
      if (actual !== wanted) {
        differences.push({
          layer: "appearance",
          unit,
          detail: `global ${key} on ${host}: expected ${wanted}, declared ${actual}`,
        });
      }
      // A conditional override of the same host-global also changes the visible unit.
      for (const conditional of declarations) {
        if (conditional.context.length === 0) continue;
        const value = property === "font-family" ? fontFamily(normalizeValue(conditional.value, css.tokens)) : normalizeValue(conditional.value, css.tokens);
        const baseline = fixture.globals[`${conditional.context} ${key}`];
        const allowed =
          baseline === undefined
            ? undefined
            : property === "font-family"
              ? fontFamily(normalizeValue(baseline, fixture.tokens))
              : normalizeValue(baseline, fixture.tokens);
        if (allowed === value) continue;
        differences.push({
          layer: "appearance",
          unit,
          detail:
            allowed === undefined
              ? `global ${key} on ${host}: ${value} is not in the baseline under ${conditional.context}`
              : `global ${key} on ${host}: expected ${allowed} under ${conditional.context}, declared ${value}`,
        });
      }
    }
  }

  const expectedBreakpoints = new Set(fixture.breakpoints.map((point) => `${point.kind}:${point.expr}`));
  for (const key of expectedBreakpoints) {
    if (!css.breakpoints.includes(key)) {
      differences.push({ layer: "appearance", unit: "panel", detail: `breakpoint ${key}: not declared` });
    }
  }
  for (const key of css.breakpoints) {
    if (!expectedBreakpoints.has(key)) {
      differences.push({ layer: "appearance", unit: "panel", detail: `breakpoint ${key}: not in the baseline` });
    }
  }

  const expectedMedia = readMediaConditions(readStyle(baselineHtml));
  const declaredMedia = readMediaConditions(readStyle(indexHtml));
  for (const condition of expectedMedia) {
    if (!declaredMedia.includes(condition)) {
      differences.push({ layer: "appearance", unit: "panel", detail: `media ${condition}: not declared` });
    }
  }
  for (const condition of declaredMedia) {
    if (!expectedMedia.includes(condition)) {
      differences.push({ layer: "appearance", unit: "panel", detail: `media ${condition}: not in the baseline` });
    }
  }

  const colors = readDarkColors(designDark);
  const documentPairs: readonly (readonly [string, string])[] = [
    ...Object.entries(DESIGN_TOKEN_NAMES),
    ["danger", DANGER_SECOND_COLOR],
  ];
  for (const [token, colorKey] of documentPairs) {
    const expected = fixture.tokens[token];
    if (expected === undefined) {
      differences.push({
        layer: "appearance",
        unit: token,
        detail: `DESIGN.dark.md colors.${colorKey}: the baseline does not carry this token`,
      });
      continue;
    }
    const declared = colors[colorKey];
    if (declared === undefined) {
      differences.push({
        layer: "appearance",
        unit: token,
        detail: `DESIGN.dark.md colors.${colorKey}: missing; expected ${expected}`,
      });
    } else if (declared.trim().toLowerCase() !== expected.trim().toLowerCase()) {
      differences.push({
        layer: "appearance",
        unit: token,
        detail: `DESIGN.dark.md colors.${colorKey}: expected ${expected}, declared ${declared}`,
      });
    }
  }

  let ruleCount = 0;
  for (const row of fixture.states) {
    for (const variant of [null, ...(row.variants ?? [])] as readonly (StateVariant | null)[]) {
      ruleCount += 5;
      const probeKey = variant === null ? row.name : `${row.name}/${variant.status}`;
      const probe = PROBES[probeKey];
      if (probe === undefined || conversationState(drive(probe)) !== row.name) {
        differences.push({
          layer: "behaviour",
          unit: row.name,
          detail: `probe did not reach ${row.name}`,
        });
      }
      const implemented = stateFor(row, variant);
      const expectedRetry = variant === null ? row.retry : variant.retry;
      const expectedStatus = variant === null ? row.status : variant.status;
      const prefix = variant === null ? "" : `variant ${variant.status}: `;
      const fields: readonly (readonly [string, string | null, string | null])[] = [
        ["send", row.send, implemented.send],
        ["retry", expectedRetry, implemented.retry],
        ["composer", row.composer, implemented.composer],
        ["focus", row.focus, implemented.focus],
        ["status", expectedStatus, implemented.status],
      ];
      for (const [field, expected, declared] of fields) {
        if (expected !== declared) {
          differences.push({
            layer: "behaviour",
            unit: row.name,
            detail: `${prefix}${field}: expected ${expected ?? "null"}, declared ${declared ?? "null"}`,
          });
        }
      }
    }
  }

  const counts: ParityCounts = {
    structure: {
      units: fixture.units.length,
      product: productUnits.length,
      fixtureOnly: fixtureOnlyUnits.length,
      controls: controlCount,
      templates: templateCount,
    },
    appearance: {
      declarations: declarationCount,
      tokens: Object.keys(fixture.tokens).length,
      breakpoints: fixture.breakpoints.length,
      documentTokens: documentPairs.length,
      globals: globalCount,
    },
    behaviour: { states: fixture.states.length, rules: ruleCount },
  };

  return differences.length === 0
    ? { ok: true, counts, differences: [] }
    : { ok: false, reason: "differences", counts, differences };
}

function countsText(counts: FixtureCounts): string {
  return `copy ${counts.copyStrings}, controls ${counts.controls}, states ${counts.states}, units ${counts.units} (${counts.productUnits} product, ${counts.fixtureOnlyUnits} fixture-only), tokens ${counts.tokens}, declarations ${counts.declarations}, breakpoints ${counts.breakpoints}`;
}

function summary(counts: ParityCounts, differences: readonly ParityDifference[]): string[] {
  const missing = differences.filter(
    (difference) => difference.layer === "structure" && difference.detail.startsWith("missing:"),
  ).length;
  const extra = differences.filter(
    (difference) => difference.layer === "structure" && difference.detail.startsWith("extra:"),
  ).length;
  const appearance = differences.filter((difference) => difference.layer === "appearance").length;
  const behaviour = differences.filter((difference) => difference.layer === "behaviour").length;
  return [
    `parity structure: compared ${counts.structure.units} units (${counts.structure.product} product, ${counts.structure.fixtureOnly} fixture-only), ${counts.structure.controls} static controls, ${counts.structure.templates} template roots, ${missing} missing, ${extra} extra`,
    `parity appearance: compared ${counts.appearance.declarations} declarations, ${counts.appearance.tokens} tokens, ${counts.appearance.breakpoints} breakpoints, ${counts.appearance.documentTokens} document tokens, ${counts.appearance.globals} inherited globals, ${appearance} differences`,
    `parity behaviour: compared ${counts.behaviour.states} states, ${counts.behaviour.rules} rules, ${behaviour} differences`,
  ];
}

/** The printed lines: one `parity <layer>: compared <counts>` line per layer (three), then one line per difference, or the `baseline missing: owed <counts>` line. */
export function formatParity(report: ParityReport): string {
  if (!report.ok && report.reason === "baseline-missing") {
    return `baseline missing: owed ${report.owed === "unknown" ? "unknown" : countsText(report.owed)}`;
  }
  if (!report.ok) {
    const differences = report.differences;
    const lines = summary(report.counts, differences);
    for (const difference of differences) lines.push(`${difference.layer} ${difference.unit}: ${difference.detail}`);
    return lines.join("\n");
  }
  return summary(report.counts, []).join("\n");
}

const entry = process.argv[1];
if (entry !== undefined && resolve(entry) === fileURLToPath(import.meta.url)) {
  try {
    const designDir = dirname(fileURLToPath(import.meta.url));
    const readOrNull = (path: string): string | null => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    };

    const baselineHtml = readOrNull(join(designDir, "foreman-conversation.html"));
    let fixture: ConversationFixture | null = null;
    const fixtureText = readOrNull(join(designDir, "foreman-conversation.fixture.json"));
    if (fixtureText !== null) {
      try {
        fixture = JSON.parse(fixtureText) as ConversationFixture;
      } catch {
        fixture = null;
      }
    }
    const indexHtml = readFileSync(join(designDir, "..", "index.html"), "utf8");
    const designDark = readFileSync(join(designDir, "..", "..", "..", "DESIGN.dark.md"), "utf8");

    const report = compareParity({
      baselineHtml,
      fixture,
      indexHtml,
      designDark,
      stateFor: (row, variant) => {
        if (fixture === null) throw new Error("parity: the tracked fixture is missing");
        return implementedState(fixture, row, variant);
      },
    });

    if (report.ok) console.log(formatParity(report));
    else console.error(formatParity(report));
    process.exit(report.ok ? 0 : 1);
  } catch (error) {
    console.error(`parity invalid: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
