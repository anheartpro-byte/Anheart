/**
 * Training sessions on the centrifuge: who may launch them, how they reach
 * the machine, and what comes back.
 *
 * Two kinds of training session, and the asymmetry between them is the point:
 *
 * - **auto**: one of the machine's pre-saved programmes (synced from the Pi's
 *   ProfileStore). The heart rate drives the speed: the Pi's controller holds
 *   the rider in the programme's zone (e.g. 145-155 bpm, "a jog"). An auto
 *   session may be launched from this dashboard, by an admin, by a
 *   gestionnaire of the machine, or by a user a gestionnaire has granted the
 *   launch right to.
 * - **manual**: the operator sets the speed directly, at the console. The Pi
 *   registers a manual session it started at the machine
 *   (`registerLocalSession`) so the dashboard can show it. One kind of manual
 *   session is launched from here (ANH-250, `launchBenchSession`): a bench
 *   session, capsule ballasted and nobody on board, by an admin or a
 *   gestionnaire of the machine. It names no rider, carries the declared
 *   ballast, and reaches only a console of contract 1.9 or later, which arms
 *   it after the operator's physical confirmation and a named attestation at
 *   the machine; the speed is still set there, never from here.
 *
 * The Pi remains the authority on safety: it checks rights, zone against the
 * rider's max heart rate and machine state, and can still refuse the start
 * (e-stop wiring not attested, a standing safety verdict, a drive fault...).
 * A refusal comes back as a failed session with the Pi's reason.
 *
 * Only the machine ends a session it started. A session of which the server
 * has had no news for `SESSION_SILENCE_MS` is marked `interrupted` (end
 * unknown), never `completed` nor `failed`: the machine is not told to stop
 * it, a heartbeat that names it makes it active again, and the end the
 * machine sends, however late, closes it (`interruptSilentSessions`).
 *
 * A launch is checked again when the machine arms it (ANH-144), not only when
 * it is made: whoever made it can still make it, the rider still has the
 * launch right, the machine is the one it was, and it has waited no longer than
 * `PENDING_SESSION_TTL_S` (`armingRefusal`). One that fails becomes a failed
 * session with a stable code (`endCode`), its start is answered 409 with it, and
 * the poll never offers it. A rider has one session at a time, on any machine,
 * and a machine one launch at a time (`launchAutoSession`).
 * Aptitude and consent are checked both at launch from the site and again at
 * arming (ANH-143, contract 1.6). The console also checks its held roster and
 * the fitness deadline before every occupied start.
 */
import { limitUser } from "./lib/rateLimits";
import { audit, machineActor, userActor } from "./lib/audit";
import { v } from "convex/values";
import {
  internalMutation,
  internalQuery,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import {
  canAccessMachine,
  canAccessSession,
  canAccessUser,
  canManageMachine,
  getCurrentUserOrThrow,
  inScope,
  organizationRoleOf,
  requireSharedProfileAuthority,
  rolesHeldNow,
  sameOrganization,
  type CurrentUser,
} from "./lib/auth";
import { riderFitness, riderLaunchRefusal } from "./lib/fitness";
import { liveStateValidator, machineProfileFields } from "./schema";
import {
  machineCatalogReportValidator,
  machineCatalogValidator,
} from "./lib/programmes";
import { authorizedMachineLive } from "./lib/trainingPrivacy";
import {
  BENCH_LAUNCH_SINCE,
  contractAtLeast,
  machineError,
  type MachineErrorCode,
} from "./lib/contract";
// The stable codes of the refusals the site words (ANH-90, ANH-144).
import { refusal, type DashboardErrorCode } from "./lib/errors";
import {
  currentMedicalParameters,
  medicalParametersStatus,
} from "./lib/medicalParameters";
import {
  estimateHrMax,
  zoneCeilingBpm,
  type HrMaxFormula,
} from "../lib/medicalParameters";
// A heartbeat older than this means the machine cannot be relied on to answer.
// The dashboard judges freshness on the same value (hooks/use-freshness.ts).
import { LIVE_FRESH_MS, SESSION_SILENCE_MS } from "../lib/training";
// The alerts to the gestionnaires that a machine's report may call for.
import {
  driveFaultAlerts,
  driveFaultCode,
  foldedDetail,
  scheduleAlert,
  verdictAction,
  verdictAlerts,
} from "./lib/notifications";
// The incident register (ANH-145): what an event or an end opens, and what an
// open high incident closes.
import {
  openHighIncidents,
  openIncidentOfEnd,
  openIncidentOfEvent,
} from "./lib/incidents";
// The machine logbook (ANH-149): the intervention a drive fault waits for.
import { driveInterventionsDue } from "./lib/logbook";

// ---------------------------------------------------------------------------
// Physiology: mirrors raspberry-pi/src/training/plan.py. The Pi re-checks all
// of it; these copies exist so a dashboard user gets the refusal at once.
// ---------------------------------------------------------------------------

const HR_MAX_MIN = 100;
const HR_MAX_MAX = 220;
const MIN_AGE = 10;
const MAX_AGE = 100;

/**
 * A max heart rate and a birth year are counted, not measured in fractions:
 * each is a finite whole number, or it is not a value. It is the only kind
 * `setUserPhysiology` stores, and the only kind read back from an account: a
 * value on record that is anything else counts as not set, so that every
 * check below compares numbers.
 */
function isWholeNumber(value: unknown): value is number {
  return Number.isInteger(value);
}

/**
 * Measured maximum if known, else the formula from the current signed medical
 * parameters. An unusable measured value gives nothing, not an estimate.
 */
export function effectiveHrMax(
  user: Pick<Doc<"users">, "hrMax" | "birthYear">,
  now: number,
  formula: HrMaxFormula | null,
): number | null {
  if (user.hrMax !== undefined) {
    return isWholeNumber(user.hrMax) &&
      user.hrMax >= HR_MAX_MIN &&
      user.hrMax <= HR_MAX_MAX
      ? user.hrMax
      : null;
  }
  if (formula === null) return null;
  if (!isWholeNumber(user.birthYear)) return null;
  const age = new Date(now).getUTCFullYear() - user.birthYear;
  if (age < MIN_AGE || age > MAX_AGE) return null;
  return estimateHrMax(age, formula);
}

/**
 * Why a programme is unsafe for this rider, or null if it is acceptable: the
 * stable code the launch is refused with (`convex/lib/errors.ts`). The site
 * shows the values themselves before the launch (`LaunchTrainingModal`).
 *
 * Each rule is written as what is accepted, negated: a programme passes only
 * if its value is known to be at or under the limit. A value that is not a
 * number on either side is therefore a refusal.
 */
export function zoneRefusal(
  profile: { zoneHighBpm: number; hardMaxBpm: number },
  hrMax: number,
  zoneCeilingFraction: number,
): "zone_above_ceiling" | "hard_max_above_hr_max" | null {
  const ceiling = zoneCeilingBpm(zoneCeilingFraction, hrMax);
  if (!(profile.zoneHighBpm <= ceiling)) return "zone_above_ceiling";
  if (!(profile.hardMaxBpm <= hrMax)) return "hard_max_above_hr_max";
  return null;
}

/**
 * Age in whole years from a birth year (the later birthday assumed: never
 * older). Null when the birth year is not set, or is not a whole number.
 */
export function ageFrom(
  birthYear: number | undefined,
  now: number,
): number | null {
  if (!isWholeNumber(birthYear)) return null;
  return new Date(now).getUTCFullYear() - birthYear - 1;
}

// ---------------------------------------------------------------------------
// Rights
// ---------------------------------------------------------------------------

async function hasLaunchRight(
  ctx: QueryCtx | MutationCtx,
  machineId: Id<"machines">,
  userId: Id<"users">,
): Promise<boolean> {
  const row = await ctx.db
    .query("machine_user_permissions")
    .withIndex("by_machine_and_user", (q) =>
      q.eq("machineId", machineId).eq("userId", userId),
    )
    .unique();
  return row !== null;
}

/**
 * A user's launch right on a machine counts only inside the machine's
 * organisation: the right, the machine and the call are all of the same one.
 */
async function holdsLaunchRight(
  ctx: QueryCtx | MutationCtx,
  user: CurrentUser,
  machineId: Id<"machines">,
): Promise<boolean> {
  const machine = await ctx.db.get(machineId);
  return (
    machine !== null &&
    sameOrganization(user, machine.organizationId) &&
    (await hasLaunchRight(ctx, machineId, user._id))
  );
}

/** Admin, gestionnaire of the machine, or a user holding the launch right. */
async function canSeeMachineTraining(
  ctx: QueryCtx | MutationCtx,
  user: CurrentUser,
  machineId: Id<"machines">,
): Promise<boolean> {
  if (await canAccessMachine(ctx, machineId, user)) return true;
  return user.role === "user" && (await holdsLaunchRight(ctx, user, machineId));
}

/**
 * Why `launcher` may not launch a session for `riderId` on this machine, as
 * the stable code the launch is refused with, or null when they may: a user
 * for themselves, holding the launch right; an admin or a gestionnaire on a
 * machine they reach, for a rider they manage (or themselves). The rule of
 * `launchAutoSession`, and the one its launch is checked against again when
 * the machine arms it (`armingRefusal`).
 */
async function launcherRefusal(
  ctx: QueryCtx | MutationCtx,
  launcher: CurrentUser,
  riderId: Id<"users">,
  machineId: Id<"machines">,
): Promise<DashboardErrorCode | null> {
  if (launcher.role === "user") {
    if (riderId !== launcher._id) return "launch_for_self_only";
    return (await holdsLaunchRight(ctx, launcher, machineId))
      ? null
      : "launch_right_missing";
  }
  if (!(await canAccessMachine(ctx, machineId, launcher))) {
    return "machine_not_managed";
  }
  return (await canAccessUser(ctx, riderId, launcher))
    ? null
    : "user_not_managed";
}

/**
 * Why `launcher` may not launch a bench session on this machine (ANH-250), as
 * the stable code the launch is refused with, or null when they may: an admin
 * or a gestionnaire who reaches the machine. A patient launches only a session
 * of their own, and a bench session has no rider. The rule of
 * `launchBenchSession`, checked again when the machine arms it.
 */
async function benchLauncherRefusal(
  ctx: QueryCtx | MutationCtx,
  launcher: CurrentUser,
  machineId: Id<"machines">,
): Promise<DashboardErrorCode | null> {
  if (launcher.role === "user") return "bench_launch_staff_only";
  return (await canAccessMachine(ctx, machineId, launcher))
    ? null
    : "machine_not_managed";
}

/** A bench session launched from the dashboard (ANH-250): manual, remote, no rider. */
export function isBenchLaunch(
  session: Pick<Doc<"sessions">, "kind" | "origin">,
): boolean {
  return session.kind === "manual" && session.origin === "remote";
}

/** A launch from the dashboard: an auto session, or a bench session (ANH-250). */
function isRemoteLaunch(
  session: Pick<Doc<"sessions">, "kind" | "origin">,
): boolean {
  return session.kind === "auto" || isBenchLaunch(session);
}

function fullName(user: Pick<Doc<"users">, "firstName" | "lastName">) {
  return `${user.firstName} ${user.lastName}`.trim();
}

/** Who operated the session: the account's name, else the name its console sent. */
async function operatorNameOf(
  ctx: QueryCtx,
  s: Pick<Doc<"sessions">, "operatorId" | "operatorName">,
): Promise<string | undefined> {
  const operator = s.operatorId === undefined ? null : await ctx.db.get(s.operatorId);
  return operator === null ? s.operatorName : fullName(operator);
}

export const grantLaunchRight = mutation({
  args: { machineId: v.id("machines"), userId: v.id("users") },
  returns: v.null(),
  handler: async (ctx, args) => {
    await limitUser(ctx);
    const me = await getCurrentUserOrThrow(ctx);
    if (!(await canManageMachine(ctx, args.machineId, me))) {
      throw refusal("machine_not_managed");
    }
    const machine = await ctx.db.get(args.machineId);
    if (!machine) throw refusal("machine_not_found");
    // The right goes to a user of the machine's organisation.
    const targetRole = await organizationRoleOf(
      ctx,
      args.userId,
      machine.organizationId,
    );
    if (targetRole !== "user") {
      throw refusal("launch_right_patients_only");
    }
    // A gestionnaire may only grant rights to a patient they manage.
    if (!(await canAccessUser(ctx, args.userId, me))) {
      throw refusal("user_not_managed");
    }
    if (await hasLaunchRight(ctx, args.machineId, args.userId)) return null;
    await ctx.db.insert("machine_user_permissions", {
      organizationId: machine.organizationId,
      machineId: args.machineId,
      userId: args.userId,
      grantedBy: me._id,
      createdAt: Date.now(),
    });
    await audit(ctx, {
      actor: userActor(me),
      source: "site",
      organizationId: machine.organizationId,
      action: "launch_right.granted",
      targetId: args.userId,
      details: { machineId: args.machineId },
    });
    return null;
  },
});

export const revokeLaunchRight = mutation({
  args: { machineId: v.id("machines"), userId: v.id("users") },
  returns: v.null(),
  handler: async (ctx, args) => {
    await limitUser(ctx);
    const me = await getCurrentUserOrThrow(ctx);
    if (!(await canManageMachine(ctx, args.machineId, me))) {
      throw refusal("machine_not_managed");
    }
    const row = await ctx.db
      .query("machine_user_permissions")
      .withIndex("by_machine_and_user", (q) =>
        q.eq("machineId", args.machineId).eq("userId", args.userId),
      )
      .unique();
    if (row) {
      await ctx.db.delete(row._id);
      await audit(ctx, {
        actor: userActor(me),
        source: "site",
        organizationId: row.organizationId,
        action: "launch_right.revoked",
        targetId: args.userId,
        details: { machineId: args.machineId },
      });
    }
    return null;
  },
});

export const listLaunchRights = query({
  args: { machineId: v.id("machines") },
  returns: v.array(
    v.object({
      userId: v.id("users"),
      name: v.string(),
      email: v.string(),
      hrMax: v.union(v.number(), v.null()),
      grantedByName: v.string(),
      createdAt: v.number(),
    }),
  ),
  handler: async (ctx, args) => {
    const me = await getCurrentUserOrThrow(ctx);
    if (!(await canAccessMachine(ctx, args.machineId, me))) return [];
    const medical = await currentMedicalParameters(ctx);
    const machine = await ctx.db.get(args.machineId);
    if (!machine) return [];
    const rows = await ctx.db
      .query("machine_user_permissions")
      .withIndex("by_machine", (q) => q.eq("machineId", args.machineId))
      .collect();
    const now = Date.now();
    const result = [];
    for (const row of rows) {
      if (
        (await organizationRoleOf(ctx, row.userId, machine.organizationId)) ===
        null
      )
        continue;
      const user = await ctx.db.get(row.userId);
      if (!user) continue;
      const granter = await ctx.db.get(row.grantedBy);
      result.push({
        userId: user._id,
        name: fullName(user),
        email: user.email,
        hrMax: effectiveHrMax(user, now, medical?.hrMaxFormula ?? null),
        grantedByName: granter ? fullName(granter) : "-",
        createdAt: row.createdAt,
      });
    }
    return result;
  },
});

/** Set the physiology used to vet a zone. Admin, or a gestionnaire of the user. */
export const setUserPhysiology = mutation({
  args: {
    userId: v.id("users"),
    hrMax: v.optional(v.union(v.number(), v.null())),
    birthYear: v.optional(v.union(v.number(), v.null())),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await limitUser(ctx);
    const me = await getCurrentUserOrThrow(ctx);
    if (me.role === "user") throw refusal("not_authorized");
    if (!(await canAccessUser(ctx, args.userId, me))) {
      throw refusal("user_not_managed");
    }
    await requireSharedProfileAuthority(ctx, args.userId, me);
    // Each value is a whole number first, then within its range; null clears
    // it. Both are checked before anything is written.
    const patch: Partial<Pick<Doc<"users">, "hrMax" | "birthYear">> = {};
    if (args.hrMax !== undefined) {
      if (args.hrMax !== null) {
        if (
          !isWholeNumber(args.hrMax) ||
          args.hrMax < HR_MAX_MIN ||
          args.hrMax > HR_MAX_MAX
        ) {
          throw refusal("invalid_hr_max");
        }
      }
      patch.hrMax = args.hrMax ?? undefined;
    }
    if (args.birthYear !== undefined) {
      if (args.birthYear !== null) {
        if (!isWholeNumber(args.birthYear)) {
          throw refusal("invalid_birth_year");
        }
        const age = new Date().getUTCFullYear() - args.birthYear;
        if (age < MIN_AGE || age > MAX_AGE) {
          throw refusal("invalid_birth_year");
        }
      }
      patch.birthYear = args.birthYear ?? undefined;
    }
    const target = await ctx.db.get(args.userId);
    const fields = (Object.keys(patch) as (keyof typeof patch)[]).filter(
      (key) => patch[key] !== target?.[key],
    );
    await ctx.db.patch(args.userId, patch);
    if (fields.length > 0) {
      const organizations = new Set<Id<"organizations"> | undefined>();
      if (me.role !== "admin") {
        organizations.add(me.organizationId);
      } else {
        const memberships = await ctx.db
          .query("memberships")
          .withIndex("by_user", (q) => q.eq("userId", args.userId))
          .collect();
        for (const row of memberships.filter((row) => row.active))
          organizations.add(row.organizationId);
        if (organizations.size === 0) organizations.add(undefined);
      }
      for (const organizationId of organizations)
        await audit(ctx, {
          actor: userActor(me),
          source: "site",
          organizationId,
          action: "physiology.updated",
          targetId: args.userId,
          details: { fields },
        });
    }
    return null;
  },
});

// ---------------------------------------------------------------------------
// What a dashboard user can launch
// ---------------------------------------------------------------------------

const profileValidator = v.object(machineProfileFields);

function profileOf(row: Doc<"machine_profiles">) {
  return {
    profileId: row.profileId,
    name: row.name,
    totalDurationS: row.totalDurationS,
    zoneLowBpm: row.zoneLowBpm,
    zoneHighBpm: row.zoneHighBpm,
    hardMaxBpm: row.hardMaxBpm,
    criticalBpm: row.criticalBpm,
    subjectHrMax: row.subjectHrMax,
    minRunRpm: row.minRunRpm,
    maxRpm: row.maxRpm,
  };
}

async function profilesFor(ctx: QueryCtx, machineId: Id<"machines">) {
  const rows = await ctx.db
    .query("machine_profiles")
    .withIndex("by_machine", (q) => q.eq("machineId", machineId))
    .collect();
  return rows.map(profileOf).sort((a, b) => a.name.localeCompare(b.name));
}

export const listMachineProfiles = query({
  args: { machineId: v.id("machines") },
  returns: v.array(profileValidator),
  handler: async (ctx, args) => {
    const me = await getCurrentUserOrThrow(ctx);
    if (!(await canSeeMachineTraining(ctx, me, args.machineId))) return [];
    return await profilesFor(ctx, args.machineId);
  },
});

/**
 * Machines the current user may launch an auto session on, with their live
 * state, presets, and `myLaunchRefusal` for that machine's organisation.
 * Anheart admin: every machine. Inside the caller's organisation only: every
 * machine for its admin, the ones they manage for a gestionnaire, the ones
 * they hold the launch right for for a user.
 */
export const listLaunchableMachines = query({
  args: {},
  returns: v.array(
    v.object({
      _id: v.id("machines"),
      name: v.string(),
      location: v.optional(v.string()),
      status: v.string(),
      // Server-dated, with the server's clock in this answer: the dashboard
      // judges the age of the signal and of `live` on them, never on the
      // clock of the computer it runs on.
      lastHeartbeat: v.number(),
      serverNow: v.number(),
      programsEnabled: v.boolean(),
      medicalParametersVersion: v.optional(v.union(v.string(), v.null())),
      medicalParametersStatus: v.union(
        v.literal("unknown"),
        v.literal("unsigned"),
        v.literal("no_reference"),
        v.literal("current"),
        v.literal("obsolete"),
        v.literal("ahead"),
      ),
      medicalParametersReferenceVersion: v.union(v.string(), v.null()),
      live: v.union(liveStateValidator, v.null()),
      profiles: v.array(profileValidator),
      myHrMax: v.union(v.number(), v.null()),
      myFitnessValidUntil: v.union(v.number(), v.null()),
      myLaunchRefusal: v.union(
        v.literal("rider_not_fit"),
        v.literal("fitness_expired"),
        v.literal("consent_missing"),
        v.null(),
      ),
    }),
  ),
  handler: async (ctx) => {
    const me = await getCurrentUserOrThrow(ctx);
    const medical = await currentMedicalParameters(ctx);
    let machineIds: Id<"machines">[];
    if (me.role === "admin") {
      machineIds = (await ctx.db.query("machines").collect()).map((m) => m._id);
    } else if (me.role === "org_admin") {
      machineIds = (
        await ctx.db
          .query("machines")
          .withIndex("by_organization", (q) =>
            q.eq("organizationId", me.organizationId),
          )
          .collect()
      ).map((m) => m._id);
    } else if (me.role === "gestionnaire") {
      machineIds = (
        await ctx.db
          .query("machine_gestionnaires")
          .withIndex("by_gestionnaire", (q) => q.eq("gestionnaireId", me._id))
          .collect()
      ).map((r) => r.machineId);
    } else {
      machineIds = (
        await ctx.db
          .query("machine_user_permissions")
          .withIndex("by_user", (q) => q.eq("userId", me._id))
          .collect()
      ).map((r) => r.machineId);
    }
    const now = Date.now();
    const result = [];
    for (const id of machineIds) {
      const machine = await ctx.db.get(id);
      if (!machine || machine.isDeleted) continue;
      const organizationId = machine.organizationId;
      if (organizationId === undefined || !inScope(me, organizationId))
        continue;
      const fitness = await riderFitness(ctx, me._id, organizationId, now);
      result.push({
        _id: machine._id,
        name: machine.name,
        location: machine.location,
        status: machine.status,
        lastHeartbeat: machine.lastHeartbeat,
        serverNow: now,
        programsEnabled: machine.programsEnabled ?? false,
        medicalParametersVersion: machine.medicalParametersVersion,
        medicalParametersStatus: medicalParametersStatus(
          machine.medicalParametersVersion,
          medical?.version ?? null,
        ),
        medicalParametersReferenceVersion: medical?.version ?? null,
        live:
          machine.live && now - machine.live.updatedAt < LIVE_FRESH_MS
            ? await authorizedMachineLive(ctx, me, machine)
            : null,
        profiles: await profilesFor(ctx, id),
        myHrMax: effectiveHrMax(me, now, medical?.hrMaxFormula ?? null),
        myFitnessValidUntil: fitness.fitnessValidUntil,
        myLaunchRefusal: await riderLaunchRefusal(
          ctx,
          me._id,
          organizationId,
          now,
        ),
      });
    }
    return result;
  },
});

// ---------------------------------------------------------------------------
// Launch and stop
// ---------------------------------------------------------------------------

/**
 * Whether the machine started the session and the server has not received
 * its end: `active`, or `interrupted` (no news of it for a while; it may
 * still be running).
 */
function startedNotEnded(status: Doc<"sessions">["status"]): boolean {
  return status === "active" || status === "interrupted";
}

// ---------------------------------------------------------------------------
// A launch waits, then is checked again when the machine arms it (ANH-144)
// ---------------------------------------------------------------------------

/** How long a launch waits for its machine, unless the deployment says otherwise. */
export const DEFAULT_PENDING_SESSION_TTL_S = 300;
/**
 * The shortest and the longest wait `PENDING_SESSION_TTL_S` may set. The
 * shortest leaves a launch offered for `POLL_MARGIN_S` at least.
 */
export const PENDING_SESSION_TTL_BOUNDS_S = { min: 90, max: 600 } as const;

/**
 * How long before its expiry a launch is no longer offered to its machine.
 * A console of today arms a launch as soon as it reads it, and confirms the
 * start afterwards: one read just before the expiry would start, then be
 * refused at its confirmation and stopped at once. The confirmation itself
 * is accepted until the expiry.
 */
export const POLL_MARGIN_S = 45;

/**
 * How long a launch from the dashboard may wait for its machine to arm it, in
 * ms: the deployment's `PENDING_SESSION_TTL_S` (whole seconds, within
 * `PENDING_SESSION_TTL_BOUNDS_S`), else 300 s. A value that is not one is not
 * read, and the default applies.
 */
export function pendingSessionTtlMs(): number {
  const raw = (process.env.PENDING_SESSION_TTL_S ?? "").trim();
  const seconds = Number(raw);
  const { min, max } = PENDING_SESSION_TTL_BOUNDS_S;
  return /^\d+$/.test(raw) && seconds >= min && seconds <= max
    ? seconds * 1000
    : DEFAULT_PENDING_SESSION_TTL_S * 1000;
}

/** Written as `endReason` on a launch that waited too long. */
export const EXPIRED_REASON = "expired before the machine armed it";

/**
 * The `endCode` of a session that ended before its start and is no arming
 * refusal (ANH-102): cancelled from the site while it waited
 * (`requestStop`), or refused by its machine while it still waited, whose
 * reason starts with {@link MACHINE_REFUSAL_PREFIX} (`endTrainingSession`).
 * Never answered to a machine. Rows written before them carry none, and are
 * known by that reason alone (`endedBeforeStart`), as is a refusal that
 * reached a session the server already held started.
 */
export const CANCELLED_BEFORE_START = "cancelled_before_start";
export const REFUSED_BY_MACHINE = "refused_by_machine";

/** How the machine begins the reason of a launch it refused before arming it
 * (`raspberry-pi/src/cloud_sync.py`, docs/convex.md). */
export const MACHINE_REFUSAL_PREFIX = "refusee par la machine : ";

/** Who cancelled a launch that waited: the `endReason` of `requestStop`. */
export const CANCELLED_REASON_PREFIX = "Cancelled before start by";

/**
 * Why a launch is refused when its machine arms it: each one a stable code
 * of the machine API (contracts/machine-api.json, `arming_refusals`) and of
 * the dashboard's table (convex/lib/errors.ts, which the site translates),
 * stored on the failed session as `endCode`, with the sentence stored as its
 * `endReason`. In the order they are checked.
 */
export const ARMING_REFUSALS = {
  expired_before_start: EXPIRED_REASON,
  machine_deleted_before_start: "machine deleted before it armed the launch",
  organization_changed_before_start:
    "the machine left the session's organisation before it armed the launch",
  right_revoked_before_start:
    "launch right withdrawn before the machine armed it",
  rider_not_fit: "the rider no longer has a valid, approved fitness assessment",
  fitness_expired: "the rider's fitness assessment expired before arming",
  consent_missing: "the rider no longer has active consent for the current text",
  age_refused_before_start: "the rider's age no longer allows an auto session",
  hr_max_changed_before_start:
    "the rider's max heart rate changed before the machine armed the launch",
  rider_busy:
    "the rider was already in another session when the machine armed the launch",
  // Bench launches only (ANH-250): they have no rider to hold.
  machine_busy:
    "another open session held the machine when it armed the bench launch",
  // Auto launches only (ANH-145, contract 1.10), checked after the
  // organisation: a bench launch puts nobody on board.
  incident_open:
    "a high-severity incident of the machine was open when it armed the launch",
  // Auto launches only (ANH-149, contract 1.16), checked after the incidents:
  // a drive fault the console cannot reset waits for its intervention.
  drive_intervention_required:
    "a drive fault of the machine was waiting for its intervention in the logbook when it armed the launch",
  // Auto launches only (contract 1.12), checked last and by the start alone:
  // the machine says what it holds when it confirms (`programmeChanged`).
  programme_changed:
    "the machine's programmes were no longer those the launch was made from, or could not be checked",
} as const satisfies Partial<
  Record<Extract<MachineErrorCode, DashboardErrorCode>, string>
>;

export type ArmingRefusalCode = keyof typeof ARMING_REFUSALS;

export const ARMING_REFUSAL_CODES = Object.keys(
  ARMING_REFUSALS,
) as ArmingRefusalCode[];

function isArmingRefusalCode(code: unknown): code is ArmingRefusalCode {
  return ARMING_REFUSAL_CODES.some((known) => known === code);
}

const armingRefusalCode = v.union(
  ...ARMING_REFUSAL_CODES.map((code) => v.literal(code)),
);

type ArmingRefusal = { code: ArmingRefusalCode; message: string };

function refusalFor(code: ArmingRefusalCode): ArmingRefusal {
  return { code, message: ARMING_REFUSALS[code] };
}

/**
 * Whether an auto launch must not be armed on the programmes its machine
 * holds now (contract 1.12): `held` is the digest the machine sends with its
 * start, the launch's the one of the list it was made from. Refused: another
 * list; a launch made while the machine sent no digest, confirmed by one that
 * sends one (its programme cannot be checked); a launch made from a list,
 * confirmed by a console that sends none. A launch and a start that both have
 * none are an older console's, armed as before. A bench launch carries no
 * programme.
 */
export function programmeChanged(
  launch: Doc<"sessions">,
  held: string | undefined,
): boolean {
  if (isBenchLaunch(launch)) return false;
  return launch.profilesDigest !== held;
}

/** A launch the machine has not armed `pendingSessionTtlMs` after it was made. */
export function expired(session: Doc<"sessions">, now: number): boolean {
  // While pending, `startedAt` is the date of the launch, on the server's clock.
  return now - session.startedAt > pendingSessionTtlMs();
}

/** A launch that will expire within `POLL_MARGIN_S`: no longer offered. */
function expiresSoon(session: Doc<"sessions">, now: number): boolean {
  return now - session.startedAt > pendingSessionTtlMs() - POLL_MARGIN_S * 1000;
}

/**
 * How long after its start and its programme's duration a working console may
 * still be busy with an auto session (ANH-233), on the console's shipped
 * files. It arms at most `REPEATED_START_WINDOW_MS` (90 s) after the start
 * the server dated; its rule `session_overrun` ends a programme still running
 * 30 s past its duration; that ending's descent takes at most 188 s, from the
 * 1380 rpm nameplate on a programme's ramp (2 x 1380 / 15 rpm/s plus the
 * drive's 4 s), longer than the walk on the signed motion limits from there;
 * and the ending then runs the profile's whole recovery again (300 s), motor
 * stopped, the rider on board. 608 s, rounded up to the minute.
 * `contracts/hold-bound.json` holds this value, and
 * `raspberry-pi/tests/test_hold_bound.py` recomputes it from the console's
 * code and files.
 */
export const AUTO_RAMP_MARGIN_MS = 11 * 60_000;

/**
 * Whether an auto session is past its start, its duration and
 * `AUTO_RAMP_MARGIN_MS`: its console, if it still works, has stopped turning
 * and finished the recovery of a shipped profile. Nothing says so of a manual
 * session, nor of an auto one of unknown duration.
 */
function pastAutoHold(session: Doc<"sessions">, now: number): boolean {
  const duration = session.totalDurationS ?? 0;
  if (session.kind !== "auto" || !(duration > 0)) return false;
  // Never before the server heard of it: a local start may be the machine's own clock.
  const start = Math.max(session.startedAt, session._creationTime);
  return now > start + duration * 1000 + AUTO_RAMP_MARGIN_MS;
}

/**
 * Whether a training session may still hold its rider and its machine: a
 * launch waiting for its machine (and not expired), a session running, or one
 * interrupted while its machine has said nothing since: it may still be
 * running. An interrupted session whose machine has been heard since is not
 * running there, since a heartbeat naming it would have made it active again.
 * An interrupted auto session past `pastAutoHold` holds nothing either,
 * whether or not its machine still exists (ANH-233). A manual one, or an auto
 * one of unknown duration, has no such bound: an open decision (EX-2).
 * A session of the retired recording mode (no `kind`) is history, and holds
 * no rider (see `machineHeld` for its machine).
 */
async function mayHold(
  ctx: QueryCtx | MutationCtx,
  session: Doc<"sessions">,
  now: number,
): Promise<boolean> {
  if (session.kind === undefined) return false;
  if (session.status === "pending") return !expired(session, now);
  if (session.status === "active") return true;
  if (session.status !== "interrupted") return false;
  if (pastAutoHold(session, now)) return false;
  const machine = await ctx.db.get(session.machineId);
  return (
    machine === null ||
    session.interruptedAt === undefined ||
    machine.lastHeartbeat <= session.interruptedAt
  );
}

const OPEN_STATUSES = ["pending", "active", "interrupted"] as const;

/** Whether the rider has a session, other than `except`, that may hold them, on any machine. */
async function riderHeld(
  ctx: QueryCtx | MutationCtx,
  riderId: Id<"users">,
  now: number,
  except?: Id<"sessions">,
): Promise<boolean> {
  for (const status of OPEN_STATUSES) {
    const sessions = await ctx.db
      .query("sessions")
      .withIndex("by_user_and_status", (q) =>
        q.eq("userId", riderId).eq("status", status),
      )
      .collect();
    for (const session of sessions) {
      if (session._id !== except && (await mayHold(ctx, session, now)))
        return true;
    }
  }
  return false;
}

/**
 * Whether the machine has a session, other than `except`, that may hold it
 * (`mayHold`). A pending session of the retired recording mode holds its
 * machine too, as any pending session always did, until it is cancelled or
 * the migration of ANH-135 fails it.
 */
async function machineHeld(
  ctx: QueryCtx | MutationCtx,
  machineId: Id<"machines">,
  now: number,
  except?: Id<"sessions">,
): Promise<boolean> {
  for (const status of OPEN_STATUSES) {
    const sessions = await ctx.db
      .query("sessions")
      .withIndex("by_machine_and_status", (q) =>
        q.eq("machineId", machineId).eq("status", status),
      )
      .collect();
    for (const session of sessions) {
      if (session._id === except) continue;
      const legacyWaiting =
        session.kind === undefined && session.status === "pending";
      if (legacyWaiting || (await mayHold(ctx, session, now))) return true;
    }
  }
  return false;
}

/**
 * The rider of a launch that could still be made now, or null. Whoever made
 * it could make it now, in the machine's organisation: by the role they hold
 * there, or as the Anheart admin (`rolesHeldNow`), under the rule of
 * `launchAutoSession` (`launcherRefusal`). And the rider still has an
 * account, and is still an active member of that organisation.
 */
async function riderStillAllowed(
  ctx: QueryCtx | MutationCtx,
  session: Doc<"sessions">,
  machine: Doc<"machines">,
): Promise<Doc<"users"> | null> {
  const { startedById, userId } = session;
  const organizationId = machine.organizationId;
  if (startedById === undefined || userId === undefined) return null;
  if (organizationId === undefined) return null;
  const rider = await ctx.db.get(userId);
  if (!rider || rider.clerkDeletedAt !== undefined) return null;
  if ((await organizationRoleOf(ctx, userId, organizationId)) === null)
    return null;
  for (const launcher of await rolesHeldNow(ctx, startedById, organizationId)) {
    if ((await launcherRefusal(ctx, launcher, userId, machine._id)) === null)
      return rider;
  }
  return null;
}

/**
 * Whether whoever made this bench launch could still make it now, in the
 * machine's organisation (`rolesHeldNow`, `benchLauncherRefusal`).
 */
async function benchLauncherStillAllowed(
  ctx: QueryCtx | MutationCtx,
  session: Doc<"sessions">,
  machine: Doc<"machines">,
): Promise<boolean> {
  const { startedById } = session;
  const organizationId = machine.organizationId;
  if (startedById === undefined || organizationId === undefined) return false;
  for (const launcher of await rolesHeldNow(ctx, startedById, organizationId)) {
    if ((await benchLauncherRefusal(ctx, launcher, machine._id)) === null)
      return true;
  }
  return false;
}

/**
 * Why a pending launch must not be armed now, or null when it may be. Checked
 * when the machine polls (an offer it would refuse is not made), when it
 * confirms the start (`markTrainingStarted`), and every minute for every
 * pending launch (`sweepPendingSessions`). In order:
 *
 * 1. the launch has waited no longer than `PENDING_SESSION_TTL_S`;
 * 2. the machine exists and is not deleted;
 * 3. it is still in the session's organisation;
 * 4. whoever made the launch could still make it, and the rider is still a
 *    member of that organisation (`riderStillAllowed`);
 * 5. the rider's latest assessment is fit and validated for the current
 *    questionnaire, has not expired, and consent for the current text is active;
 * 6. the rider's age is known and at least the current medical minimum;
 * 7. the rider's max heart rate is known and is the one the launch carried,
 *    which the machine fits the programme to: a changed value is refused,
 *    not re-checked, so the machine never runs on the old one;
 * 8. the rider is in no other session that may still hold them (`mayHold`).
 *
 * A bench launch (ANH-250) has no rider: after 3, whoever made it could still
 * make it (`benchLauncherRefusal`, else `right_revoked_before_start`), and no
 * other session may still hold its machine (`machine_busy`). Nothing of a
 * rider, a fitness, an age, a heart rate or the medical parameters is read,
 * nor the incidents. Any other launch, after 3, is refused while a high
 * incident of its machine is open or analysed (`incident_open`, ANH-145),
 * then while a drive fault of it waits for its intervention
 * (`drive_intervention_required`, ANH-149).
 */
async function armingRefusal(
  ctx: QueryCtx | MutationCtx,
  session: Doc<"sessions">,
  now: number,
): Promise<ArmingRefusal | null> {
  if (expired(session, now)) return refusalFor("expired_before_start");
  const machine = await ctx.db.get(session.machineId);
  if (!machine || machine.isDeleted)
    return refusalFor("machine_deleted_before_start");
  if (machine.organizationId !== session.organizationId)
    return refusalFor("organization_changed_before_start");
  if (session.organizationId === undefined)
    return refusalFor("right_revoked_before_start");
  if (isBenchLaunch(session)) {
    if (!(await benchLauncherStillAllowed(ctx, session, machine)))
      return refusalFor("right_revoked_before_start");
    if (await machineHeld(ctx, machine._id, now, session._id))
      return refusalFor("machine_busy");
    return null;
  }
  if ((await openHighIncidents(ctx, machine._id)) > 0)
    return refusalFor("incident_open");
  // ANH-149: a drive fault the console cannot reset, not resolved.
  if ((await driveInterventionsDue(ctx, machine._id)).length > 0)
    return refusalFor("drive_intervention_required");
  const rider = await riderStillAllowed(ctx, session, machine);
  if (rider === null) return refusalFor("right_revoked_before_start");
  const fitnessRefusal = await riderLaunchRefusal(
    ctx,
    rider._id,
    session.organizationId,
    now,
  );
  if (fitnessRefusal !== null) return refusalFor(fitnessRefusal);
  const medical = await currentMedicalParameters(ctx);
  if (medical === null) {
    // A launch left pending across deployment can reach this before registration.
    return refusalFor("age_refused_before_start");
  }
  const age = ageFrom(rider.birthYear, now);
  if (age === null || age < medical.minRiderAge)
    return refusalFor("age_refused_before_start");
  const hrMax = effectiveHrMax(rider, now, medical.hrMaxFormula);
  if (hrMax === null || hrMax !== session.subjectHrMax)
    return refusalFor("hr_max_changed_before_start");
  if (await riderHeld(ctx, rider._id, now, session._id))
    return refusalFor("rider_busy");
  return null;
}

/**
 * A launch the machine must not arm: failed, with its code, before it
 * started. A failed session the gestionnaires hear of (ANH-90): the alert is
 * only scheduled here (`scheduleAlert`), so that nothing it does can fail the
 * sweep, the start route or the launch that called this. It carries the
 * session's identifier and nothing of the rider; the page of the alerts
 * words the session's `endCode` for whoever may read the session.
 */
async function failBeforeStart(
  ctx: MutationCtx,
  session: Doc<"sessions">,
  refused: ArmingRefusal,
  now: number,
): Promise<void> {
  await ctx.db.patch(session._id, {
    status: "failed",
    endedAt: now,
    endReason: refused.message,
    endCode: refused.code,
  });
  await scheduleAlert(ctx, session.machineId, "session_failed", {
    sessionId: session._id,
  });
}

/**
 * Settle expired auto launches before registering a medical parameter version.
 * The registration invariant is that no pending launch can later be armed
 * against a version other than the one used when it was created: expired
 * launches become terminal in the same transaction, and the caller gets the
 * count of still-waiting launches and must refuse registration if it is not 0.
 * `kind` covers pending launches written before `origin` was added. A bench
 * launch (ANH-250) is left to the sweep: nothing of it depends on a version.
 */
export async function settlePendingLaunchesForRegistration(
  ctx: MutationCtx,
  now: number,
): Promise<number> {
  const pending = await ctx.db
    .query("sessions")
    .withIndex("by_status_and_started", (q) => q.eq("status", "pending"))
    .collect();
  let pendingCount = 0;
  for (const session of pending) {
    if (session.kind !== "auto") continue;
    if (expired(session, now)) {
      await failBeforeStart(
        ctx,
        session,
        refusalFor("expired_before_start"),
        now,
      );
    } else {
      pendingCount += 1;
    }
  }
  return pendingCount;
}

/**
 * Fail every launch from the dashboard that is still pending and that its
 * machine must no longer arm (`armingRefusal`): one that waited longer than
 * `PENDING_SESSION_TTL_S` (`endReason` "expired before the machine armed
 * it"), and one whose rights, rider or machine changed while it waited, a
 * bench launch (ANH-250) included. Run every minute (`convex/crons.ts`).
 * Returns how many it failed. Sessions of the retired recording mode (no
 * `kind`) are left as they are.
 */
export const sweepPendingSessions = internalMutation({
  args: {},
  returns: v.object({ failed: v.number() }),
  handler: async (ctx) => {
    const now = Date.now();
    const pending = await ctx.db
      .query("sessions")
      .withIndex("by_status_and_organization", (q) => q.eq("status", "pending"))
      .collect();
    let failed = 0;
    for (const session of pending) {
      if (!isRemoteLaunch(session)) continue;
      const refused = await armingRefusal(ctx, session, now);
      if (refused === null) continue;
      await failBeforeStart(ctx, session, refused, now);
      failed++;
    }
    return { failed };
  },
});

/**
 * Fail, as the sweep would, the launches of this rider (none for a bench
 * launch) and of this machine that have waited too long: they hold neither,
 * and would otherwise wait beside the new one until the sweep's next run.
 */
async function expireWaitingLaunches(
  ctx: MutationCtx,
  riderId: Id<"users"> | null,
  machineId: Id<"machines">,
  now: number,
): Promise<void> {
  const waiting = [
    ...(riderId === null
      ? []
      : await ctx.db
          .query("sessions")
          .withIndex("by_user_and_status", (q) =>
            q.eq("userId", riderId).eq("status", "pending"),
          )
          .collect()),
    ...(await ctx.db
      .query("sessions")
      .withIndex("by_machine_and_status", (q) =>
        q.eq("machineId", machineId).eq("status", "pending"),
      )
      .collect()),
  ];
  for (const session of waiting) {
    if (isRemoteLaunch(session) && expired(session, now)) {
      await failBeforeStart(
        ctx,
        session,
        refusalFor("expired_before_start"),
        now,
      );
    }
  }
}

/**
 * Queue an AUTO session for the machine to pick up. The only remote launch
 * with a rider (a bench session has none, `launchBenchSession`).
 *
 * A user launches for themselves only; an admin or a gestionnaire launches
 * for a rider they manage (or for themselves).
 * The rider must have a current, validated fit assessment and active consent;
 * launch refusals are `rider_not_fit`, `fitness_expired`, and `consent_missing`.
 *
 * One session at a time (ANH-144): refused with the stable code `rider_busy`
 * when the rider has a session that may still hold them on any machine, of
 * any organisation, and `machine_busy` when the machine has one (`mayHold`):
 * waiting for its machine, running, or interrupted on a machine silent since
 * (an auto one no longer once past `pastAutoHold`).
 * Neither refusal says where. A launch that has waited too long holds nobody:
 * it is failed on the way, as the sweep would have failed it.
 */
export const launchAutoSession = mutation({
  args: {
    machineId: v.id("machines"),
    profileId: v.string(),
    userId: v.optional(v.id("users")),
    totalDurationS: v.optional(v.number()),
    notes: v.optional(v.string()),
  },
  returns: v.id("sessions"),
  handler: async (ctx, args) => {
    await limitUser(ctx, "launchAutoSession");
    await limitUser(ctx);
    const me = await getCurrentUserOrThrow(ctx);
    const riderId = args.userId ?? me._id;

    const unauthorized = await launcherRefusal(
      ctx,
      me,
      riderId,
      args.machineId,
    );
    if (unauthorized !== null) throw refusal(unauthorized);

    const machine = await ctx.db.get(args.machineId);
    if (!machine || machine.isDeleted)
      throw refusal("machine_not_found");
    const organizationId = machine.organizationId;
    // The rider is an active member of the machine's organisation.
    if (
      organizationId === undefined ||
      (await organizationRoleOf(ctx, riderId, organizationId)) === null
    ) {
      throw refusal("rider_not_allowed");
    }
    const now = Date.now();
    const launchRefusal = await riderLaunchRefusal(
      ctx,
      riderId,
      organizationId,
      now,
    );
    if (launchRefusal !== null) throw refusal(launchRefusal);
    if (machine.status === "offline") throw refusal("machine_offline");
    // ANH-145: a high incident open or analysed closes programmed sessions.
    if ((await openHighIncidents(ctx, args.machineId)) > 0)
      throw refusal("incident_open");
    // ANH-149: a drive fault the console cannot reset keeps programmed sessions
    // closed until its incident is closed and an intervention names it.
    if ((await driveInterventionsDue(ctx, args.machineId)).length > 0)
      throw refusal("drive_intervention_required");
    const medical = await currentMedicalParameters(ctx);
    if (medical === null) throw refusal("medical_parameters_unavailable");
    if (machine.medicalParametersVersion === null) {
      throw refusal("medical_parameters_unsigned");
    }
    if (!machine.programsEnabled) {
      throw refusal("programs_disabled");
    }
    // ANH-235: programmes enabled, and no readable version announced (an
    // absent or malformed `medical_parameters_version` is stored as none):
    // the server no longer leaves the medical gate to the console alone.
    if (machine.medicalParametersVersion === undefined) {
      throw refusal("medical_parameters_unannounced");
    }
    await expireWaitingLaunches(ctx, riderId, args.machineId, now);
    if (
      machine.status === "in_session" ||
      (await machineHeld(ctx, args.machineId, now))
    ) {
      throw refusal("machine_busy");
    }
    if (await riderHeld(ctx, riderId, now)) {
      throw refusal("rider_busy");
    }

    const profile = await ctx.db
      .query("machine_profiles")
      .withIndex("by_machine_and_profile", (q) =>
        q.eq("machineId", args.machineId).eq("profileId", args.profileId),
      )
      .unique();
    if (!profile) throw refusal("programme_not_on_machine");

    const rider = await ctx.db.get(riderId);
    if (!rider) throw refusal("user_not_found");
    // Both helpers give null for a value on record that is not a finite whole
    // number: what is compared below, and copied to the session, always is one.
    const hrMax = effectiveHrMax(rider, now, medical.hrMaxFormula);
    if (hrMax === null) {
      throw refusal("rider_hr_max_missing");
    }
    const unsafe = zoneRefusal(profile, hrMax, medical.zoneCeilingFraction);
    if (unsafe) throw refusal(unsafe);
    const age = ageFrom(rider.birthYear, now);
    if (age === null) {
      throw refusal("rider_birth_year_missing");
    }
    if (age < medical.minRiderAge) {
      throw refusal("rider_too_young");
    }

    if (args.totalDurationS !== undefined) {
      if (!Number.isFinite(args.totalDurationS) || args.totalDurationS <= 0) {
        throw refusal("invalid_duration");
      }
      // A launch only shortens a validated programme (ANH-137 EX-5): the
      // machine's hold would absorb any longer total.
      if (args.totalDurationS > profile.totalDurationS) {
        throw refusal("duration_above_programme");
      }
    }

    const sessionId = await ctx.db.insert("sessions", {
      organizationId: machine.organizationId,
      machineId: args.machineId,
      userId: riderId,
      startedById: me._id,
      status: "pending",
      startedAt: now,
      channels: ["ECG"],
      notes: args.notes,
      kind: "auto",
      origin: "remote",
      profileId: profile.profileId,
      profileName: profile.name,
      zoneLowBpm: profile.zoneLowBpm,
      zoneHighBpm: profile.zoneHighBpm,
      totalDurationS: args.totalDurationS ?? profile.totalDurationS,
      subjectHrMax: hrMax,
      subjectAge: age,
      subjectLabel: fullName(rider),
      operatorName: fullName(me),
      // The list this programme was read from (contract 1.12): the machine
      // refuses to arm the launch on another one (`programme_changed`).
      profilesDigest: machine.profilesDigest,
    });
    await audit(ctx, {
      actor: userActor(me),
      source: "site",
      organizationId: machine.organizationId,
      action: "session.launched",
      targetId: sessionId,
      details: { machineId: args.machineId, userId: riderId },
    });
    return sessionId;
  },
});

/**
 * The heaviest ballast a bench launch may declare, in kg (ANH-250). A bound on
 * what is typed, not a rated load of the arm: the first trials carry a sandbag
 * of about 80 kg, and 200 refuses a slipped digit (800 for 80). Nothing on the
 * machine reads the mass: it is kept with the session and its record.
 */
export const MAX_BALLAST_KG = 200;

/** The longest note a bench launch carries, in characters (ANH-250). */
export const MAX_LAUNCH_NOTES = 500;

/**
 * Queue a bench session for the machine to pick up (ANH-250): manual, capsule
 * ballasted, nobody on board, no rider. The speed is set at the console, never
 * from here; the console arms it only after its operator's physical
 * confirmation and the attestation "capsule lestée, aucune personne à bord,
 * personne dans le rayon du bras" (`contracts/machine-api.json`,
 * `bench_launch`).
 *
 * An admin or a gestionnaire who reaches the machine launches it
 * (`benchLauncherRefusal`); a patient is refused `bench_launch_staff_only`.
 * Refused too: a machine deleted or of no organisation (`machine_not_found`),
 * a mass that is not a number of kg in (0, `MAX_BALLAST_KG`]
 * (`invalid_ballast_mass`), notes over `MAX_LAUNCH_NOTES` (`notes_too_long`),
 * a machine offline (`machine_offline`), one whose last heartbeat announced
 * no contract of 1.9 or later (`machine_contract_too_old`: an older console
 * must never be offered it), and a machine that a session may still hold
 * (`machine_busy`). Neither the medical parameters nor the programmes are
 * read: nothing of them applies to nobody on board. Checked again when the
 * machine arms it (`armingRefusal`).
 */
export const launchBenchSession = mutation({
  args: {
    machineId: v.id("machines"),
    ballastKg: v.optional(v.number()),
    notes: v.optional(v.string()),
  },
  returns: v.id("sessions"),
  handler: async (ctx, args) => {
    // The bucket of every remote launch of the account, then its writes.
    await limitUser(ctx, "launchAutoSession");
    await limitUser(ctx);
    const me = await getCurrentUserOrThrow(ctx);
    const unauthorized = await benchLauncherRefusal(ctx, me, args.machineId);
    if (unauthorized !== null) throw refusal(unauthorized);
    const machine = await ctx.db.get(args.machineId);
    if (!machine || machine.isDeleted || machine.organizationId === undefined)
      throw refusal("machine_not_found");
    const massKg = args.ballastKg ?? null;
    if (
      massKg !== null &&
      !(Number.isFinite(massKg) && massKg > 0 && massKg <= MAX_BALLAST_KG)
    ) {
      throw refusal("invalid_ballast_mass");
    }
    const notes = args.notes?.trim() || undefined;
    if (notes !== undefined && notes.length > MAX_LAUNCH_NOTES)
      throw refusal("notes_too_long");
    if (machine.status === "offline") throw refusal("machine_offline");
    if (!contractAtLeast(machine.contractVersion, BENCH_LAUNCH_SINCE))
      throw refusal("machine_contract_too_old");
    const now = Date.now();
    await expireWaitingLaunches(ctx, null, args.machineId, now);
    if (
      machine.status === "in_session" ||
      (await machineHeld(ctx, args.machineId, now))
    ) {
      throw refusal("machine_busy");
    }
    const sessionId = await ctx.db.insert("sessions", {
      organizationId: machine.organizationId,
      machineId: args.machineId,
      startedById: me._id,
      status: "pending",
      startedAt: now,
      channels: ["ECG"],
      notes,
      kind: "manual",
      origin: "remote",
      operatorName: fullName(me),
      ballast: { massKg },
    });
    await audit(ctx, {
      actor: userActor(me),
      source: "site",
      organizationId: machine.organizationId,
      action: "session.bench_launched",
      targetId: sessionId,
      details: { machineId: args.machineId },
    });
    return sessionId;
  },
});

/**
 * Ask a training session to stop. Pending: cancelled here. Active: the Pi is
 * asked to stop, and ramps down on the commissioned ramp; the session becomes
 * completed when the Pi reports the end, not before - the arm is still
 * turning until then. Interrupted: the same request, which the machine reads
 * if it comes back with the session still running.
 */
export const requestStop = mutation({
  args: { sessionId: v.id("sessions") },
  returns: v.null(),
  handler: async (ctx, args) => {
    // Never rate limited (ANH-166): refusing a stop is never the safe side.
    const me = await getCurrentUserOrThrow(ctx);
    // A session of another organisation is a session that does not exist.
    const session = await ctx.db.get(args.sessionId);
    if (
      !session ||
      (session.userId !== me._id && !inScope(me, session.organizationId))
    )
      throw refusal("session_not_found");
    if (
      session.userId !== me._id &&
      !(await canAccessSession(ctx, session, me))
    ) {
      throw refusal("session_not_managed");
    }
    const now = Date.now();
    if (session.status === "pending") {
      await ctx.db.patch(args.sessionId, {
        status: "failed",
        endedAt: now,
        endReason: `${CANCELLED_REASON_PREFIX} ${fullName(me)}`,
        endCode: CANCELLED_BEFORE_START,
      });
      await audit(ctx, {
        actor: userActor(me),
        source: "site",
        organizationId: session.organizationId,
        action: "session.cancelled",
        targetId: args.sessionId,
      });
      return null;
    }
    if (!startedNotEnded(session.status)) return null;
    if (session.stopRequestedAt === undefined) {
      await ctx.db.patch(args.sessionId, { stopRequestedAt: now });
      await audit(ctx, {
        actor: userActor(me),
        source: "site",
        organizationId: session.organizationId,
        action: "session.stop_requested",
        targetId: args.sessionId,
      });
    }
    return null;
  },
});

/** The motor's nameplate: the highest speed the site may ask of a bench session. */
export const MAX_BENCH_TARGET_MOTOR_RPM = 1380;

/** Since which contract a console reads `benchTarget` in the status answer. */
export const BENCH_TARGET_SINCE = "1.19";

/**
 * Set the speed of a bench session launched from the site, while its machine
 * runs it (contract 1.19). Who may launch a bench session on the machine may
 * set its speed. The console reads the request with the stop request, every
 * few seconds, and hands it to its own loop as a manual target: its ceiling,
 * its motion limits and every safety rule apply to it as to a target typed at
 * the console, and the console's own target remains possible. A request is
 * applied once: `seq` grows with each.
 *
 * Nobody is on board a bench session, and the stop stays where it was
 * (`requestStop`, the console's STOP and E-STOP).
 */
export const setBenchTarget = mutation({
  args: { sessionId: v.id("sessions"), motorRpm: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await limitUser(ctx);
    const me = await getCurrentUserOrThrow(ctx);
    // A session of another organisation is a session that does not exist.
    const session = await ctx.db.get(args.sessionId);
    if (!session || !inScope(me, session.organizationId))
      throw refusal("session_not_found");
    const unauthorized = await benchLauncherRefusal(ctx, me, session.machineId);
    if (unauthorized !== null) throw refusal(unauthorized);
    if (!isBenchLaunch(session) || session.status !== "active")
      throw refusal("bench_target_not_running");
    if (
      !(
        Number.isInteger(args.motorRpm) &&
        args.motorRpm >= 0 &&
        args.motorRpm <= MAX_BENCH_TARGET_MOTOR_RPM
      )
    ) {
      throw refusal("invalid_bench_target");
    }
    const machine = await ctx.db.get(session.machineId);
    if (!contractAtLeast(machine?.contractVersion, BENCH_TARGET_SINCE))
      throw refusal("machine_contract_too_old_for_target");
    const now = Date.now();
    await ctx.db.patch(args.sessionId, {
      benchTarget: {
        motorRpm: args.motorRpm,
        seq: (session.benchTarget?.seq ?? 0) + 1,
        at: now,
        by: me._id,
      },
    });
    await audit(ctx, {
      actor: userActor(me),
      source: "site",
      organizationId: session.organizationId,
      action: "session.bench_target_set",
      targetId: args.sessionId,
    });
    return null;
  },
});

// ---------------------------------------------------------------------------
// Live view
// ---------------------------------------------------------------------------

export const getMachineLive = query({
  args: { machineId: v.id("machines") },
  returns: v.union(
    v.object({
      status: v.string(),
      programsEnabled: v.boolean(),
      medicalParametersVersion: v.optional(v.union(v.string(), v.null())),
      medicalParametersStatus: v.union(
        v.literal("unknown"),
        v.literal("unsigned"),
        v.literal("no_reference"),
        v.literal("current"),
        v.literal("obsolete"),
        v.literal("ahead"),
      ),
      medicalParametersReferenceVersion: v.union(v.string(), v.null()),
      // What the machine made of the signed catalogue (ANH-138); absent
      // before a console of contract 1.11 said it.
      programmeCatalog: v.optional(machineCatalogValidator),
      live: v.union(liveStateValidator, v.null()),
      stale: v.boolean(),
      // The server's clock in this answer (see listLaunchableMachines).
      serverNow: v.number(),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const me = await getCurrentUserOrThrow(ctx);
    if (!(await canSeeMachineTraining(ctx, me, args.machineId))) return null;
    const machine = await ctx.db.get(args.machineId);
    if (!machine) return null;
    const live = await authorizedMachineLive(ctx, me, machine);
    const now = Date.now();
    const medical = await currentMedicalParameters(ctx);
    return {
      status: machine.status,
      programsEnabled: machine.programsEnabled ?? false,
      programmeCatalog: machine.programmeCatalog,
      medicalParametersVersion: machine.medicalParametersVersion,
      medicalParametersStatus: medicalParametersStatus(
        machine.medicalParametersVersion,
        medical?.version ?? null,
      ),
      medicalParametersReferenceVersion: medical?.version ?? null,
      live,
      stale: live === null || now - live.updatedAt > LIVE_FRESH_MS,
      serverNow: now,
    };
  },
});

// ---------------------------------------------------------------------------
// Two clocks: the machine's and the server's
// ---------------------------------------------------------------------------

/**
 * No session started before this date: an age that would place a start
 * earlier is not an age, and is not read.
 */
export const EARLIEST_SESSION_START_MS = Date.UTC(2024, 0, 1);

/**
 * How far outside its session a point or an event may be dated and still be
 * stored: one minute before the start the machine dated, one minute after the
 * end.
 */
export const SESSION_WINDOW_MARGIN_MS = 60_000;

/**
 * When a session started, on the server's clock, for a machine that says how
 * long ago it started it (`ageMs`, counted on its monotonic clock): that long
 * before now. The date its wall clock wrote is not read at all.
 *
 * Null when the machine says no age, or one that cannot be: a negative one, or
 * one that would place the start before `notBefore`. The session is then
 * dated as it always was, and has no machine axis (see `machineAxis`).
 */
function startFromAge(
  now: number,
  ageMs: number | undefined,
  notBefore: number,
): number | null {
  if (ageMs === undefined || ageMs < 0) return null;
  const start = now - ageMs;
  return start >= notBefore ? start : null;
}

/**
 * The machine's own time axis for a session: the start as the machine dated
 * it, and what must be added to a date of that axis to place it on the
 * server's clock (`shift`).
 *
 * A session has one only if its machine said how long ago it started it, when
 * it registered it or confirmed its start: `machineStartedAt` is written then,
 * and at no other time. Such a machine dates every point, every event and the
 * end as that start plus the time elapsed, so one shift places them all on
 * the server's clock, where `startedAt` and `endedAt` are.
 *
 * Null for every other session (a console that does not say its age, and
 * every session stored before this rule): nothing is shifted and nothing is
 * bounded, its dates are stored and served as the machine wrote them.
 */
function machineAxis(
  session: Doc<"sessions">,
): { start: number; shift: number } | null {
  const start = session.machineStartedAt;
  return start === undefined
    ? null
    : { start, shift: session.startedAt - start };
}

/**
 * The dates, on the machine's axis, a point or an event of this session may
 * carry: from one minute before the start the machine dated to one minute
 * after the end; no upper bound while the session has not ended. The server's
 * own clock is not compared with any of them.
 *
 * No bound at all for a session without a machine axis: its machine dates
 * each point by reading its wall clock, which may be corrected, forwards or
 * backwards, in the middle of the session. Bounding those dates would refuse
 * what was measured.
 */
function sessionWindow(session: Doc<"sessions">): {
  from: number | null;
  to: number | null;
} {
  const axis = machineAxis(session);
  if (axis === null) return { from: null, to: null };
  return {
    from: axis.start - SESSION_WINDOW_MARGIN_MS,
    to:
      session.endedAt === undefined
        ? null
        : session.endedAt - axis.shift + SESSION_WINDOW_MARGIN_MS,
  };
}

function inWindow(
  window: { from: number | null; to: number | null },
  t: number,
): boolean {
  return (
    (window.from === null || t >= window.from) &&
    (window.to === null || t <= window.to)
  );
}

const telemetryPoint = v.object({
  t: v.number(),
  elapsedS: v.number(),
  phase: v.string(),
  bpm: v.optional(v.number()),
  motorRpm: v.number(),
  outputRpm: v.number(),
  setpointMotorRpm: v.number(),
  gLoad: v.number(),
  safetyAction: v.string(),
});

/**
 * Telemetry for a session, oldest first; `sinceT` for incremental reads.
 *
 * `t` is served on the server's clock (see `machineAxis`), and `sinceT` is
 * read on that same clock: a machine whose clock is wrong draws the same
 * curve, at the same dates, as one on time.
 */
export const getSessionTelemetry = query({
  args: {
    sessionId: v.id("sessions"),
    sinceT: v.optional(v.number()),
    limit: v.optional(v.number()),
  },
  returns: v.array(telemetryPoint),
  handler: async (ctx, args) => {
    const me = await getCurrentUserOrThrow(ctx);
    const session = await ctx.db.get(args.sessionId);
    if (!session) return [];
    if (!(await canAccessSession(ctx, session, me))) return [];
    const limit = Math.min(Math.max(args.limit ?? 3600, 1), 7200);
    const shift = machineAxis(session)?.shift ?? 0;
    const sinceT = args.sinceT;
    const rows = await ctx.db
      .query("training_telemetry")
      .withIndex("by_session_and_t", (q) =>
        sinceT === undefined
          ? q.eq("sessionId", args.sessionId)
          : q.eq("sessionId", args.sessionId).gt("t", sinceT - shift),
      )
      .order("desc")
      .take(limit);
    return rows.reverse().map((r) => ({
      t: r.t + shift,
      elapsedS: r.elapsedS,
      phase: r.phase,
      bpm: r.bpm,
      motorRpm: r.motorRpm,
      outputRpm: r.outputRpm,
      setpointMotorRpm: r.setpointMotorRpm,
      gLoad: r.gLoad,
      safetyAction: r.safetyAction,
    }));
  },
});

/**
 * The last sign of life of an active session: two dates of one telemetry
 * point, the one with the greatest `t`, which is the point the dashboard
 * shows as the session's current values.
 *
 * - `lastSignalAt`: when the server received it (the date the server gave the
 *   row, not the `t` the machine wrote in it). While no point has arrived, the
 *   start of the session as the server dated it: a session the machine
 *   registered itself carries the machine's own start date, so the server's
 *   date for it is the creation of its row.
 * - `lastMeasuredAt`: when it was measured: its `t`, placed on the server's
 *   clock (see `machineAxis`). A point received this instant may have been
 *   measured long ago: the machine sends again, oldest first, what it recorded
 *   during a link loss or before a restart. Null while no point has arrived.
 *
 * Both are null for a session that is not active.
 */
async function lastSignal(
  ctx: QueryCtx,
  session: Doc<"sessions">,
): Promise<{ lastSignalAt: number | null; lastMeasuredAt: number | null }> {
  if (session.status !== "active") {
    return { lastSignalAt: null, lastMeasuredAt: null };
  }
  const latest = await ctx.db
    .query("training_telemetry")
    .withIndex("by_session_and_t", (q) => q.eq("sessionId", session._id))
    .order("desc")
    .first();
  if (latest) {
    return {
      lastSignalAt: Math.floor(latest._creationTime),
      lastMeasuredAt: latest.t + (machineAxis(session)?.shift ?? 0),
    };
  }
  return {
    lastSignalAt:
      session.origin === "local"
        ? Math.floor(session._creationTime)
        : session.startedAt,
    lastMeasuredAt: null,
  };
}

/** The training fields of one session, for the live and detail pages. */
export const getTrainingSession = query({
  args: { sessionId: v.id("sessions") },
  returns: v.union(
    v.object({
      _id: v.id("sessions"),
      machineId: v.id("machines"),
      machineName: v.string(),
      status: v.string(),
      kind: v.string(),
      origin: v.optional(v.string()),
      profileId: v.optional(v.string()),
      profileName: v.optional(v.string()),
      zoneLowBpm: v.optional(v.number()),
      zoneHighBpm: v.optional(v.number()),
      totalDurationS: v.optional(v.number()),
      subjectHrMax: v.optional(v.number()),
      subjectLabel: v.optional(v.string()),
      operatorName: v.optional(v.string()),
      startedAt: v.number(),
      // The last sign of life of an active session (see `lastSignal`): when
      // the server received its latest point, when the machine says it
      // measured it, and the server's clock in this answer. The dashboard
      // shows a value as current only if both dates are recent on that clock.
      lastSignalAt: v.union(v.number(), v.null()),
      lastMeasuredAt: v.union(v.number(), v.null()),
      serverNow: v.number(),
      endedAt: v.optional(v.number()),
      stopRequestedAt: v.optional(v.number()),
      endReason: v.optional(v.string()),
      // The stable code of a launch refused before its machine armed it
      // (`ARMING_REFUSALS`): the site words it. Absent otherwise.
      endCode: v.optional(v.string()),
      // When the server marked it interrupted (end unknown): only while it is.
      interruptedAt: v.optional(v.number()),
      // A bench session launched from the dashboard (ANH-250): the declared mass.
      ballast: v.optional(v.object({ massKg: v.union(v.number(), v.null()) })),
      canStop: v.boolean(),
      // Present while the viewer may set its speed (`setBenchTarget`, contract
      // 1.19): the last speed asked from the site, in motor rpm; null: none yet.
      benchSpeed: v.optional(
        v.object({ motorRpm: v.union(v.number(), v.null()) }),
      ),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const me = await getCurrentUserOrThrow(ctx);
    const s = await ctx.db.get(args.sessionId);
    if (!s) return null;
    // Whoever may read the session may stop it: its rider, or whoever can
    // access its machine, in the session's organisation.
    if (!(await canAccessSession(ctx, s, me))) return null;
    const machine = await ctx.db.get(s.machineId);
    return {
      _id: s._id,
      machineId: s.machineId,
      machineName: machine?.name ?? "-",
      status: s.status,
      kind: s.kind ?? "recording",
      origin: s.origin,
      profileId: s.profileId,
      profileName: s.profileName,
      zoneLowBpm: s.zoneLowBpm,
      zoneHighBpm: s.zoneHighBpm,
      totalDurationS: s.totalDurationS,
      subjectHrMax: s.subjectHrMax,
      subjectLabel: s.subjectLabel,
      // The console operator's account, named here (ANH-152); an older session
      // keeps the name typed at its console.
      operatorName: await operatorNameOf(ctx, s),
      startedAt: s.startedAt,
      ...(await lastSignal(ctx, s)),
      serverNow: Date.now(),
      endedAt: s.endedAt,
      stopRequestedAt: s.stopRequestedAt,
      endReason: s.endReason,
      endCode: s.endCode,
      interruptedAt: s.interruptedAt,
      ballast: s.ballast,
      canStop: s.status === "pending" || startedNotEnded(s.status),
      ...(isBenchLaunch(s) &&
      s.status === "active" &&
      contractAtLeast(machine?.contractVersion, BENCH_TARGET_SINCE) &&
      (await benchLauncherRefusal(ctx, me, s.machineId)) === null
        ? { benchSpeed: { motorRpm: s.benchTarget?.motorRpm ?? null } }
        : {}),
    };
  },
});

// ---------------------------------------------------------------------------
// Internal: what the Pi's HTTP routes call
// ---------------------------------------------------------------------------

/**
 * The session a machine names in its live state, when it is one of its own
 * sessions; undefined otherwise.
 */
async function ownSession(
  ctx: MutationCtx,
  machineId: Id<"machines">,
  named: string | undefined,
): Promise<Id<"sessions"> | undefined> {
  const sessionId =
    named === undefined ? null : ctx.db.normalizeId("sessions", named);
  if (sessionId === null) return undefined;
  const session = await ctx.db.get(sessionId);
  return session?.machineId === machineId ? sessionId : undefined;
}

/**
 * The live state a heartbeat carries. A drive that is in fault in this state
 * and was not in the previous one is an alert (`drive_fault`, ANH-90): the
 * console of this repository sends one every 10 s, in a session or not.
 */
export const updateLive = internalMutation({
  args: {
    machineId: v.id("machines"),
    live: liveStateValidator,
    programsEnabled: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const machine = await ctx.db.get(args.machineId);
    if (!machine) throw machineError("machine_not_found", "Machine not found");
    const patch: Partial<Doc<"machines">> = { live: args.live };
    if (args.programsEnabled !== undefined)
      patch.programsEnabled = args.programsEnabled;
    await ctx.db.patch(args.machineId, patch);
    if (
      args.live.driveState === "fault" &&
      machine.live?.driveState !== "fault"
    ) {
      await scheduleAlert(ctx, machine._id, "drive_fault", {
        sessionId: await ownSession(ctx, machine._id, args.live.sessionId),
      });
    }
    return null;
  },
});

export const syncProfiles = internalMutation({
  args: {
    machineId: v.id("machines"),
    storeRev: v.number(),
    programsEnabled: v.boolean(),
    profiles: v.array(profileValidator),
    // Contract 1.11 (ANH-138); absent from an older console, which clears it.
    catalog: v.optional(machineCatalogReportValidator),
    // Contract 1.12: the digest of the list; absent from an older console,
    // which clears it.
    profilesDigest: v.optional(v.string()),
  },
  returns: v.object({ count: v.number() }),
  handler: async (ctx, args) => {
    // What a machine writes inherits the machine's organisation.
    const machine = await ctx.db.get(args.machineId);
    if (!machine) throw machineError("machine_not_found", "Machine not found");
    const existing = await ctx.db
      .query("machine_profiles")
      .withIndex("by_machine", (q) => q.eq("machineId", args.machineId))
      .collect();
    for (const row of existing) await ctx.db.delete(row._id);
    const now = Date.now();
    for (const p of args.profiles) {
      await ctx.db.insert("machine_profiles", {
        organizationId: machine.organizationId,
        machineId: args.machineId,
        ...p,
        storeRev: args.storeRev,
        updatedAt: now,
      });
    }
    await ctx.db.patch(args.machineId, {
      programsEnabled: args.programsEnabled,
      programmeCatalog:
        args.catalog === undefined ? undefined : { ...args.catalog, reportedAt: now },
      profilesDigest: args.profilesDigest,
    });
    return { count: args.profiles.length };
  },
});

/**
 * Riders the local panel may pick from: users holding the launch right who are
 * still active members of the machine's organisation.
 *
 * Per rider, what the console needs to vet a programmed session the way
 * `launchAutoSession` does, and nothing more:
 *
 * - `userId`: the pseudonym the console writes as `subject_id` in the
 *   session record and sends back with a local session;
 * - `name`: shown on the console so the operator picks the right person.
 *   The console keeps it in memory only: never in a record, never in a log;
 * - `hrMax`: the one `launchAutoSession` would use (measured, else estimated
 *   from the birth year), null when neither is usable;
 * - `birthYear`: a whole number, or null. The console computes the age from
 *   it the way `ageFrom` does.
 * - `fit`, `fitnessValidUntil`, `consent`, `fitnessQuestionnaireVersion`: the
 *   launchable status for the machine's organisation and, only when fit, the
 *   validated questionnaire version. Never answers or review notes.
 *
 * Both values are set on the site by a manager (`setUserPhysiology`); the
 * console shows them and cannot change them.
 */
export const getRoster = internalQuery({
  args: { machineId: v.id("machines") },
  returns: v.array(
    v.object({
      userId: v.id("users"),
      name: v.string(),
      hrMax: v.union(v.number(), v.null()),
      birthYear: v.union(v.number(), v.null()),
      fit: v.boolean(),
      fitnessValidUntil: v.union(v.number(), v.null()),
      consent: v.boolean(),
      fitnessQuestionnaireVersion: v.union(v.string(), v.null()),
    }),
  ),
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("machine_user_permissions")
      .withIndex("by_machine", (q) => q.eq("machineId", args.machineId))
      .collect();
    const machine = await ctx.db.get(args.machineId);
    if (!machine || machine.organizationId === undefined) return [];
    const organizationId = machine.organizationId;
    const medical = await currentMedicalParameters(ctx);
    const now = Date.now();
    const result = [];
    for (const row of rows) {
      const role = await organizationRoleOf(ctx, row.userId, organizationId);
      const user = role === null ? null : await ctx.db.get(row.userId);
      if (!user) continue;
      const fitness = await riderFitness(ctx, user._id, organizationId, now);
      result.push({
        userId: user._id,
        name: fullName(user),
        hrMax: effectiveHrMax(user, now, medical?.hrMaxFormula ?? null),
        birthYear: isWholeNumber(user.birthYear) ? user.birthYear : null,
        fit: fitness.fit,
        fitnessValidUntil: fitness.fitnessValidUntil,
        consent: fitness.consent,
        fitnessQuestionnaireVersion: fitness.fitnessQuestionnaireVersion,
      });
    }
    return result.sort((a, b) => a.name.localeCompare(b.name));
  },
});

/**
 * The launch a machine is offered when it polls, in the shape its console
 * reads, or null. The first pending launch the arming check would accept
 * (`armingRefusal`): never one expired or refused, even before the sweep has
 * run, nor one that expires within `POLL_MARGIN_S`.
 *
 * Two shapes, told apart by `mode` (contract 1.9, `bench_launch`):
 *
 * - `auto`: the programme, the rider and their maximum heart rate, the keys a
 *   console has always read, plus `mode`;
 * - `bench` (ANH-250): no programme, no rider, no heart rate, the declared
 *   ballast and the launcher's note. Offered only to a poll that announces
 *   `BENCH_LAUNCH_SINCE` or later (`contract`, its `X-Anheart-Contract`):
 *   an older console never sees it, and its parser, which requires
 *   `profileId`, `subjectId` and `subjectHrMax`, would drop it unarmed.
 */
export const getPendingTrainingSession = internalQuery({
  args: { machineId: v.id("machines"), contract: v.optional(v.string()) },
  returns: v.union(
    v.object({
      sessionId: v.id("sessions"),
      mode: v.literal("auto"),
      profileId: v.string(),
      totalDurationS: v.union(v.number(), v.null()),
      subjectId: v.string(),
      subjectLabel: v.string(),
      subjectHrMax: v.number(),
      subjectAge: v.union(v.number(), v.null()),
      operatorName: v.string(),
      // Contract 1.12: the digest of the list the launch was made from; null
      // for a launch made while the machine sent none.
      profilesDigest: v.union(v.string(), v.null()),
    }),
    v.object({
      sessionId: v.id("sessions"),
      mode: v.literal("bench"),
      occupancy: v.literal("ballast"),
      ballastKg: v.union(v.number(), v.null()),
      notes: v.union(v.string(), v.null()),
      operatorName: v.string(),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const pending = await ctx.db
      .query("sessions")
      .withIndex("by_machine_and_status", (q) =>
        q.eq("machineId", args.machineId).eq("status", "pending"),
      )
      .collect();
    // Never a launch the machine would be refused when it arms it (expired,
    // a right withdrawn, the rider's physiology changed...): the sweep fails
    // it within the minute. Nor one that expires within `POLL_MARGIN_S`.
    const now = Date.now();
    const readsBench = contractAtLeast(args.contract, BENCH_LAUNCH_SINCE);
    for (const s of pending) {
      if (expiresSoon(s, now)) continue;
      if (isBenchLaunch(s)) {
        if (!readsBench || (await armingRefusal(ctx, s, now)) !== null)
          continue;
        return {
          sessionId: s._id,
          mode: "bench" as const,
          occupancy: "ballast" as const,
          ballastKg: s.ballast?.massKg ?? null,
          notes: s.notes ?? null,
          operatorName: s.operatorName ?? "dashboard",
        };
      }
      if (
        s.kind !== "auto" ||
        s.profileId === undefined ||
        s.subjectHrMax === undefined ||
        s.userId === undefined ||
        (await armingRefusal(ctx, s, now)) !== null
      ) {
        continue;
      }
      return {
        sessionId: s._id,
        mode: "auto" as const,
        profileId: s.profileId,
        totalDurationS: s.totalDurationS ?? null,
        subjectId: s.userId,
        subjectLabel: s.subjectLabel ?? "",
        subjectHrMax: s.subjectHrMax,
        subjectAge: s.subjectAge ?? null,
        operatorName: s.operatorName ?? "dashboard",
        profilesDigest: s.profilesDigest ?? null,
      };
    }
    return null;
  },
});

/**
 * How long after its first news a start already confirmed may be confirmed
 * again (ANH-240): the console keeps the offer 60 s after the click
 * (`LAUNCH_TIMEOUT`), plus a step of its loop (1 s), its HTTP timeouts (3 s
 * a phase) and margin. `firstNewsOf` is on the server's clock and, for a
 * console that says an age of 0 or none (this repository's), never before the
 * click.
 */
export const REPEATED_START_WINDOW_MS = 90_000;

/**
 * Whether an active session is a launch from the dashboard whose start this
 * route confirmed, whose first news is at most `REPEATED_START_WINDOW_MS` old,
 * and of which its machine has sent nothing since (ANH-240): no stop asked
 * for, no point, no event, and no heartbeat of its machine naming it. Only
 * `markTrainingStarted` starts a remote session, the heartbeat that makes an
 * interrupted one active again names it, and its end would have made it
 * something else.
 */
async function startConfirmedWithoutNews(
  ctx: QueryCtx,
  s: Doc<"sessions">,
): Promise<boolean> {
  if (s.origin !== "remote" || s.stopRequestedAt !== undefined) return false;
  if (Date.now() - firstNewsOf(s) > REPEATED_START_WINDOW_MS) return false;
  const point = await ctx.db
    .query("training_telemetry")
    .withIndex("by_session_and_t", (q) => q.eq("sessionId", s._id))
    .first();
  if (point !== null) return false;
  const event = await ctx.db
    .query("training_events")
    .withIndex("by_session_and_seq", (q) => q.eq("sessionId", s._id))
    .first();
  if (event !== null) return false;
  // A heartbeat is dated at its reception, and `firstNewsOf` is never later
  // than the first confirmation: no heartbeat received since is missed.
  const beats = ctx.db
    .query("machine_heartbeats")
    .withIndex("by_machine_and_timestamp", (q) =>
      q.eq("machineId", s.machineId).gte("timestamp", firstNewsOf(s)),
    );
  // Bounded: REPEATED_START_WINDOW_MS of beats at most (about 18, one per 5 s); a beat naming it ends the loop.
  for await (const beat of beats) {
    if (beat.activeSessionId === s._id) return false;
  }
  return true;
}

/**
 * The machine armed a launch from the dashboard: the session starts at the
 * reception of this call.
 *
 * Unless the machine says both the start as it dated it (`machineStartedAt`)
 * and how long ago that was on its monotonic clock (`sessionAgeMs`): the
 * start is then that long before now, and the session has a machine axis. An
 * age that would place the start before the launch itself is not read.
 *
 * The launch is checked again first (`armingRefusal`). Refused, it becomes a
 * failed session with the refusal's code, the machine stays as it was, and
 * `{armed: false, code, message}` is returned, which the start route answers
 * 409: the machine must not run. A launch already failed that way gets the
 * same answer again, so that a confirmation sent twice reads the same.
 *
 * A start already confirmed, of which the machine has sent nothing since, is
 * answered `{armed: true}` again within 90 s of the session's first news, the
 * start dated at the first confirmation (`startConfirmedWithoutNews`,
 * `REPEATED_START_WINDOW_MS`), and nothing is changed: not its dates, not the
 * machine's state (ANH-240). A console whose 200 was lost can ask again and
 * arm. Every other session that is no longer pending is refused as before.
 */
export const markTrainingStarted = internalMutation({
  args: {
    machineId: v.id("machines"),
    sessionId: v.id("sessions"),
    machineStartedAt: v.optional(v.number()),
    sessionAgeMs: v.optional(v.number()),
    // Contract 1.12: the digest of the programme list the machine holds now.
    profilesDigest: v.optional(v.string()),
  },
  returns: v.union(
    v.object({ armed: v.literal(true) }),
    v.object({
      armed: v.literal(false),
      code: armingRefusalCode,
      message: v.string(),
    }),
  ),
  handler: async (ctx, args) => {
    const s = await ctx.db.get(args.sessionId);
    if (!s || s.machineId !== args.machineId)
      throw machineError("session_not_found", "Session not found");
    if (s.status === "failed" && isArmingRefusalCode(s.endCode)) {
      return { armed: false as const, ...refusalFor(s.endCode) };
    }
    if (s.status === "active" && (await startConfirmedWithoutNews(ctx, s))) {
      return { armed: true as const };
    }
    if (s.status !== "pending")
      throw machineError(
        "session_not_pending",
        `Session is not pending (status: ${s.status})`,
      );
    const now = Date.now();
    const refused =
      (await armingRefusal(ctx, s, now)) ??
      (programmeChanged(s, args.profilesDigest) ? refusalFor("programme_changed") : null);
    if (refused !== null) {
      await failBeforeStart(ctx, s, refused, now);
      return { armed: false as const, ...refused };
    }
    // While pending, `startedAt` is the date of the launch.
    const start =
      args.machineStartedAt === undefined
        ? null
        : startFromAge(now, args.sessionAgeMs, s.startedAt);
    await ctx.db.patch(
      args.sessionId,
      start === null
        ? { status: "active", startedAt: now }
        : {
            status: "active",
            startedAt: start,
            machineStartedAt: args.machineStartedAt,
          },
    );
    await ctx.db.patch(args.machineId, { status: "in_session" });
    await audit(ctx, {
      actor: machineActor(args.machineId),
      source: "machine",
      organizationId: s.organizationId,
      action: "session.started",
      targetId: args.sessionId,
    });
    return { armed: true as const };
  },
});

/**
 * A session the Pi started at the machine (manual, or auto from the panel).
 * Idempotent: one session per `localRef`, dated once, at its first call.
 *
 * `startedAt` is the start as the machine dated it, and it is the session's
 * `startedAt`, as it always was.
 *
 * Unless the machine also says how long ago it started the session, on its
 * monotonic clock (`sessionAgeMs`): the session's `startedAt` is then that
 * long before now, on the server's clock, the date the machine wrote is kept
 * as `machineStartedAt`, and the session has a machine axis. An age that
 * would place the start before `EARLIEST_SESSION_START_MS` is not read.
 */
export const registerLocalSession = internalMutation({
  args: {
    machineId: v.id("machines"),
    localRef: v.string(),
    kind: v.union(v.literal("auto"), v.literal("manual")),
    startedAt: v.number(),
    sessionAgeMs: v.optional(v.number()),
    operatorName: v.string(),
    // Contract 1.13 (ANH-152): the console's signed-in operator, by account.
    operatorId: v.optional(v.string()),
    userId: v.optional(v.string()),
    subjectLabel: v.optional(v.string()),
    profileId: v.optional(v.string()),
    profileName: v.optional(v.string()),
    zoneLowBpm: v.optional(v.number()),
    zoneHighBpm: v.optional(v.number()),
    totalDurationS: v.optional(v.number()),
    subjectHrMax: v.optional(v.number()),
    occupancy: v.optional(v.string()),
  },
  returns: v.id("sessions"),
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("sessions")
      .withIndex("by_machine_and_local_ref", (q) =>
        q.eq("machineId", args.machineId).eq("localRef", args.localRef),
      )
      .unique();
    if (existing) return existing._id;
    const machine = await ctx.db.get(args.machineId);
    if (!machine) throw machineError("machine_not_found", "Machine not found");
    const claimedRider = args.userId
      ? ctx.db.normalizeId("users", args.userId)
      : null;
    const userId =
      claimedRider &&
      (await ctx.db.get(claimedRider)) !== null &&
      (await organizationRoleOf(ctx, claimedRider, machine.organizationId)) !==
        null &&
      (await hasLaunchRight(ctx, args.machineId, claimedRider))
        ? claimedRider
        : null;
    const unassigned = args.userId !== undefined && userId === null;
    // The console's operator, by account, when they are one of this machine's
    // (ANH-152): their name is then the site's to show, never stored here.
    const claimedOperator = args.operatorId
      ? ctx.db.normalizeId("users", args.operatorId)
      : null;
    const operatorId =
      claimedOperator &&
      (await ctx.db
        .query("machine_operators")
        .withIndex("by_machine_and_user", (q) =>
          q.eq("machineId", args.machineId).eq("userId", claimedOperator),
        )
        .unique()) !== null
        ? claimedOperator
        : undefined;
    const notes = [
      ...(args.occupancy ? [`Occupancy: ${args.occupancy}`] : []),
      ...(unassigned
        ? ["Passenger attribution unavailable at registration"]
        : []),
    ];
    const start = startFromAge(
      Date.now(),
      args.sessionAgeMs,
      EARLIEST_SESSION_START_MS,
    );
    const id = await ctx.db.insert("sessions", {
      organizationId: machine.organizationId,
      machineId: args.machineId,
      userId: userId ?? undefined,
      status: "active",
      startedAt: start ?? args.startedAt,
      machineStartedAt: start === null ? undefined : args.startedAt,
      channels: ["ECG"],
      notes: notes.length > 0 ? notes.join("; ") : undefined,
      kind: args.kind,
      origin: "local",
      localRef: args.localRef,
      profileId: args.profileId,
      profileName: args.profileName,
      zoneLowBpm: args.zoneLowBpm,
      zoneHighBpm: args.zoneHighBpm,
      totalDurationS: args.totalDurationS,
      subjectHrMax: args.subjectHrMax,
      subjectLabel: unassigned ? undefined : args.subjectLabel,
      operatorName: operatorId === undefined ? args.operatorName : undefined,
      operatorId,
    });
    await audit(ctx, {
      actor: machineActor(args.machineId),
      source: "machine",
      organizationId: machine.organizationId,
      action: "session.local_registered",
      targetId: id,
    });
    await ctx.db.patch(args.machineId, { status: "in_session" });
    return id;
  },
});

/**
 * The machine ends a session of its own. An `interrupted` one too: the end the
 * server had no news of arrives, and closes it as it would have then.
 */
export const endTrainingSession = internalMutation({
  args: {
    machineId: v.id("machines"),
    sessionId: v.id("sessions"),
    failed: v.boolean(),
    reason: v.string(),
    endedAt: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const s = await ctx.db.get(args.sessionId);
    if (!s || s.machineId !== args.machineId)
      throw machineError("session_not_found", "Session not found");
    if (s.status === "completed" || s.status === "failed") return null; // idempotent
    // The end as the machine dated it, or now when it dated none. Where the
    // session has a machine axis, the machine's date is placed on the
    // server's clock, and never before the start.
    const axis = machineAxis(s);
    let endedAt = args.endedAt ?? Date.now();
    if (axis !== null && args.endedAt !== undefined) {
      endedAt = Math.max(s.startedAt, args.endedAt + axis.shift);
    }
    const status = args.failed ? "failed" : "completed";
    // Only a launch still waiting: a session the server holds started is no
    // end before its start for the server, whatever its machine says of it.
    const refused =
      s.status === "pending" &&
      args.failed &&
      args.reason.startsWith(MACHINE_REFUSAL_PREFIX);
    await ctx.db.patch(args.sessionId, {
      status,
      endedAt,
      endReason: args.reason,
      interruptedAt: undefined,
      ...(refused ? { endCode: REFUSED_BY_MACHINE } : {}),
    });
    // ANH-145: an emergency stop, a safety verdict, a tick exception, or the
    // third pre-flight refusal in a row opens an incident.
    await openIncidentOfEnd(
      ctx,
      { ...s, status, endedAt, endReason: args.reason },
      args.reason,
      args.endedAt ?? endedAt,
    );
    await audit(ctx, {
      actor: machineActor(args.machineId),
      source: "machine",
      organizationId: s.organizationId,
      action: "session.ended",
      targetId: args.sessionId,
      details: { outcome: args.failed ? "failed" : "completed" },
    });
    await ctx.db.patch(args.machineId, { status: "online" });
    // The provisional summary of the session, from its telemetry (ANH-89):
    // the machine sends the end once its points are acknowledged. The
    // deposited record replaces it (`sessionReports.summarizeRecord`).
    await ctx.scheduler.runAfter(
      0,
      internal.sessionReports.summarizeTelemetry,
      { sessionId: args.sessionId },
    );
    // A failed session is an alert (ANH-90); its reason stays on the session.
    if (args.failed) {
      await scheduleAlert(ctx, args.machineId, "session_failed", {
        sessionId: s._id,
      });
    }
    return null;
  },
});

/**
 * What the machine is told of a session it asks about. `active` is whether the
 * server holds it started and not ended: true for an `interrupted` session as
 * well. The machine stops its session on `active: false`, and the server never
 * asks a running session to stop because it had no news of it.
 */
export const getTrainingStatus = internalQuery({
  args: { machineId: v.id("machines"), sessionId: v.id("sessions") },
  returns: v.union(
    v.object({
      status: v.string(),
      active: v.boolean(),
      stopRequested: v.boolean(),
      // Contract 1.19: the speed the site asks of a bench session it launched.
      benchTarget: v.optional(
        v.object({ motorRpm: v.number(), seq: v.number() }),
      ),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const s = await ctx.db.get(args.sessionId);
    if (!s || s.machineId !== args.machineId) return null;
    return {
      status: s.status,
      active: startedNotEnded(s.status),
      stopRequested: s.stopRequestedAt !== undefined,
      ...(s.benchTarget !== undefined && isBenchLaunch(s)
        ? {
            benchTarget: {
              motorRpm: s.benchTarget.motorRpm,
              seq: s.benchTarget.seq,
            },
          }
        : {}),
    };
  },
});

/** What the machine is told of a batch: every item is in exactly one count. */
const batchOutcome = v.object({
  /** Stored by this call. */
  stored: v.number(),
  /** Already stored by an earlier call: left as they were. */
  duplicates: v.number(),
  /** Dated outside the session (see `sessionWindow`), or a telemetry point
   * with a negative `elapsedS`: not stored. */
  rejected: v.number(),
});

/**
 * Store telemetry points of a session of this machine. Idempotent: a point is
 * one `(sessionId, t)`, and a point already stored is left as it is, with the
 * date the server first received it. The machine may therefore send a batch
 * again whenever it is not sure it was received (a lost answer, a restart).
 *
 * For a session that has a machine axis, a point dated outside the session
 * is counted and not stored; it does not refuse the batch, whose other points
 * are stored. For any other session no date is refused. A point with a
 * negative `elapsedS` is counted and not stored the same way: only a faulty
 * client sends one (the Pi skips such ticks, `record/upload.py`).
 */
export const storeTelemetry = internalMutation({
  args: {
    machineId: v.id("machines"),
    sessionId: v.id("sessions"),
    points: v.array(telemetryPoint),
  },
  returns: batchOutcome,
  handler: async (ctx, args) => {
    const s = await ctx.db.get(args.sessionId);
    if (!s || s.machineId !== args.machineId)
      throw machineError("session_not_found", "Session not found");
    const window = sessionWindow(s);
    const outcome = { stored: 0, duplicates: 0, rejected: 0 };
    for (const p of args.points) {
      if (!inWindow(window, p.t) || p.elapsedS < 0) {
        outcome.rejected++;
        continue;
      }
      // `first`, not `unique`: rows written before this rule may hold the
      // same point twice.
      const known = await ctx.db
        .query("training_telemetry")
        .withIndex("by_session_and_t", (q) =>
          q.eq("sessionId", args.sessionId).eq("t", p.t),
        )
        .first();
      if (known) {
        outcome.duplicates++;
        continue;
      }
      await ctx.db.insert("training_telemetry", {
        organizationId: s.organizationId,
        sessionId: args.sessionId,
        machineId: args.machineId,
        ...p,
      });
      outcome.stored++;
    }
    return outcome;
  },
});

const trainingEvent = v.object({
  seq: v.number(),
  t: v.number(),
  kind: v.string(),
  detail: v.string(),
  actor: v.string(),
});

/**
 * Store events of a session of this machine, as it reads them back from the
 * session's local record. Idempotent like `storeTelemetry`: an event is one
 * `(sessionId, seq)`, its number among the events the console sends of that
 * record (presence pings and events dated before the start take none, a line
 * it cannot read still takes one, so the numbers can leave gaps), and an event
 * already stored is left as it is. The dates are bounded as those of the
 * telemetry are. An event stored by this call may open an incident (ANH-145,
 * `openIncidentOfEvent`).
 */
export const storeEvents = internalMutation({
  args: {
    machineId: v.id("machines"),
    sessionId: v.id("sessions"),
    events: v.array(trainingEvent),
  },
  returns: batchOutcome,
  handler: async (ctx, args) => {
    const s = await ctx.db.get(args.sessionId);
    if (!s || s.machineId !== args.machineId)
      throw machineError("session_not_found", "Session not found");
    const window = sessionWindow(s);
    const outcome = { stored: 0, duplicates: 0, rejected: 0 };
    // What the events stored by this call alert of (ANH-90): an event sent
    // again alerts of nothing.
    const verdicts = { count: 0, detail: undefined as string | undefined };
    const faults = { count: 0, detail: undefined as string | undefined };
    for (const event of args.events) {
      if (!inWindow(window, event.t)) {
        outcome.rejected++;
        continue;
      }
      const known = await ctx.db
        .query("training_events")
        .withIndex("by_session_and_seq", (q) =>
          q.eq("sessionId", args.sessionId).eq("seq", event.seq),
        )
        .first();
      if (known) {
        outcome.duplicates++;
        continue;
      }
      await ctx.db.insert("training_events", {
        organizationId: s.organizationId,
        sessionId: args.sessionId,
        machineId: args.machineId,
        ...event,
      });
      outcome.stored++;
      await openIncidentOfEvent(ctx, s, event);
      if (event.kind === "verdict" && verdictAlerts(event.detail)) {
        verdicts.count++;
        verdicts.detail = foldedDetail(
          "safety_verdict",
          verdicts.detail,
          verdictAction(event.detail),
        );
      } else if (event.kind === "drive_fault" && driveFaultAlerts(event.detail)) {
        faults.count++;
        faults.detail = foldedDetail(
          "drive_fault",
          faults.detail,
          driveFaultCode(event.detail),
        );
      }
    }
    if (verdicts.count > 0) {
      await scheduleAlert(ctx, args.machineId, "safety_verdict", {
        sessionId: s._id,
        ...verdicts,
      });
    }
    if (faults.count > 0) {
      await scheduleAlert(ctx, args.machineId, "drive_fault", {
        sessionId: s._id,
        ...faults,
      });
    }
    return outcome;
  },
});

// ---------------------------------------------------------------------------
// A session the machine no longer gives news of
// ---------------------------------------------------------------------------

/**
 * The first news of a session, on the server's clock: the creation of its row
 * by the machine's declaration (a session started at the machine), or the
 * confirmation of its start (a launch from the dashboard, whose `startedAt`
 * is then a date of the server, never before the launch).
 */
function firstNewsOf(session: Doc<"sessions">): number {
  return session.origin === "remote"
    ? Math.max(session._creationTime, session.startedAt)
    : session._creationTime;
}

/**
 * Whether the server has heard of `session` after `since`, on its own clock:
 * its first news, the reception of its point of greatest `t` or of its event
 * of greatest rank, or a heartbeat of its machine naming it as the session the
 * machine runs. No date the machine wrote is read.
 */
async function heardOfSince(
  ctx: QueryCtx,
  session: Doc<"sessions">,
  since: number,
): Promise<boolean> {
  if (firstNewsOf(session) > since) return true;
  const point = await ctx.db
    .query("training_telemetry")
    .withIndex("by_session_and_t", (q) => q.eq("sessionId", session._id))
    .order("desc")
    .first();
  if (point !== null && point._creationTime > since) return true;
  const event = await ctx.db
    .query("training_events")
    .withIndex("by_session_and_seq", (q) => q.eq("sessionId", session._id))
    .order("desc")
    .first();
  if (event !== null && event._creationTime > since) return true;
  const beats = ctx.db
    .query("machine_heartbeats")
    .withIndex("by_machine_and_timestamp", (q) =>
      q.eq("machineId", session.machineId).gt("timestamp", since),
    );
  for await (const beat of beats) {
    if (beat.activeSessionId === session._id) return true;
  }
  return false;
}

/**
 * How many active sessions one transaction of `interruptSilentSessions` reads.
 * A session whose first news, last point and last event are older than
 * `SESSION_SILENCE_MS` costs the heartbeats its machine sent over that time,
 * when none of them names it: at most about 120 in 10 min, at the one per 5 s
 * the machine API allows (`contracts/machine-api.json`). Fifty sessions read
 * some 6,000 heartbeats and 150 index ranges at worst, however many sessions
 * are silent: a fraction of the 32,000 documents and 4,096 index ranges one
 * Convex transaction may read (convex/interruptedSessions.test.ts runs the
 * job under these limits).
 */
export const INTERRUPT_BATCH = 50;

/**
 * How long the marker of a run of `interruptSilentSessions` holds the job
 * after its last page (ANH-231): a run whose pages stopped coming (a page
 * that failed, a scheduler that lost it) never holds it for good. A healthy
 * page follows the one before at once, so five minutes is far beyond one.
 */
export const INTERRUPT_RUN_STALE_MS = 5 * 60_000;

/** The marker of the run under way: one row, read and written by its name. */
const INTERRUPT_RUN = "interrupt" as const;

/**
 * The marker of the run under way, or null: read by its index. The code never
 * writes a second row, but one put there from outside (an edit, an import)
 * must not wedge the job: the most recently renewed is kept, the others go.
 */
async function interruptRun(ctx: MutationCtx) {
  const rows = await ctx.db
    .query("job_runs")
    .withIndex("by_name", (q) => q.eq("name", INTERRUPT_RUN))
    .collect();
  const kept = rows.reduce<(typeof rows)[number] | null>(
    (best, row) => (best === null || row.renewedAt > best.renewedAt ? row : best),
    null,
  );
  for (const row of rows) if (row !== kept) await ctx.db.delete(row._id);
  return kept;
}

/**
 * Mark `interrupted` every active training session the server has heard
 * nothing of for `SESSION_SILENCE_MS` (`heardOfSince`): its console stopped
 * before sending its end, its machine is off, or its link has been down that
 * long. Run once a minute from the first active session (`cursor: null`) by
 * the job `interrupt-silent-sessions`. One transaction reads
 * `INTERRUPT_BATCH` active sessions at most, dates on its own clock what it
 * marks, and schedules the next page at once. Its own job, apart from
 * `machines.checkOfflineMachines`: however many sessions are silent, its cost
 * or its failure never keeps a machine from being marked offline. Returns how
 * many sessions this page marked, and whether it was the last page.
 *
 * One run at a time (ANH-231). Its first page writes a marker (`job_runs`,
 * the run's start as its identity), every page renews it, and the last page
 * removes it. The job starts nothing while a marker renewed less than
 * `INTERRUPT_RUN_STALE_MS` ago stands (`{marked: 0, done: false}`): that run
 * reads every page. An older marker is taken over, and a page of the run it
 * named, if one still comes, stops at once without touching the new one.
 *
 * Never `completed` nor `failed`: its end is unknown, and it may still be
 * running on a machine that cannot reach the server. Nothing is asked of the
 * machine: `getTrainingStatus` still answers that the session is active, a
 * stop asked for on the site still reaches it, the next heartbeat naming it
 * makes it active again (`resumeNamedSession`), and the end the machine sends
 * closes it. Sessions of the retired recording mode (no `kind`) are history,
 * left as they are.
 */
export const interruptSilentSessions = internalMutation({
  args: {
    cursor: v.union(v.string(), v.null()),
    // The run a page belongs to (its start); absent from the job's call.
    run: v.optional(v.number()),
  },
  returns: v.object({ marked: v.number(), done: v.boolean() }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const marker = await interruptRun(ctx);
    let run: number;
    if (args.cursor === null) {
      if (marker !== null && now - marker.renewedAt < INTERRUPT_RUN_STALE_MS)
        return { marked: 0, done: false };
      run = now;
      if (marker === null)
        await ctx.db.insert("job_runs", {
          name: INTERRUPT_RUN,
          startedAt: run,
          renewedAt: now,
        });
      else await ctx.db.patch(marker._id, { startedAt: run, renewedAt: now });
    } else {
      // A page of a run taken over, or already ended: the run under way reads it.
      if (marker === null || marker.startedAt !== args.run)
        return { marked: 0, done: true };
      run = marker.startedAt;
      await ctx.db.patch(marker._id, { renewedAt: now });
    }
    const since = now - SESSION_SILENCE_MS;
    const page = await ctx.db
      .query("sessions")
      .withIndex("by_status_and_organization", (q) => q.eq("status", "active"))
      .paginate({ cursor: args.cursor, numItems: INTERRUPT_BATCH });
    let marked = 0;
    for (const session of page.page) {
      if (session.kind === undefined) continue;
      if (await heardOfSince(ctx, session, since)) continue;
      await ctx.db.patch(session._id, {
        status: "interrupted",
        interruptedAt: now,
      });
      marked++;
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(
        0,
        internal.training.interruptSilentSessions,
        { cursor: page.continueCursor, run },
      );
    } else {
      const ended = await interruptRun(ctx);
      if (ended !== null) await ctx.db.delete(ended._id);
    }
    return { marked, done: page.isDone };
  },
});

/**
 * A heartbeat of `machineId` names `sessionId` as the session it runs: a
 * session the server had marked `interrupted` is active again. A machine only
 * ever revives a session of its own; any other session is left as it is.
 */
export async function resumeNamedSession(
  ctx: MutationCtx,
  machineId: Id<"machines">,
  sessionId: Id<"sessions">,
): Promise<void> {
  const session = await ctx.db.get(sessionId);
  if (
    session === null ||
    session.machineId !== machineId ||
    session.status !== "interrupted"
  ) {
    return;
  }
  await ctx.db.patch(sessionId, { status: "active", interruptedAt: undefined });
}
