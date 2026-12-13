import { expect, test } from "nsh/test";
import {
  COPIED_LABEL,
  COPY_COMMAND_LABEL,
  COPY_FAILED_LABEL,
  COPY_UNCONFIRMED_LABEL,
  copyGuideCommand,
  type GuideClipboard,
} from "./guide-copy";

function recorder(result: "written" | "failed" | "requested" = "written") {
  const writes: string[] = [];
  const clipboard: GuideClipboard = {
    writeText: async (text) => {
      writes.push(text);
      return result;
    },
  };
  return { writes, clipboard };
}

test("copies exactly the displayed command", async () => {
  const { writes, clipboard } = recorder();
  const result = await copyGuideCommand({ command: `npm install -g @deepseek-ai/dsh@0.3.0-rc.1` }, clipboard);
  expect(result).toBe("copied");
  expect(writes).toEqual([`npm install -g @deepseek-ai/dsh@0.3.0-rc.1`]);
});

test("a platform that cannot confirm reports an unconfirmed write, never success", async () => {
  const { writes, clipboard } = recorder("requested");
  expect(await copyGuideCommand({ command: "open x" }, clipboard)).toBe("unconfirmed");
  expect(writes).toEqual(["open x"]);
});

test("a refused or throwing write reports failure", async () => {
  const refused = recorder("failed");
  expect(await copyGuideCommand({ command: "open x" }, refused.clipboard)).toBe("failed");
  expect(refused.writes).toEqual(["open x"]);

  const throwing: GuideClipboard = {
    writeText: async () => {
      throw new Error("clipboard unavailable");
    },
  };
  expect(await copyGuideCommand({ command: "open x" }, throwing)).toBe("failed");
});

test("a step without a command writes nothing", async () => {
  const { writes, clipboard } = recorder();
  expect(await copyGuideCommand({}, clipboard)).toBe("missing");
  expect(await copyGuideCommand({ command: "" }, clipboard)).toBe("missing");
  expect(writes).toEqual([]);
});

test("the copy control's copy is stable for the view", () => {
  expect(COPY_COMMAND_LABEL).toBe("复制命令");
  expect(COPIED_LABEL).toBe("已复制");
  expect(COPY_UNCONFIRMED_LABEL).toBe("已请求复制，请手动确认");
  expect(COPY_FAILED_LABEL).toBe("复制失败，请手动选择命令");
});
