import { expect, it } from "vitest";

it("executes a newly added file in one verification part", () => {
  expect(process.env.PARTITION_PROOF).not.toBe("fail");
});
