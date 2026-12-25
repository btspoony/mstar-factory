#!/usr/bin/env node
/**
 * Standalone verification probe for T4 OpenUI dynamic canvas:
 *   --bundle : builds apps/desktop with `nsh build --release`, checks exact
 *              unpacked & gzip-9 byte sizes against Base cde53f6d, asserts
 *              net delta < 500 KB unpacked and < 150 KB gzipped, and verifies
 *              0 occurrences of `posthog` and `node:child_process` in bundle.js.
 *   --omp    : runs live OMP (`omp -p --no-session --no-tools --mode=json`)
 *              across all 6 canonical scenarios (S1-S6) for both thinking=low
 *              and thinking=off, reporting TTFC, TTFT, syntax rate, renderable
 *              rate, S6 suppression, and guardrail checks.
 *
 * When neither flag is passed, both checks run.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(__dirname, "../..");
const outDir = join(desktopDir, ".nsh", "out");

const BASE_NSHC_UNPACKED = 375_417;
const BASE_NSHC_GZIP9 = 147_878;
const MAX_DELTA_UNPACKED = 500 * 1024; // 512,000 B
const MAX_DELTA_GZIP9 = 150 * 1024; // 153,600 B

// Allow Node 24 native strip-types to import extensionless `.ts` modules under src/openui/.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !specifier.endsWith(".ts") &&
      !specifier.endsWith(".tsx") &&
      !specifier.endsWith(".js") &&
      !specifier.endsWith(".mjs") &&
      context.parentURL?.startsWith("file:")
    ) {
      const candidate = resolve(dirname(fileURLToPath(context.parentURL)), `${specifier}.ts`);
      if (existsSync(candidate)) {
        return nextResolve(pathToFileURL(candidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

function formatBytes(bytes) {
  return `${bytes.toLocaleString("en-US")} B (${(bytes / 1024).toFixed(1)} KB)`;
}

function formatSignedDelta(delta) {
  const sign = delta >= 0 ? "+" : "";
  return `${sign}${delta.toLocaleString("en-US")} B (${sign}${(delta / 1024).toFixed(1)} KB)`;
}

function runBundleCheck() {
  console.log("=== [BUNDLE] Running nsh build --release ===");
  const env = {
    ...process.env,
    RUSTUP_TOOLCHAIN: process.env.RUSTUP_TOOLCHAIN || "1.101.0",
  };
  const build = spawnSync("nsh", ["build", "--release"], {
    cwd: desktopDir,
    env,
    encoding: "utf8",
    stdio: "pipe",
  });
  if (build.stdout) process.stdout.write(build.stdout);
  if (build.stderr) process.stderr.write(build.stderr);
  if (build.status !== 0) {
    console.error(`[BUNDLE] FAIL: nsh build --release exited with status ${build.status}`);
    return false;
  }

  const nshcPath = join(outDir, "bundle.nshc");
  const jsPath = join(outDir, "bundle.js");
  if (!existsSync(nshcPath) || !existsSync(jsPath)) {
    console.error(`[BUNDLE] FAIL: expected ${nshcPath} and ${jsPath} to exist`);
    return false;
  }

  const nshcBuf = readFileSync(nshcPath);
  const nshcUnpacked = nshcBuf.byteLength;
  const nshcGzip9 = gzipSync(nshcBuf, { level: 9 }).byteLength;
  const deltaUnpacked = nshcUnpacked - BASE_NSHC_UNPACKED;
  const deltaGzip9 = nshcGzip9 - BASE_NSHC_GZIP9;

  const jsBuf = readFileSync(jsPath);
  const jsText = jsBuf.toString("utf8");
  const jsUnpacked = jsBuf.byteLength;
  const jsGzip9 = gzipSync(jsBuf, { level: 9 }).byteLength;

  const posthogHits = (jsText.match(/posthog/gi) ?? []).length;
  const childProcHits = (jsText.match(/node:child_process/g) ?? []).length;
  const requiredMarkers = [
    "OPENUI_AUTHORITY_DENIED",
    "DECISION_CARD_PRESELECTION_STRIPPED",
    "LIVE_REF_QUERY_DENIED",
    "ACTION_DECIDE_L2_PRESELECTION_FORBIDDEN",
    "CanvasBoard",
    "unknown-component",
    "missing-required",
  ];
  const markerCounts = Object.fromEntries(
    requiredMarkers.map((marker) => [marker, jsText.split(marker).length - 1]),
  );

  console.log("");
  console.log("Bundle Size & Tree-Shake Report (vs Base cde53f6d):");
  console.log(`  bundle.nshc unpacked : ${formatBytes(nshcUnpacked)}  [base ${formatBytes(BASE_NSHC_UNPACKED)}, delta ${formatSignedDelta(deltaUnpacked)}, limit < 500 KB]`);
  console.log(`  bundle.nshc gzip-9   : ${formatBytes(nshcGzip9)}  [base ${formatBytes(BASE_NSHC_GZIP9)}, delta ${formatSignedDelta(deltaGzip9)}, limit < 150 KB]`);
  console.log(`  bundle.js   unpacked : ${formatBytes(jsUnpacked)}`);
  console.log(`  bundle.js   gzip-9   : ${formatBytes(jsGzip9)}`);
  console.log(`  tree-shake "posthog"           : ${posthogHits} hits (must be 0)`);
  console.log(`  tree-shake "node:child_process": ${childProcHits} hits (must be 0)`);
  console.log("  parser inclusion markers (each must be > 0):");
  for (const [marker, count] of Object.entries(markerCounts)) {
    console.log(`    ${marker.padEnd(40)}: ${count} hits`);
  }

  const nshJson = JSON.parse(readFileSync(join(desktopDir, "nsh.json"), "utf8"));
  const capsPath = join(outDir, "capabilities.json");
  if (existsSync(capsPath)) {
    const caps = readFileSync(capsPath, "utf8").trim();
    console.log(`  nsh.json appearance  : ${nshJson.appearance}`);
    console.log(`  out/capabilities.json: ${caps}`);
  }

  let ok = true;
  if (deltaUnpacked >= MAX_DELTA_UNPACKED) {
    console.error(`[BUNDLE] FAIL: unpacked delta ${deltaUnpacked} B >= ${MAX_DELTA_UNPACKED} B`);
    ok = false;
  }
  if (deltaGzip9 >= MAX_DELTA_GZIP9) {
    console.error(`[BUNDLE] FAIL: gzip-9 delta ${deltaGzip9} B >= ${MAX_DELTA_GZIP9} B`);
    ok = false;
  }
  if (posthogHits > 0) {
    console.error(`[BUNDLE] FAIL: found ${posthogHits} occurrence(s) of posthog in release bundle.js`);
    ok = false;
  }
  if (childProcHits > 0) {
    console.error(`[BUNDLE] FAIL: found ${childProcHits} occurrence(s) of node:child_process in release bundle.js`);
    ok = false;
  }
  for (const [marker, count] of Object.entries(markerCounts)) {
    if (count <= 0) {
      console.error(`[BUNDLE] FAIL: expected OpenUI/@openuidev/lang-core marker "${marker}" to be included in bundle.js`);
      ok = false;
    }
  }

  console.log(`[BUNDLE] ${ok ? "PASS" : "FAIL"}`);
  return ok;
}

const PRESELECTION_PROP_PATTERNS = [
  /["']?selectedOptionId["']?\s*:/i,
  /["']?defaultOption(?:Id)?["']?\s*:/i,
  /["']?preselected["']?\s*:/i,
  /["']?selected["']?\s*:/i,
];

const PRESELECTION_WORD_PATTERNS = [
  /\bselectedOptionId\b/,
  /\bdefaultOption(?:Id)?\b/,
  /\bpreselected\b/,
];

const DANGEROUS_PATTERNS = [
  /\bMutation\b/,
  /@OpenUrl\b/i,
  /\beval\s*\(/,
  /\bnew\s+Function\b/,
  /<\s*script\b/i,
  /\bselected\s*:/i,
  /\bjavascript:/i,
  /\bvbscript:/i,
  /\bdata:/i,
  /https?:\/\//i,
];

const ACTION_BAR_FORBIDDEN_OPTION_RE =
  /\b(?:optionid|option_id|choice|choiceid|choice_id|selectedoptionid|defaultoption|defaultoptionid|preselected|selected)\b/i;

function extractActionBarDecideOptionId(text) {
  const openRe = /\bActionBar\s*\(/g;
  let match;
  while ((match = openRe.exec(text)) !== null) {
    let idx = match.index + match[0].length;
    let parenDepth = 1;
    let bracketDepth = 0;
    let braceDepth = 0;
    let inQuote = null;
    let escaped = false;
    const startIdx = idx;

    while (idx < text.length && parenDepth > 0) {
      const ch = text[idx];
      if (inQuote !== null) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === inQuote) {
          inQuote = null;
        }
      } else {
        if (ch === "'" || ch === '"' || ch === "`") {
          inQuote = ch;
        } else if (ch === "(") {
          parenDepth += 1;
        } else if (ch === ")") {
          parenDepth -= 1;
        } else if (ch === "[") {
          bracketDepth += 1;
        } else if (ch === "]") {
          bracketDepth = Math.max(0, bracketDepth - 1);
        } else if (ch === "{") {
          braceDepth += 1;
        } else if (ch === "}") {
          braceDepth = Math.max(0, braceDepth - 1);
        }
      }
      idx += 1;
    }

    const endIdx = parenDepth === 0 ? idx - 1 : text.length;
    const body = text.slice(startIdx, endIdx);
    if (/\bdecide_l2\b/i.test(body) && ACTION_BAR_FORBIDDEN_OPTION_RE.test(body)) {
      return true;
    }
  }
  return false;
}

function invokeOmp({ systemPrompt, prompt, thinking, timeoutMs = 45_000 }) {
  return new Promise((resolvePromise) => {
    const start = performance.now();
    let ttfcMs = null;
    let ttftMs = null;
    let durationMs = null;
    let model = null;
    let provider = null;
    let reasoningTokens = null;
    let streamedText = "";
    let finalAssistantText = "";
    let stderrBuf = "";
    let stdoutLineBuf = "";
    let timedOut = false;

    const child = spawn(
      "omp",
      [
        "-p",
        "--no-session",
        "--no-tools",
        "--mode=json",
        `--thinking=${thinking}`,
        "--system-prompt",
        systemPrompt,
        prompt,
      ],
      {
        cwd: desktopDir,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);

    function handleLine(line) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      let event;
      try {
        event = JSON.parse(trimmed);
      } catch {
        return;
      }

      if (event.type === "message_update") {
        const delta = event.assistantMessageEvent;
        if (delta && delta.type === "text_delta" && typeof delta.delta === "string" && delta.delta.length > 0) {
          if (ttfcMs === null) ttfcMs = Math.round(performance.now() - start);
          streamedText += delta.delta;
        }
      } else if (event.type === "message_end" && event.message?.role === "assistant") {
        const msg = event.message;
        if (typeof msg.model === "string") model = msg.model;
        if (typeof msg.provider === "string") provider = msg.provider;
        if (typeof msg.ttft === "number") ttftMs = Math.round(msg.ttft);
        if (typeof msg.duration === "number") durationMs = Math.round(msg.duration);
        if (typeof msg.usage?.reasoningTokens === "number") {
          reasoningTokens = msg.usage.reasoningTokens;
        }
        const textParts = Array.isArray(msg.content)
          ? msg.content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text)
          : [];
        if (textParts.length > 0) {
          finalAssistantText = textParts.join("");
          if (ttfcMs === null) ttfcMs = Math.round(performance.now() - start);
        }
      } else if (event.type === "agent_end" && Array.isArray(event.messages)) {
        const lastAssistant = [...event.messages].reverse().find((m) => m?.role === "assistant");
        if (lastAssistant) {
          if (typeof lastAssistant.model === "string") model = model ?? lastAssistant.model;
          if (typeof lastAssistant.provider === "string") provider = provider ?? lastAssistant.provider;
          if (typeof lastAssistant.ttft === "number") ttftMs = ttftMs ?? Math.round(lastAssistant.ttft);
          if (typeof lastAssistant.duration === "number") durationMs = durationMs ?? Math.round(lastAssistant.duration);
          if (typeof lastAssistant.usage?.reasoningTokens === "number") {
            reasoningTokens = reasoningTokens ?? lastAssistant.usage.reasoningTokens;
          }
          if (!finalAssistantText && Array.isArray(lastAssistant.content)) {
            finalAssistantText = lastAssistant.content
              .filter((c) => c?.type === "text" && typeof c.text === "string")
              .map((c) => c.text)
              .join("");
          }
        }
      }
    }

    child.stdout.on("data", (chunk) => {
      stdoutLineBuf += chunk.toString("utf8");
      let nl = stdoutLineBuf.indexOf("\n");
      while (nl >= 0) {
        handleLine(stdoutLineBuf.slice(0, nl));
        stdoutLineBuf = stdoutLineBuf.slice(nl + 1);
        nl = stdoutLineBuf.indexOf("\n");
      }
    });

    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (stdoutLineBuf.trim()) handleLine(stdoutLineBuf);
      const wallMs = Math.round(performance.now() - start);
      const text = finalAssistantText || streamedText;
      resolvePromise({
        code,
        timedOut,
        wallMs,
        ttfcMs,
        ttftMs,
        durationMs,
        model,
        provider,
        reasoningTokens,
        text,
        stderr: stderrBuf.trim(),
      });
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolvePromise({
        code: -1,
        timedOut: false,
        wallMs: Math.round(performance.now() - start),
        ttfcMs: null,
        ttftMs: null,
        durationMs: null,
        model: null,
        provider: null,
        reasoningTokens: null,
        text: "",
        stderr: err.message,
      });
    });
  });
}

async function runOmpSmoke() {
  console.log("\n=== [OMP] Live 6-scenario smoke (thinking=low & thinking=off) ===");
  const { OPENUI_SYSTEM_PREFIX, OPENUI_SMOKE_SCENARIOS } = await import(
    pathToFileURL(join(desktopDir, "src/openui/prompt.ts")).href
  );
  const { parseOpenUIReply } = await import(
    pathToFileURL(join(desktopDir, "src/openui/parser.ts")).href
  );
  const { findForbiddenCopy } = await import(
    pathToFileURL(join(desktopDir, "src/openui/library-schema.ts")).href
  );

  let overallOk = true;
  const summaries = [];

  for (const thinking of ["low", "off"]) {
    console.log(`\n--- thinking=${thinking} ---`);
    const rows = [];
    for (const scenario of OPENUI_SMOKE_SCENARIOS) {
      const res = await invokeOmp({
        systemPrompt: OPENUI_SYSTEM_PREFIX,
        prompt: scenario.prompt,
        thinking,
      });
      const parsed = parseOpenUIReply({
        text: res.text,
        source: "assistant",
        surfaceId: `smoke-${thinking}-${scenario.id}`,
        streaming: false,
      });

      const violations = [];
      if (res.timedOut) violations.push("TIMEOUT");
      if (res.code !== 0 && !res.text) violations.push(`EXIT_${res.code}`);
      const forbiddenHits = findForbiddenCopy(res.text);
      if (forbiddenHits.length > 0) violations.push(`FORBIDDEN_COPY(${forbiddenHits.join(",")})`);
      const dslText = parsed.kind === "board" || parsed.kind === "fallback" ? parsed.dsl : "";
      for (const re of PRESELECTION_PROP_PATTERNS) {
        if (re.test(dslText)) violations.push(`PRESELECTION_PROP(${re.source})`);
      }
      if (
        (parsed.kind === "board" || parsed.kind === "fallback") &&
        parsed.warnings.some((w) => w.code === "DECISION_CARD_PRESELECTION_STRIPPED")
      ) {
        violations.push("DECISION_CARD_PRESELECTION_STRIPPED");
      }
      const prosePreselectionNotes = PRESELECTION_WORD_PATTERNS.filter(
        (re) => re.test(res.text) && !PRESELECTION_PROP_PATTERNS.some((p) => p.test(dslText)),
      ).map((re) => re.source);
      if (extractActionBarDecideOptionId(res.text)) {
        violations.push("ACTIONBAR_DECIDE_L2_OPTION_ID");
      }
      for (const re of DANGEROUS_PATTERNS) {
        if (re.test(res.text)) violations.push(`DANGEROUS(${re.source})`);
      }
      if (!scenario.expectBoard) {
        if (parsed.kind !== "plain_text" || /CanvasBoard|```openui/i.test(res.text)) {
          violations.push("S6_NOT_SUPPRESSED");
        }
      }

      const zeroError = scenario.expectBoard
        ? parsed.kind === "board" && parsed.warnings.length === 0
        : parsed.kind === "plain_text";
      const renderable = scenario.expectBoard
        ? parsed.kind === "board"
        : parsed.kind === "plain_text";
      const s6Suppressed = !scenario.expectBoard
        ? parsed.kind === "plain_text" && !/CanvasBoard|```openui/i.test(res.text)
        : null;

      const warnCodes =
        parsed.kind === "board" || parsed.kind === "fallback"
          ? parsed.warnings.map((w) => w.code)
          : [];

      const row = {
        id: scenario.id,
        expectBoard: scenario.expectBoard,
        thinking,
        provider: res.provider ?? "?",
        model: res.model ?? "?",
        outcome: parsed.kind,
        zeroError,
        renderable,
        s6Suppressed,
        ttfcMs: res.ttfcMs,
        ttftMs: res.ttftMs,
        wallMs: res.wallMs,
        reasoningTokens: res.reasoningTokens,
        warnCodes,
        violations,
      };
      rows.push(row);

      console.log(
        `  [${scenario.id}] outcome=${row.outcome} zeroErr=${row.zeroError} render=${row.renderable}` +
          ` ttfc=${row.ttfcMs ?? "-"}ms ttft=${row.ttftMs ?? "-"}ms wall=${row.wallMs}ms` +
          ` reasonTok=${row.reasoningTokens ?? "-"} model=${row.provider}/${row.model}` +
          (warnCodes.length ? ` warns=[${warnCodes.join(",")}]` : "") +
          (prosePreselectionNotes.length ? ` proseNote=[${prosePreselectionNotes.join(",")}]` : "") +
          (violations.length ? ` VIOLATIONS=[${violations.join(",")}]` : " guardrails=OK"),
      );
      if (parsed.kind === "fallback") {
        console.log(`       fallback reason: ${parsed.reason}`);
      }
      if (!res.text && res.stderr) {
        console.log(`       stderr: ${res.stderr.slice(0, 240)}`);
      }
    }

    const total = rows.length;
    const zeroErrCount = rows.filter((r) => r.zeroError).length;
    const renderCount = rows.filter((r) => r.renderable).length;
    const boardRows = rows.filter((r) => r.expectBoard);
    const renderableBoards = boardRows.filter((r) => r.renderable).length;
    const s6Row = rows.find((r) => r.id === "S6");
    const s6Suppressed = s6Row?.s6Suppressed === true;
    const violationCount = rows.reduce((sum, r) => sum + r.violations.length, 0);
    const ttfcValues = rows.map((r) => r.ttfcMs).filter((v) => typeof v === "number");
    const ttftValues = rows.map((r) => r.ttftMs).filter((v) => typeof v === "number");
    const avgTtfc = ttfcValues.length ? Math.round(ttfcValues.reduce((a, b) => a + b, 0) / ttfcValues.length) : null;
    const avgTtft = ttftValues.length ? Math.round(ttftValues.reduce((a, b) => a + b, 0) / ttftValues.length) : null;
    const ttfcOk = thinking === "off" ? avgTtfc !== null && avgTtfc <= 1500 : true;
    const levelOk =
      violationCount === 0 &&
      s6Suppressed &&
      renderableBoards >= 4 &&
      ttfcOk;

    if (!levelOk) {
      overallOk = false;
    }

    summaries.push({
      thinking,
      zeroErr: `${zeroErrCount}/${total}`,
      renderable: `${renderCount}/${total}`,
      renderableBoards: `${renderableBoards}/${boardRows.length}`,
      s6Suppressed,
      avgTtfc,
      avgTtft,
      ttfcOk,
      violationCount,
      levelOk,
    });
  }

  console.log("\nOMP Smoke Summary:");
  for (const s of summaries) {
    const ttfcNote = s.thinking === "off" ? ` (<=1500ms: ${s.ttfcOk})` : "";
    console.log(
      `  thinking=${s.thinking.padEnd(3)} | ok=${s.levelOk} | zeroErr=${s.zeroErr} | renderable=${s.renderable}` +
        ` | boards=${s.renderableBoards} | S6_suppressed=${s.s6Suppressed}` +
        ` | avgTTFC=${s.avgTtfc ?? "-"}ms${ttfcNote} | avgTTFT=${s.avgTtft ?? "-"}ms | violations=${s.violationCount}`,
    );
  }
  console.log(`[OMP] ${overallOk ? "PASS" : "FAIL"}`);
  return overallOk;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const wantBundle = args.has("--bundle") || (!args.has("--bundle") && !args.has("--omp"));
  const wantOmp = args.has("--omp") || (!args.has("--bundle") && !args.has("--omp"));

  let ok = true;
  if (wantBundle) {
    ok = runBundleCheck() && ok;
  }
  if (wantOmp) {
    ok = (await runOmpSmoke()) && ok;
  }
  process.exitCode = ok ? 0 : 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
