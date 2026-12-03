import { describe, expect, it } from "vitest";
import { cx } from "./cx";

describe("cx", () => {
  it("skips empty names", () => {
    expect(cx("a", false, null, "b")).toBe("a b");
  });
});
