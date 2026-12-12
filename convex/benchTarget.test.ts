/// <reference types="vite/client" />
/**
 * Contract 1.19: the speed of a bench session set from the site.
 *
 * `setBenchTarget` records a motor speed on a bench session launched from the
 * site, while its machine runs it; the status the console polls carries it,
 * with a count that grows so each request is applied once. Who may set it is
 * one row per role in `authorization.matrix.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConvexError } from "convex/values";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { BENCH_TARGET_SINCE, MAX_BENCH_TARGET_MOTOR_RPM } from "./training";
import {
  addSession,
  as,
  configureAnheartOrganization,
  modules,
  NOW,
  seedLaunchWorld,
  type World,
} from "./test.setup";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  configureAnheartOrganization(null);
});

async function world(contract: string | null = BENCH_TARGET_SINCE) {
  const w = await seedLaunchWorld(modules);
  await w.t.run((ctx) =>
    ctx.db.patch(w.machine, { contractVersion: contract ?? undefined }),
  );
  return w;
}

const bench = (
  w: World,
  status: "pending" | "active" | "interrupted" | "completed" = "active",
) =>
  addSession(w, {
    machineId: w.machine,
    status,
    kind: "manual",
    origin: "remote",
  });

const set = (w: World, sessionId: Id<"sessions">, motorRpm: number) =>
  as(w.t, "manager").mutation(api.training.setBenchTarget, {
    sessionId,
    motorRpm,
  });

async function codeOf(call: Promise<unknown>): Promise<unknown> {
  return await call.then(
    () => null,
    (error: unknown) => (error instanceof ConvexError ? error.data : error),
  );
}

const status = (w: World, sessionId: Id<"sessions">) =>
  w.t.query(internal.training.getTrainingStatus, {
    machineId: w.machine,
    sessionId,
  });

describe("the speed of a bench session set from the site (contract 1.19)", () => {
  it("records each request with a count that grows, and the console's status carries the last", async () => {
    const w = await world();
    const sessionId = await bench(w);
    expect((await status(w, sessionId))?.benchTarget).toBeUndefined();

    await set(w, sessionId, 600);
    expect((await status(w, sessionId))?.benchTarget).toEqual({
      motorRpm: 600,
      seq: 1,
    });
    vi.setSystemTime(NOW + 5000);
    await set(w, sessionId, 0);
    expect((await status(w, sessionId))?.benchTarget).toEqual({
      motorRpm: 0,
      seq: 2,
    });
    const row = await w.t.run((ctx) => ctx.db.get(sessionId));
    expect(row?.benchTarget).toEqual({
      motorRpm: 0,
      seq: 2,
      at: NOW + 5000,
      by: w.manager,
    });
    const audited = await w.t.run((ctx) =>
      ctx.db
        .query("audit_log")
        .collect()
        .then((rows) =>
          rows.filter((r) => r.action === "session.bench_target_set"),
        ),
    );
    expect(audited).toHaveLength(2);
    expect(audited[0].targetId).toBe(sessionId);
  });

  it("accepts the nameplate and refuses what is not a whole motor speed up to it", async () => {
    const w = await world();
    const sessionId = await bench(w);
    await set(w, sessionId, MAX_BENCH_TARGET_MOTOR_RPM);
    for (const motorRpm of [
      -1,
      MAX_BENCH_TARGET_MOTOR_RPM + 1,
      12.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      expect(await codeOf(set(w, sessionId, motorRpm))).toBe(
        "invalid_bench_target",
      );
    }
    expect((await status(w, sessionId))?.benchTarget?.seq).toBe(1);
  });

  it("is refused on a session that is not a bench session the machine is running", async () => {
    const w = await world();
    for (const state of ["pending", "interrupted", "completed"] as const) {
      expect(await codeOf(set(w, await bench(w, state), 300))).toBe(
        "bench_target_not_running",
      );
    }
    const auto = await addSession(w, {
      machineId: w.machine,
      userId: w.patient,
      status: "active",
      kind: "auto",
      origin: "remote",
    });
    expect(await codeOf(set(w, auto, 300))).toBe("bench_target_not_running");
    const local = await addSession(w, {
      machineId: w.machine,
      status: "active",
      kind: "manual",
      origin: "local",
    });
    expect(await codeOf(set(w, local, 300))).toBe("bench_target_not_running");
    // A target left on a session that is not a bench launch is never served.
    await w.t.run((ctx) =>
      ctx.db.patch(local, {
        benchTarget: { motorRpm: 300, seq: 1, at: NOW, by: w.manager },
      }),
    );
    expect((await status(w, local))?.benchTarget).toBeUndefined();
  });

  it("is refused for a console that has not announced contract 1.19", async () => {
    for (const contract of ["1.18", null]) {
      const w = await world(contract);
      expect(await codeOf(set(w, await bench(w), 300))).toBe(
        "machine_contract_too_old_for_target",
      );
    }
  });

  it("tells the page who may set the speed, and the last speed asked", async () => {
    const w = await world();
    const sessionId = await bench(w);
    const seen = () =>
      as(w.t, "manager").query(api.training.getTrainingSession, { sessionId });
    expect((await seen())?.benchSpeed).toEqual({ motorRpm: null });
    await set(w, sessionId, 750);
    expect((await seen())?.benchSpeed).toEqual({ motorRpm: 750 });

    // Not while it waits for its machine, nor on a console that cannot read it.
    const waiting = await bench(w, "pending");
    expect(
      (
        await as(w.t, "manager").query(api.training.getTrainingSession, {
          sessionId: waiting,
        })
      )?.benchSpeed,
    ).toBeUndefined();
    await w.t.run((ctx) => ctx.db.patch(w.machine, { contractVersion: "1.18" }));
    expect((await seen())?.benchSpeed).toBeUndefined();
  });

  it("names no session to whoever cannot see it", async () => {
    const w = await world();
    const sessionId = await bench(w);
    expect(
      await codeOf(
        as(w.t, "orgBManager").mutation(api.training.setBenchTarget, {
          sessionId,
          motorRpm: 300,
        }),
      ),
    ).toBe("session_not_found");
    await w.t.run((ctx) => ctx.db.delete(sessionId));
    expect(await codeOf(set(w, sessionId, 300))).toBe("session_not_found");
  });
});
