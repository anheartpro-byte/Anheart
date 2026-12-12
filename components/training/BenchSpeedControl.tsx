"use client";

import { useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { Gauge, Loader2 } from "lucide-react";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { useMutationWithFeedback } from "@/hooks/use-mutation-with-feedback";
import { GEAR_RATIO, armRpm } from "@/lib/training";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** The motor's nameplate (`MAX_BENCH_TARGET_MOTOR_RPM` of convex/training.ts). */
export const MAX_MOTOR_RPM = 1380;

/** The arm speed of the nameplate, the highest the field takes, to one decimal. */
export const MAX_ARM_RPM = Math.floor((MAX_MOTOR_RPM / GEAR_RATIO) * 10) / 10;

/** The whole motor speed an arm speed asks for, or null when it is not one the server takes. */
export function motorRpmFor(arm: string): number | null {
  const value = Number(arm.replace(",", "."));
  if (arm.trim() === "" || !Number.isFinite(value) || value < 0) return null;
  const motor = Math.round(value * GEAR_RATIO);
  return motor <= MAX_MOTOR_RPM ? motor : null;
}

/**
 * The speed of a running bench session, set from the site (contract 1.19):
 * `training.setBenchTarget`. Shown by the session's panel only while the
 * server says the viewer may set it. The console applies the request as a
 * manual target of its own page, within its ceiling and its limits.
 */
export function BenchSpeedControl({
  sessionId,
  asked,
}: {
  sessionId: Id<"sessions">;
  /** The last speed asked from the site, in motor rpm; null: none yet. */
  asked: number | null;
}) {
  const t = useTranslations();
  const setTarget = useMutationWithFeedback(api.training.setBenchTarget);
  const [arm, setArm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const motor = motorRpmFor(arm);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (motor === null) {
      setError(t("training.benchSpeed.invalid", { max: MAX_ARM_RPM }));
      return;
    }
    setBusy(true);
    setError(null);
    const result = await setTarget(
      { sessionId, motorRpm: motor },
      { success: t("feedback.benchTargetSent") },
    );
    if (!result.ok) setError(result.message);
    setBusy(false);
  };

  return (
    <form
      onSubmit={submit}
      className="space-y-3 rounded-md border p-4"
      aria-labelledby="bench-speed-title"
    >
      <div className="space-y-1">
        <h3
          id="bench-speed-title"
          className="flex items-center gap-2 font-semibold"
        >
          <Gauge className="h-4 w-4" />
          {t("training.benchSpeed.title")}
        </h3>
        <p className="text-sm text-muted-foreground">
          {t("training.benchSpeed.description")}
        </p>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="bench-speed">{t("training.benchSpeed.label")}</Label>
          <Input
            id="bench-speed"
            inputMode="decimal"
            className="w-32"
            value={arm}
            onChange={(event) => setArm(event.target.value)}
          />
        </div>
        <Button type="submit" disabled={busy}>
          {busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
          {t("training.benchSpeed.submit")}
        </Button>
        {motor !== null && (
          <span className="text-sm text-muted-foreground">
            {t("training.benchSpeed.motor", { rpm: motor })}
          </span>
        )}
      </div>
      <p className="text-sm text-muted-foreground">
        {asked === null
          ? t("training.benchSpeed.none")
          : t("training.benchSpeed.asked", {
              arm: armRpm(asked).toFixed(1),
              motor: asked,
            })}
      </p>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}
