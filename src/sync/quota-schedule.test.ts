import { expect, it, vi } from "vitest";
import { probeLaunchctl, runLaunchctl } from "../core/launchctl.js";
import { quotaSchedule } from "./quota-schedule.js";

vi.mock("../core/launchctl.js", () => ({
  launchdTargetsThisHome: vi.fn(),
  probeLaunchctl: vi.fn(),
  runLaunchctl: vi.fn(),
}));

it("refuses new quota timers before calling launchctl", () => {
  expect(() => quotaSchedule("on", "/example/sprint")).toThrow("foreground");
  expect(probeLaunchctl).not.toHaveBeenCalled();
  expect(runLaunchctl).not.toHaveBeenCalled();
});
