import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Id } from "@/convex/_generated/dataModel";
import { messages, render, submit, type } from "@/test-support/render";
import { mutation, mutationCalls, resetConvex } from "@/test-support/convex";
import { dismissFeedback, getFeedbackToasts } from "@/lib/feedback";
import {
  BenchSpeedControl,
  MAX_ARM_RPM,
  MAX_MOTOR_RPM,
  motorRpmFor,
} from "./BenchSpeedControl";

vi.mock(
  "convex/react",
  async () => (await import("@/test-support/convex")).convexReact,
);

const fr = messages.fr;
const sessionId = "session-1" as Id<"sessions">;
const SET = "training:setBenchTarget";

function show(asked: number | null = null, locale: "fr" | "en" = "fr") {
  return render(<BenchSpeedControl sessionId={sessionId} asked={asked} />, {
    locale,
  });
}

beforeEach(() => {
  resetConvex();
  mutation(SET).mockResolvedValue(null);
});

afterEach(() => {
  for (const toast of getFeedbackToasts()) dismissFeedback(toast.id);
});

describe("the motor speed an arm speed asks for", () => {
  it("is a whole motor speed up to the nameplate, with a comma or a point", () => {
    expect(motorRpmFor("0")).toBe(0);
    expect(motorRpmFor("6")).toBe(299);
    expect(motorRpmFor("12,5")).toBe(622);
    expect(motorRpmFor(String(MAX_ARM_RPM))).toBeLessThanOrEqual(MAX_MOTOR_RPM);
  });

  it("is nothing for an empty, negative, unreadable or too fast speed", () => {
    for (const typed of ["", "  ", "-1", "vite", "28", "1380"]) {
      expect(motorRpmFor(typed)).toBeNull();
    }
  });
});

describe("BenchSpeedControl", () => {
  it("says no speed was asked yet, then the last one in arm and motor speed", () => {
    expect(show().text()).toContain(fr.training.benchSpeed.none);
    const text = show(600).text();
    expect(text).toContain("12.1");
    expect(text).toContain("600");
  });

  it("sends the motor speed of the arm speed typed, and says it was sent", async () => {
    const screen = show();
    await type(screen.field("bench-speed"), "12");
    expect(screen.text()).toContain("597");
    await submit(screen.form());

    expect(mutationCalls()[SET]).toEqual([[{ sessionId, motorRpm: 597 }]]);
    expect(getFeedbackToasts().map((toast) => toast.message)).toContain(
      fr.feedback.benchTargetSent,
    );
  });

  it("sends nothing for a speed it cannot take, and says which it takes", async () => {
    const screen = show();
    await type(screen.field("bench-speed"), "40");
    await submit(screen.form());

    expect(mutationCalls()[SET]).toBeUndefined();
    expect(screen.text()).toContain(String(MAX_ARM_RPM));
  });

  it("shows the server's refusal in the form", async () => {
    mutation(SET).mockRejectedValue(new Error("refused"));
    const screen = show(null, "en");
    await type(screen.field("bench-speed"), "5");
    await submit(screen.form());

    expect(screen.tag("p").some((p) => p.getAttribute("role") === "alert")).toBe(
      true,
    );
  });
});
