import { expect, test } from "nsh/test";
import {
  HC_REFUSAL_REASONS,
  list,
  parseList,
  parseVersion,
  reconcile,
  version,
  type HcListResult,
  type HcVersionResult,
  type NativeHcModule,
} from "./hc";

function refusal(answer: HcVersionResult | HcListResult) {
  if (answer.status !== "unavailable") throw new Error("expected a refusal");
  return answer;
}

test("a version answer is parsed", () => {
  const answer = parseVersion(
    JSON.stringify({
      status: "ok",
      version: "0.1.23",
      methods: ["hello", "terminal.list"],
    }),
  );
  expect(answer).toEqual({
    status: "ok",
    version: "0.1.23",
    methods: ["hello", "terminal.list"],
  });
});

test("a list answer keeps address, labels and state", () => {
  const answer = parseList(
    JSON.stringify({
      status: "ok",
      terminals: [{ address: "t7", labels: { factory_id: "f1" }, state: "live" }],
    }),
  );
  expect(answer).toEqual({
    status: "ok",
    terminals: [{ address: "t7", labels: { factory_id: "f1" }, state: "live" }],
  });
});

test("a refusal stays a refusal and carries no terminal list", () => {
  const raw = JSON.stringify({
    status: "unavailable",
    code: "HC_CORE_UNSUPPORTED",
    reason: HC_REFUSAL_REASONS.HC_CORE_UNSUPPORTED,
  });
  const parsed = refusal(parseList(raw));
  expect(parsed.code).toBe("HC_CORE_UNSUPPORTED");
  expect(parsed.reason).toBe(HC_REFUSAL_REASONS.HC_CORE_UNSUPPORTED);
  expect("terminals" in parsed).toBe(false);
});

test("a list refusal keeps the core's kind as detail", () => {
  const parsed = refusal(
    parseList(
      JSON.stringify({
        status: "unavailable",
        code: "HC_LIST_REFUSED",
        reason: HC_REFUSAL_REASONS.HC_LIST_REFUSED,
        detail: "invalid_labels",
      }),
    ),
  );
  expect(parsed.detail).toBe("invalid_labels");
});

test("every frozen refusal code carries its fixed copy", () => {
  const codes = [
    "HC_BINARY_NOT_FOUND",
    "HC_CORE_UNREACHABLE",
    "HC_CORE_UNSUPPORTED",
    "HC_RESPONSE_MALFORMED",
    "HC_LIST_REFUSED",
  ] as const;
  for (const code of codes) {
    const parsed = refusal(
      parseVersion(
        JSON.stringify({ status: "unavailable", code, reason: "arbitrary text" }),
      ),
    );
    expect(parsed.code).toBe(code);
    expect(parsed.reason).toBe(HC_REFUSAL_REASONS[code]);
  }
});

test("the native seam cannot smuggle arbitrary refusal copy", async () => {
  const fake: NativeHcModule = {
    version: async () => "",
    list: async () =>
      JSON.stringify({
        status: "unavailable",
        code: "HC_LIST_REFUSED",
        reason: "arbitrary text",
      }),
  };
  const parsed = refusal(await list("/opt/hc", {}, fake));
  expect(parsed.code).toBe("HC_LIST_REFUSED");
  expect(parsed.reason).toBe(HC_REFUSAL_REASONS.HC_LIST_REFUSED);
});

test("a __proto__ label survives the list round trip", () => {
  const answer = parseList(
    '{"status":"ok","terminals":[{"address":"t7","labels":{"__proto__":"owner","factory_id":"f1"},"state":"live"}]}',
  );
  if (answer.status !== "ok") throw new Error("expected a list");
  const labels = answer.terminals[0]?.labels ?? {};
  expect(Object.prototype.hasOwnProperty.call(labels, "__proto__")).toBe(true);
  expect(labels["__proto__"]).toBe("owner");
  expect(labels.factory_id).toBe("f1");
});

test("malformed JSON fails closed", () => {
  const parsed = refusal(parseList("this is not JSON"));
  expect(parsed.code).toBe("HC_RESPONSE_MALFORMED");
  expect(parsed.reason).toBe(HC_REFUSAL_REASONS.HC_RESPONSE_MALFORMED);
});

test("a malformed list shape fails closed", () => {
  const parsed = refusal(parseList(JSON.stringify({ status: "ok", terminals: "t7" })));
  expect(parsed.code).toBe("HC_RESPONSE_MALFORMED");
});

test("a terminal without an address fails closed", () => {
  const parsed = refusal(
    parseList(
      JSON.stringify({
        status: "ok",
        terminals: [{ labels: {}, state: "live" }],
      }),
    ),
  );
  expect(parsed.code).toBe("HC_RESPONSE_MALFORMED");
});

test("a terminal with a non-string label fails closed", () => {
  const parsed = refusal(
    parseList(
      JSON.stringify({
        status: "ok",
        terminals: [{ address: "t7", labels: { factory_id: 1 }, state: "live" }],
      }),
    ),
  );
  expect(parsed.code).toBe("HC_RESPONSE_MALFORMED");
});

test("an unknown refusal code fails closed", () => {
  const parsed = refusal(
    parseVersion(
      JSON.stringify({ status: "unavailable", code: "SOMETHING_ELSE", reason: "x" }),
    ),
  );
  expect(parsed.code).toBe("HC_RESPONSE_MALFORMED");
});

test("a missing native module is unreachable", async () => {
  const parsed = refusal(await list("/opt/hc", {}, null));
  expect(parsed.code).toBe("HC_CORE_UNREACHABLE");
});

test("list passes the path and labels to the module", async () => {
  let seen: { path: string; labels: Record<string, string> } | null = null;
  const fake: NativeHcModule = {
    version: async () => "",
    list: async (path, labels) => {
      seen = { path, labels };
      return JSON.stringify({ status: "ok", terminals: [] });
    },
  };
  const answer = await list("/opt/hc", { factory_id: "f1" }, fake);
  expect(answer).toEqual({ status: "ok", terminals: [] });
  expect(seen).toEqual({ path: "/opt/hc", labels: { factory_id: "f1" } });
});

test("a throwing module is unreachable", async () => {
  const failing: NativeHcModule = {
    version: async () => {
      throw new Error("no engine");
    },
    list: async () => "",
  };
  const parsed = refusal(await version("/opt/hc", failing));
  expect(parsed.code).toBe("HC_CORE_UNREACHABLE");
});

test("a version answer validates its methods", async () => {
  const fake: NativeHcModule = {
    version: async () =>
      JSON.stringify({ status: "ok", version: "0.1.23", methods: [1, 2] }),
    list: async () => "",
  };
  const parsed = refusal(await version("/opt/hc", fake));
  expect(parsed.code).toBe("HC_RESPONSE_MALFORMED");
});

function sorted(answer: ReturnType<typeof reconcile>) {
  return {
    matched: [...answer.matched],
    labelledOnly: [...answer.labelledOnly],
    recordedOnly: [...answer.recordedOnly],
  };
}

test("reconcile of two empty arrays is empty", () => {
  expect(sorted(reconcile([], []))).toEqual({
    matched: [],
    labelledOnly: [],
    recordedOnly: [],
  });
});

test("reconcile of the same addresses is exact ownership, sorted", () => {
  expect(sorted(reconcile(["t2", "t1"], ["t1", "t2"]))).toEqual({
    matched: ["t1", "t2"],
    labelledOnly: [],
    recordedOnly: [],
  });
});

test("reconcile reports a labelled-only address", () => {
  expect(sorted(reconcile(["t7", "t8"], ["t7"]))).toEqual({
    matched: ["t7"],
    labelledOnly: ["t8"],
    recordedOnly: [],
  });
});

test("reconcile reports a recorded-only address", () => {
  expect(sorted(reconcile(["t7"], ["t7", "t9"]))).toEqual({
    matched: ["t7"],
    labelledOnly: [],
    recordedOnly: ["t9"],
  });
});

test("reconcile reports both directions at once", () => {
  expect(sorted(reconcile(["t1", "t2"], ["t2", "t3"]))).toEqual({
    matched: ["t2"],
    labelledOnly: ["t1"],
    recordedOnly: ["t3"],
  });
});

test("reconcile collapses duplicate observations on both sides", () => {
  expect(sorted(reconcile(["t1", "t1", "t2"], ["t1", "t1"]))).toEqual({
    matched: ["t1"],
    labelledOnly: ["t2"],
    recordedOnly: [],
  });
});

test("reconcile leaves its inputs unchanged", () => {
  const labelled = ["t2", "t1", "t2"];
  const recorded = ["t1"];
  reconcile(labelled, recorded);
  expect(labelled).toEqual(["t2", "t1", "t2"]);
  expect(recorded).toEqual(["t1"]);
});
