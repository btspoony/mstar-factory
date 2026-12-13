import { expect, test } from "nsh/test";
import { DEFAULT_APPEARANCE, DESIGNME_LICENSE, DESIGNME_SOURCE, STYLE_ID, STYLE_NAME } from "./appearance";

test("the shell exposes one style family fixed to its dark values", () => {
  expect(STYLE_ID).toBe("factory-soft");
  expect(STYLE_NAME).toBe("晨星柔光 · Factory Soft");
  expect(DEFAULT_APPEARANCE).toBe("dark");
});

test("the shipped notice carries the exact upstream MIT text and its adaptation", () => {
  expect(DESIGNME_LICENSE.startsWith(DESIGNME_SOURCE)).toBe(true);
  expect(DESIGNME_LICENSE).toContain("Adapted into Factory Soft interaction");
  expect(DESIGNME_LICENSE).toContain("MIT License\n\nCopyright (c) 2026 DesignMe");
  expect(DESIGNME_LICENSE).toContain(
    "Permission is hereby granted, free of charge, to any person obtaining a copy",
  );
  expect(DESIGNME_LICENSE).toContain("The above copyright notice and this permission notice shall be included in all");
  expect(DESIGNME_LICENSE).toContain(
    "THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR",
  );
  expect(DESIGNME_LICENSE.endsWith("SOFTWARE.")).toBe(true);
  expect(DESIGNME_LICENSE).not.toContain("Pexels");
  expect(DESIGNME_LICENSE).not.toContain("Simple Icons");
});
