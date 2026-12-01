import { describe, expect, it } from "vitest";
import { ALLOWED_ORIGINS, authorize } from "./auth.js";

const TOKEN = "test-token";
const BEARER = `Bearer ${TOKEN}`;

describe("hub authorization", () => {
  it("lets a non-browser client through on the bearer alone", () => {
    expect(authorize({ origin: undefined, authorization: BEARER }, TOKEN)).toBe("ok");
  });

  it("lets every published origin through with the bearer", () => {
    for (const origin of ALLOWED_ORIGINS) {
      expect(authorize({ origin, authorization: BEARER }, TOKEN)).toBe("ok");
    }
  });

  it("refuses a foreign origin even with the right bearer", () => {
    for (const origin of ["http://evil.example", "http://127.0.0.1:4271", "null"]) {
      expect(authorize({ origin, authorization: BEARER }, TOKEN)).toEqual({
        status: 403,
        code: "ORIGIN_REFUSED",
      });
    }
  });

  it("refuses the origin before it reports a missing token", () => {
    expect(authorize({ origin: "http://evil.example", authorization: undefined }, TOKEN)).toEqual({
      status: 403,
      code: "ORIGIN_REFUSED",
    });
  });

  it("answers every bad credential with the same 401", () => {
    for (const authorization of [
      undefined,
      "",
      "Bearer",
      "Bearer ",
      "Bearer wrong-token",
      "Bearer test-tokeX",
      "Basic test-token",
      "bearer test-token",
    ]) {
      expect(authorize({ origin: undefined, authorization }, TOKEN)).toEqual({
        status: 401,
        code: "UNAUTHORIZED",
      });
    }
  });

  it("refuses an empty configured secret even against an empty bearer", () => {
    expect(authorize({ origin: undefined, authorization: "Bearer " }, "")).toEqual({
      status: 401,
      code: "UNAUTHORIZED",
    });
  });
});
