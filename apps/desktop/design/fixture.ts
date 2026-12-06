import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface FixtureCounts {
  readonly copyStrings: number;
  readonly controls: number;
  readonly states: number;
  readonly units: number;
  readonly productUnits: number;
  readonly fixtureOnlyUnits: number;
  readonly tokens: number;
  readonly declarations: number;
  readonly breakpoints: number;
}

export interface StateVariant {
  /** The situation the variant describes, in one sentence. */
  readonly when: string;
  readonly status: string | null;
  readonly retry: "hidden" | "available" | "disabled";
}

export interface StateRule {
  readonly name: string;
  readonly baselineState: string;
  readonly status: string | null;
  readonly send: "text" | "off";
  readonly retry: "hidden" | "available" | "disabled";
  readonly composer: "editable" | "cleared";
  readonly focus: "none" | "composer" | "draft";
  readonly history: "keep" | "loading" | "none" | "unavailable";
  /** A second copy-and-control case of the same state; absent for most rows. */
  readonly variants?: readonly StateVariant[];
}

export interface UnitNode {
  readonly name: string;
  readonly parent: string | null;
  readonly children: readonly string[];
  readonly tag: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly scope: "product" | "fixture-only";
}

export interface ConversationFixture {
  readonly $schema: 1;
  readonly baseline: { readonly file: "foreman-conversation.html"; readonly revision: "r2" };
  /** The owed numbers; the failure path reads them. */
  readonly counts: FixtureCounts;
  /** The `COPY` object, key by key. */
  readonly copy: Readonly<Record<string, string>>;
  readonly controls: { readonly close: string; readonly composerLabel: string; readonly send: string; readonly retry: string; readonly newReply: string; readonly open: string };
  readonly heading: { readonly template: string; readonly foremanName: string };
  readonly states: readonly StateRule[];
  readonly units: readonly UnitNode[];
  /** The `:root` custom properties, name to value. */
  readonly tokens: Readonly<Record<string, string>>;
  /** unit, then `selector|property`, then the declared value. */
  readonly styles: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Declarations that belong to no unit (body, universal, focus, keyframes): `selector|property` to value. */
  readonly globals: Readonly<Record<string, string>>;
  readonly breakpoints: readonly { readonly kind: "width" | "motion"; readonly expr: string }[];
}

export type FixtureCheck =
  | { readonly ok: true; readonly counts: FixtureCounts }
  | { readonly ok: false; readonly reason: "baseline-missing" | "fixture-missing" | "drift"; readonly owed: FixtureCounts | "unknown"; readonly detail?: string };

interface RawNode {
  readonly tag: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: RawNode[];
  readonly text: string;
}

const OPEN_TAG = /^<([A-Za-z][A-Za-z0-9-]*)((?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*="[^"]*")*)\s*(\/?)>/;
const CLOSE_TAG = /^<\/([A-Za-z][A-Za-z0-9-]*)\s*>/;
const ATTRIBUTE = /\s+([A-Za-z_:][A-Za-z0-9_.:-]*)="([^"]*)"/g;
const UNIT_SELECTOR = /\[data-unit="([^"]*)"\]/g;

function textContent(node: RawNode): string {
  return node.text + node.children.map(textContent).join("");
}

function parseAttributes(source: string, offset: number): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of source.matchAll(ATTRIBUTE)) {
    const name = match[1];
    const value = match[2];
    if (name === undefined || value === undefined) continue;
    if (name in attrs) throw new Error(`XHTML subset: duplicate attribute "${name}" at offset ${offset}`);
    if (value.includes("<") || value.includes(">")) {
      throw new Error(`XHTML subset: "<" or ">" in the value of "${name}" at offset ${offset}`);
    }
    attrs[name] = value;
  }
  return attrs;
}

function parseDocument(html: string): RawNode {
  const root: RawNode = { tag: "#document", attrs: {}, children: [], text: "" };
  const stack: { node: RawNode; children: RawNode[]; text: string }[] = [
    { node: root, children: [], text: "" },
  ];
  let index = 0;

  const appendText = (text: string): void => {
    if (text.includes(">")) {
      throw new Error(`XHTML subset: ">" in text at offset ${index}`);
    }
    const top = stack[stack.length - 1];
    if (top === undefined) throw new Error("XHTML subset: text outside the document");
    top.text += text;
  };

  while (index < html.length) {
    const open = html.indexOf("<", index);
    if (open === -1) {
      appendText(html.slice(index));
      break;
    }
    if (open > index) appendText(html.slice(index, open));

    if (html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open + 4);
      if (end === -1) throw new Error(`XHTML subset: unclosed comment at offset ${open}`);
      index = end + 3;
      continue;
    }
    if (html.startsWith("<!", open) || html.startsWith("<?", open)) {
      const end = html.indexOf(">", open);
      if (end === -1) throw new Error(`XHTML subset: unclosed declaration at offset ${open}`);
      index = end + 1;
      continue;
    }

    if (html.startsWith("</", open)) {
      const match = CLOSE_TAG.exec(html.slice(open));
      if (match === null || match[1] === undefined) {
        throw new Error(`XHTML subset: malformed closing tag at offset ${open}`);
      }
      const top = stack.pop();
      if (top === undefined || stack.length === 0 || top.node.tag !== match[1]) {
        throw new Error(`XHTML subset: mismatched closing tag </${match[1]}> at offset ${open}`);
      }
      const parent = stack[stack.length - 1];
      if (parent === undefined) throw new Error("XHTML subset: closing tag without a parent");
      parent.children.push({ ...top.node, children: top.children, text: top.text });
      index = open + match[0].length;
      continue;
    }

    const match = OPEN_TAG.exec(html.slice(open));
    if (match === null || match[1] === undefined) {
      throw new Error(`XHTML subset: quoted attributes required at offset ${open}`);
    }
    const tag = match[1];
    const attrs = parseAttributes(match[2] ?? "", open);
    const selfClosing = match[3] === "/";
    const afterOpen = open + match[0].length;

    if ((tag === "script" || tag === "style") && !selfClosing) {
      const close = `</${tag}>`;
      const end = html.indexOf(close, afterOpen);
      if (end === -1) throw new Error(`XHTML subset: unclosed <${tag}> at offset ${open}`);
      const parent = stack[stack.length - 1];
      if (parent === undefined) throw new Error("XHTML subset: element outside the document");
      parent.children.push({ tag, attrs, children: [], text: html.slice(afterOpen, end) });
      index = end + close.length;
      continue;
    }

    if (selfClosing) {
      const parent = stack[stack.length - 1];
      if (parent === undefined) throw new Error("XHTML subset: element outside the document");
      parent.children.push({ tag, attrs, children: [], text: "" });
      index = afterOpen;
      continue;
    }

    stack.push({ node: { tag, attrs, children: [], text: "" }, children: [], text: "" });
    index = afterOpen;
  }

  if (stack.length !== 1) {
    const top = stack[stack.length - 1];
    throw new Error(`XHTML subset: unclosed <${top?.node.tag ?? "?"}>`);
  }
  const base = stack[0];
  if (base === undefined) throw new Error("XHTML subset: empty document");
  return { ...base.node, children: base.children, text: base.text };
}

function unitAttributes(attrs: Readonly<Record<string, string>>): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(attrs)) {
    if (name.startsWith("aria-") || name === "role" || name === "lang" || name === "tabindex") {
      kept[name] = value;
    }
  }
  return kept;
}

function collectUnits(root: RawNode): UnitNode[] {
  const collected: { name: string; parent: string | null; tag: string; attrs: Record<string, string>; scope: "product" | "fixture-only" }[] = [];
  const seen = new Set<string>();

  const walk = (node: RawNode, parentUnit: string | null, templateUnits: ReadonlySet<string>): void => {
    const declared = node.attrs["data-unit"];
    // A template's rendered root repeats the template's marker so clones match the unit selectors; it is the same unit, not a second one.
    const name = declared !== undefined && templateUnits.has(declared) ? undefined : declared;
    if (name !== undefined) {
      if (seen.has(name)) throw new Error(`baseline invalid: duplicate data-unit "${name}"`);
      seen.add(name);
      collected.push({
        name,
        parent: parentUnit,
        tag: node.tag,
        attrs: unitAttributes(node.attrs),
        scope: node.attrs["data-scope"] === "fixture-only" ? "fixture-only" : "product",
      });
    }
    const nextParent = name ?? parentUnit;
    const innerTemplates = node.tag === "template" && name !== undefined ? new Set([...templateUnits, name]) : templateUnits;
    for (const child of node.children) walk(child, nextParent, innerTemplates);
  };

  walk(root, null, new Set());

  const children = new Map<string, string[]>();
  for (const unit of collected) {
    if (unit.parent === null) continue;
    const bucket = children.get(unit.parent);
    if (bucket === undefined) children.set(unit.parent, [unit.name]);
    else bucket.push(unit.name);
  }

  return collected.map((unit) => ({
    name: unit.name,
    parent: unit.parent,
    children: children.get(unit.name) ?? [],
    tag: unit.tag,
    attrs: unit.attrs,
    scope: unit.scope,
  }));
}

export function parseUnits(html: string): readonly UnitNode[] {
  return collectUnits(parseDocument(html));
}

function findScript(node: RawNode, id: string): RawNode | null {
  if (node.tag === "script" && node.attrs["id"] === id) return node;
  for (const child of node.children) {
    const found = findScript(child, id);
    if (found !== null) return found;
  }
  return null;
}

function findUnit(node: RawNode, name: string): RawNode | null {
  if (node.attrs["data-unit"] === name) return node;
  for (const child of node.children) {
    const found = findUnit(child, name);
    if (found !== null) return found;
  }
  return null;
}

function findByClass(node: RawNode, className: string): RawNode | null {
  const classes = node.attrs["class"]?.split(/\s+/) ?? [];
  if (classes.includes(className)) return node;
  for (const child of node.children) {
    const found = findByClass(child, className);
    if (found !== null) return found;
  }
  return null;
}

function readJsonBlock(root: RawNode, id: string): unknown {
  const script = findScript(root, id);
  if (script === null) throw new Error(`baseline invalid: missing <script id="${id}">`);
  try {
    return JSON.parse(script.text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`baseline invalid: <script id="${id}"> is not JSON: ${message}`);
  }
}

function readCopy(root: RawNode): Record<string, string> {
  const value = readJsonBlock(root, "copy");
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("baseline invalid: COPY must be an object");
  }
  const copy: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") throw new Error(`baseline invalid: COPY.${key} is not a string`);
    copy[key] = entry;
  }
  return copy;
}

const RETRY: Record<string, true> = { hidden: true, available: true, disabled: true };
const SEND: Record<string, true> = { text: true, off: true };
const COMPOSER: Record<string, true> = { editable: true, cleared: true };
const FOCUS: Record<string, true> = { none: true, composer: true, draft: true };
const HISTORY: Record<string, true> = { keep: true, loading: true, none: true, unavailable: true };

function readEnum<T extends string>(value: unknown, allowed: Record<string, true>, field: string): T {
  if (typeof value !== "string" || allowed[value] !== true) {
    throw new Error(`baseline invalid: ${field} is not one of ${Object.keys(allowed).join(", ")}`);
  }
  return value as T;
}

function readStates(root: RawNode, copy: Readonly<Record<string, string>>): StateRule[] {
  const value = readJsonBlock(root, "state-matrix");
  if (!Array.isArray(value)) throw new Error("baseline invalid: state matrix must be an array");
  return value.map((row, index) => {
    if (row === null || typeof row !== "object" || Array.isArray(row)) {
      throw new Error(`baseline invalid: state row ${index} is not an object`);
    }
    const entry = row as Record<string, unknown>;
    if (typeof entry["name"] !== "string" || entry["name"].length === 0) {
      throw new Error(`baseline invalid: state row ${index} has no name`);
    }
    if (typeof entry["baselineState"] !== "string" || entry["baselineState"].length === 0) {
      throw new Error(`baseline invalid: state row ${index} has no baselineState`);
    }
    const status = entry["status"];
    if (status !== null && typeof status !== "string") {
      throw new Error(`baseline invalid: state row ${index} status is not a string or null`);
    }
    if (typeof status === "string" && !Object.hasOwn(copy, status)) {
      throw new Error(`baseline invalid: state row ${index} status "${status}" is not a COPY key`);
    }
    let variants: StateVariant[] | undefined;
    if (entry["variants"] !== undefined) {
      if (!Array.isArray(entry["variants"])) {
        throw new Error(`baseline invalid: state row ${index} variants is not an array`);
      }
      variants = entry["variants"].map((variant, variantIndex) => {
        if (variant === null || typeof variant !== "object" || Array.isArray(variant)) {
          throw new Error(`baseline invalid: state row ${index} variant ${variantIndex} is not an object`);
        }
        const fields = variant as Record<string, unknown>;
        if (typeof fields["when"] !== "string" || fields["when"].length === 0) {
          throw new Error(`baseline invalid: state row ${index} variant ${variantIndex} has no when`);
        }
        const variantStatus = fields["status"];
        if (variantStatus !== null && typeof variantStatus !== "string") {
          throw new Error(`baseline invalid: state row ${index} variant ${variantIndex} status is not a string or null`);
        }
        if (typeof variantStatus === "string" && !Object.hasOwn(copy, variantStatus)) {
          throw new Error(`baseline invalid: state row ${index} variant ${variantIndex} status "${variantStatus}" is not a COPY key`);
        }
        return {
          when: fields["when"],
          status: variantStatus,
          retry: readEnum<StateVariant["retry"]>(fields["retry"], RETRY, `state row ${index} variant ${variantIndex} retry`),
        };
      });
    }
    return {
      name: entry["name"],
      baselineState: entry["baselineState"],
      status,
      send: readEnum<StateRule["send"]>(entry["send"], SEND, `state row ${index} send`),
      retry: readEnum<StateRule["retry"]>(entry["retry"], RETRY, `state row ${index} retry`),
      composer: readEnum<StateRule["composer"]>(entry["composer"], COMPOSER, `state row ${index} composer`),
      focus: readEnum<StateRule["focus"]>(entry["focus"], FOCUS, `state row ${index} focus`),
      history: readEnum<StateRule["history"]>(entry["history"], HISTORY, `state row ${index} history`),
      ...(variants === undefined ? {} : { variants }),
    };
  });
}

const CONTROL_KEYS = ["close", "composerLabel", "send", "retry", "newReply", "open"] as const;

function readControls(root: RawNode): ConversationFixture["controls"] {
  const found = new Map<string, string>();
  const walk = (node: RawNode): void => {
    const key = node.attrs["data-copy"];
    if (key !== undefined) {
      if (found.has(key)) throw new Error(`baseline invalid: duplicate data-copy "${key}"`);
      const value = node.attrs["aria-label"] ?? textContent(node).trim();
      if (value.length === 0) throw new Error(`baseline invalid: data-copy "${key}" has no copy`);
      found.set(key, value);
    }
    for (const child of node.children) walk(child);
  };
  walk(root);

  const controls: Record<string, string> = {};
  for (const key of CONTROL_KEYS) {
    const value = found.get(key);
    if (value === undefined) throw new Error(`baseline invalid: missing control "${key}"`);
    controls[key] = value;
  }
  const extra = [...found.keys()].filter((key) => !(CONTROL_KEYS as readonly string[]).includes(key));
  if (extra.length > 0) throw new Error(`baseline invalid: unknown control "${extra[0]}"`);
  return controls as ConversationFixture["controls"];
}

function readHeading(root: RawNode): ConversationFixture["heading"] {
  const headingNode = findUnit(root, "heading");
  if (headingNode === null) throw new Error('baseline invalid: missing the "heading" unit');
  const template = textContent(headingNode).trim();
  if (!template.includes("{factory_display_name}")) {
    throw new Error('baseline invalid: the heading does not carry the "{factory_display_name}" token');
  }
  const group = findUnit(root, "group-foreman");
  if (group === null) throw new Error('baseline invalid: missing the "group-foreman" unit');
  const nameNode = findByClass(group, "name");
  const foremanName = nameNode === null ? "" : textContent(nameNode).trim();
  if (foremanName.length === 0) throw new Error("baseline invalid: the Foreman group has no name");
  return { template, foremanName };
}

interface CssFacts {
  readonly tokens: Record<string, string>;
  readonly styles: Record<string, Record<string, string>>;
  readonly globals: Record<string, string>;
  readonly breakpoints: { kind: "width" | "motion"; expr: string }[];
}

function parseCss(css: string): CssFacts {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const tokens: Record<string, string> = {};
  const styles: Record<string, Record<string, string>> = {};
  const globals: Record<string, string> = {};
  const breakpoints: { kind: "width" | "motion"; expr: string }[] = [];
  const breakpointKeys = new Set<string>();
  const contexts: string[] = [];
  let buffer = "";
  let index = 0;

  const addBreakpoint = (kind: "width" | "motion", expr: string): void => {
    const key = `${kind}:${expr}`;
    if (breakpointKeys.has(key)) return;
    breakpointKeys.add(key);
    breakpoints.push({ kind, expr });
  };

  const applyDeclarations = (head: string, body: string, context: string): void => {
    for (const declaration of body.split(";")) {
      const trimmed = declaration.trim();
      if (trimmed.length === 0) continue;
      const colon = trimmed.indexOf(":");
      if (colon <= 0) throw new Error(`baseline invalid: declaration "${trimmed}" has no property`);
      const property = trimmed.slice(0, colon).trim();
      const value = trimmed.slice(colon + 1).trim();
      if (property.length === 0 || value.length === 0) {
        throw new Error(`baseline invalid: incomplete declaration "${trimmed}"`);
      }
      if (head === ":root") {
        if (property.startsWith("--")) tokens[property.slice(2)] = value;
        continue;
      }
      for (const part of head.split(",")) {
        const selector = part.trim().replace(/\s+/g, " ");
        const key = context.length === 0 ? `${selector}|${property}` : `${context} ${selector}|${property}`;
        const matches = [...selector.matchAll(UNIT_SELECTOR)];
        const last = matches[matches.length - 1];
        if (last === undefined || last[1] === undefined || last[1].length === 0) {
          globals[key] = value;
          continue;
        }
        const unit = last[1];
        const bucket = styles[unit] ?? {};
        bucket[key] = value;
        styles[unit] = bucket;
      }
    }
  };

  while (index < source.length) {
    const character = source[index];
    if (character === "{") {
      const head = buffer.trim();
      buffer = "";
      if (head.length === 0) throw new Error("baseline invalid: CSS rule without a selector");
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
            if (motion !== null && motion[1] !== undefined) {
              addBreakpoint("motion", motion[1].trim());
            }
          }
        }
        contexts.push(head);
        index += 1;
        continue;
      }
      const end = source.indexOf("}", index);
      if (end === -1) throw new Error(`baseline invalid: unclosed CSS rule "${head}"`);
      applyDeclarations(head, source.slice(index + 1, end), contexts.join(" "));
      index = end + 1;
      continue;
    }
    if (character === "}") {
      if (contexts.length === 0) throw new Error("baseline invalid: unbalanced CSS braces");
      contexts.pop();
      index += 1;
      continue;
    }
    buffer += character;
    index += 1;
  }
  if (contexts.length > 0) throw new Error("baseline invalid: unclosed CSS block");

  return { tokens, styles, globals, breakpoints };
}

function readStyle(root: RawNode): string {
  const style = (function find(node: RawNode): RawNode | null {
    if (node.tag === "style") return node;
    for (const child of node.children) {
      const found = find(child);
      if (found !== null) return found;
    }
    return null;
  })(root);
  if (style === null) throw new Error("baseline invalid: missing <style>");
  return style.text;
}

export function parseBaseline(html: string): ConversationFixture {
  const root = parseDocument(html);
  const units = collectUnits(root);
  const copy = readCopy(root);
  const states = readStates(root, copy);
  const controls = readControls(root);
  const heading = readHeading(root);
  const { tokens, styles, globals, breakpoints } = parseCss(readStyle(root));

  for (const unit of Object.keys(styles)) {
    if (!units.some((node) => node.name === unit)) {
      throw new Error(`baseline invalid: CSS declares values for the unknown unit "${unit}"`);
    }
  }

  const declarations =
    Object.keys(globals).length +
    Object.values(styles).reduce((total, bucket) => total + Object.keys(bucket).length, 0);

  const counts: FixtureCounts = {
    copyStrings: Object.keys(copy).length,
    controls: Object.keys(controls).length,
    states: states.length,
    units: units.length,
    productUnits: units.filter((unit) => unit.scope === "product").length,
    fixtureOnlyUnits: units.filter((unit) => unit.scope === "fixture-only").length,
    tokens: Object.keys(tokens).length,
    declarations,
    breakpoints: breakpoints.length,
  };

  return {
    $schema: 1,
    baseline: { file: "foreman-conversation.html", revision: "r2" },
    counts,
    copy,
    controls,
    heading,
    states,
    units,
    tokens,
    styles,
    globals,
    breakpoints,
  };
}

export function renderFixture(fixture: ConversationFixture): string {
  return `${JSON.stringify(fixture, null, 2)}\n`;
}

function readOwed(trackedFixture: string | null): FixtureCounts | "unknown" {
  if (trackedFixture === null) return "unknown";
  try {
    const parsed = JSON.parse(trackedFixture) as { counts?: unknown };
    if (parsed.counts === null || typeof parsed.counts !== "object") return "unknown";
    return parsed.counts as FixtureCounts;
  } catch {
    return "unknown";
  }
}

export function checkFixture(baselineHtml: string | null, trackedFixture: string | null): FixtureCheck {
  const owed = readOwed(trackedFixture);
  if (baselineHtml === null) return { ok: false, reason: "baseline-missing", owed };

  const fixture = parseBaseline(baselineHtml);
  if (trackedFixture === null) return { ok: false, reason: "fixture-missing", owed: fixture.counts };

  const rendered = renderFixture(fixture);
  if (rendered !== trackedFixture) {
    const expected = rendered.split("\n");
    const actual = trackedFixture.split("\n");
    let line = 0;
    while (line < expected.length && line < actual.length && expected[line] === actual[line]) {
      line += 1;
    }
    return {
      ok: false,
      reason: "drift",
      owed,
      detail: `first difference at generated line ${line + 1}`,
    };
  }

  return { ok: true, counts: fixture.counts };
}

function countsText(counts: FixtureCounts): string {
  return `copy ${counts.copyStrings}, controls ${counts.controls}, states ${counts.states}, units ${counts.units} (${counts.productUnits} product, ${counts.fixtureOnlyUnits} fixture-only), tokens ${counts.tokens}, declarations ${counts.declarations}, breakpoints ${counts.breakpoints}`;
}

const entry = process.argv[1];
if (entry !== undefined && resolve(entry) === fileURLToPath(import.meta.url)) {
  const designDir = dirname(fileURLToPath(import.meta.url));
  const baselinePath = join(designDir, "foreman-conversation.html");
  const fixturePath = join(designDir, "foreman-conversation.fixture.json");
  const readOrNull = (path: string): string | null => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  };

  const baselineHtml = readOrNull(baselinePath);
  const trackedFixture = readOrNull(fixturePath);
  const write = process.argv.includes("--write");

  if (write) {
    if (baselineHtml === null) {
      const owed = readOwed(trackedFixture);
      console.error(owed === "unknown" ? "owed: unknown" : `baseline missing: owed ${countsText(owed)}`);
      process.exit(1);
    }
    try {
      const fixture = parseBaseline(baselineHtml);
      writeFileSync(fixturePath, renderFixture(fixture));
      console.log(`fixture: ${countsText(fixture.counts)}`);
      process.exit(0);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`baseline invalid: ${message}`);
      process.exit(1);
    }
  }

  let result: FixtureCheck;
  try {
    result = checkFixture(baselineHtml, trackedFixture);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`baseline invalid: ${message}`);
    process.exit(1);
  }

  if (result.ok) {
    console.log(`fixture: ${countsText(result.counts)}`);
    process.exit(0);
  }
  const label =
    result.reason === "drift" ? "fixture drift" : result.reason.replace("-", " ");
  console.error(
    result.owed === "unknown"
      ? "owed: unknown"
      : `${label}: owed ${countsText(result.owed)}`,
  );
  if (result.detail !== undefined) console.error(result.detail);
  process.exit(1);
}
