"""The runtime's manual session (milestone M3): target, motion limits, stops, fault reset.

Reuses the fake drive and the rig of ``tests/test_runtime.py``, so the manual
path is judged by the same strict plant model as the programme path: only
writes feed ``ttO``, word 6 on a turning shaft freewheels, a fault ramps down.

What is pinned here, in the plan's words:

* the setpoint walks to the operator's target at the motion limits, and
  every change is bounded by the rate (plus the one carried rpm), in both
  directions, inside ``{0} union [min_run, ceiling]``;
* the verdict still decides first: FREEZE holds, REDUCE descends at the
  motion rate, QUICK_STOP zeroes, GO_SILENT is silent;
* after ANY stop the target is zero, and once the output stage is shown off
  the mode is back to REPOS: moving again takes a new start;
* BENCH runs with the heart-rate rules off; OCCUPIED needs a heart rate and
  never rises without one;
* a fault reset happens only on an explicit call, at rest, behind an
  acknowledgement, with the shaft shown stopped.
"""

from __future__ import annotations

import math
from collections.abc import Callable, Generator, Sequence
from contextlib import contextmanager
from dataclasses import replace
from itertools import pairwise
from pathlib import Path
from typing import Final, cast

import pytest

from src.geometry import MachineGeometry
from src.local_panel import describe_reset_refusal
from src.motor.drive import (
    CommTimeout,
    ControlWord,
    DriveFault,
    DriveState,
    DriveStatus,
)
from src.result import Err, Ok, is_ok
from src.training import motion as motion_module
from src.training import runtime as runtime_module
from src.training.hr_control import TrackerLimits
from src.training.motion import MotionLimits, Ramp, default_motion_limits, motor_rate_limit
from src.training.runtime import (
    RULE_DRIVE_PRECOMMANDED,
    AlreadyStarted,
    EndReason,
    ManualEnding,
    NoFaultToReset,
    NoManualSession,
    NotAttested,
    PlanUnusable,
    ResetBehindVerdict,
    ResetForbidden,
    ResetUndelivered,
    ResetWhileCommanded,
    RuntimeState,
    SafetyStanding,
    ShaftStillTurning,
    TargetOutOfRange,
    TrainingRuntime,
    status_fault_report,
)
from src.training.safety import (
    RULE_DRIVE_FAULT,
    RULE_HR_DROP,
    RULE_HR_STALE,
    RULE_SESSION_STANDSTILL,
    SafetyObservation,
    SafetySupervisor,
)
from src.training.types import (
    Occupancy,
    Phase,
    RunMode,
    SafetyAction,
    SafetyVerdict,
    TelemetrySnapshot,
)
from src.units import (
    Amperes,
    Bpm,
    MotorRpm,
    OutputRpm,
    OutputRpmPerSecond,
    RawRegister,
    Seconds,
    StatusWord,
    motor_to_output_rpm,
)
from src.web.schemas import ManualRow, SnapshotRow
from tests.sto_support import ready_sto
from tests.test_failure_rig import OPERATOR as CONSOLE_OPERATOR
from tests.test_record_endurance import Console
from tests.test_runtime import (
    GEOMETRY,
    LIMITS,
    OPERATOR,
    TICK,
    FakeState,
    Rig,
    _profile,  # pyright: ignore[reportPrivateUsage]  # the shared rig builders
    _program,  # pyright: ignore[reportPrivateUsage]
    _running_rig,  # pyright: ignore[reportPrivateUsage]
    _safety_for,  # pyright: ignore[reportPrivateUsage]
)
from tests.test_runtime import (
    _rig as _programme_rig,  # pyright: ignore[reportPrivateUsage]
)


def _rig(**kwargs: object) -> Rig:
    """The shared rig with the machine's OWN anti-nausea limits: what manual sessions walk.

    The shared builder now defaults to the accelerated rig's faster limits,
    because a programme's setpoint walks them too; every manual test here is
    about the real 0.25 output rpm/s and 0.03 g/s.
    """
    return _programme_rig(motion=default_motion_limits(), **kwargs)  # type: ignore[arg-type]  # keyword pass-through


CEILING: Final[MotorRpm] = MotorRpm(300)
MIN_RUN: Final[int] = int(default_motion_limits().min_run)
RATE: Final[float] = motor_rate_limit(MotorRpm(0), default_motion_limits(), GEOMETRY)


def _out(rpm: int) -> OutputRpm:
    """The output speed an operator types for a motor speed (exact through i)."""
    return motor_to_output_rpm(MotorRpm(rpm), GEOMETRY.ratio)


async def _manual(
    rig: Rig | None = None,
    *,
    occupancy: Occupancy = Occupancy.BENCH,
    ceiling: MotorRpm = CEILING,
    attest: bool = True,
) -> Rig:
    rig = _rig() if rig is None else rig
    if attest:
        assert is_ok(rig.runtime.confirm_estop_wiring(OPERATOR))
    started = await rig.runtime.start_manual(occupancy, OPERATOR, ceiling)
    assert is_ok(started), started
    return rig


def _target(rig: Rig, rpm: int) -> None:
    assert rig.runtime.set_manual_target(_out(rpm)) == Ok(MotorRpm(rpm))


def _mode(rig: Rig) -> RunMode:
    return rig.runtime.mode


def _last_command(rig: Rig) -> ControlWord:
    """Read through a call, so mypy does not narrow one assertion into the next."""
    return rig.drive.commands[-1]


def _setpoints(snapshots: list[TelemetrySnapshot]) -> list[int]:
    return [int(snapshot.setpoint.motor_rpm) for snapshot in snapshots]


def _assert_ramp_conforms(setpoints: list[int]) -> None:
    """Domain, and the rate: each change bounded by the time since the previous one, +1 rpm."""
    last_change = 0
    for index, (before, after) in enumerate(pairwise(setpoints), start=1):
        assert after == 0 or after >= MIN_RUN, f"{after} rpm is outside the domain"
        if after == before:
            continue
        if {before, after} != {0, MIN_RUN}:
            window = min(float(index - last_change) * TICK, 1.0 + 1.0 / RATE)
            assert abs(after - before) <= RATE * window + 1 + 1e-9, (before, after)
        last_change = index


# =========================================================================
# Starting
# =========================================================================


async def test_a_manual_start_arms_the_drive_at_zero_and_moves_nothing() -> None:
    rig = await _manual()
    runtime = rig.runtime
    assert runtime.state is RuntimeState.RUNNING
    assert runtime.mode is RunMode.MANUEL
    assert runtime.phase is Phase.HOLD
    assert rig.drive.is_enabled()
    assert rig.drive.trace.index("lfrd:0") < rig.drive.trace.index("cmd:SHUTDOWN")
    manual = runtime.manual
    assert manual is not None
    assert manual.occupancy is Occupancy.BENCH
    assert manual.ceiling == CEILING
    snapshots = await rig.run(5.0)
    assert set(_setpoints(snapshots)) == {0}
    last = snapshots[-1]
    assert last.mode is RunMode.MANUEL
    assert last.manual is not None
    assert not last.manual.ramping
    assert last.manual.ramp_eta == 0.0
    assert last.manual.ceiling.motor_rpm == CEILING


@pytest.mark.parametrize(
    ("occupancy", "operator", "ceiling", "match"),
    [
        (Occupancy.BENCH, "  ", CEILING, "name the operator"),
        (Occupancy.BENCH, OPERATOR, MotorRpm(MIN_RUN - 1), "outside"),
        (Occupancy.BENCH, OPERATOR, MotorRpm(1381), "outside"),
        (Occupancy.OCCUPIED, OPERATOR, CEILING, "fresh, trustworthy heart rate"),
    ],
)
async def test_a_manual_start_is_refused_before_the_drive_is_touched(
    occupancy: Occupancy, operator: str, ceiling: MotorRpm, match: str
) -> None:
    rig = _rig()
    assert is_ok(rig.runtime.confirm_estop_wiring(OPERATOR))
    refused = await rig.runtime.start_manual(occupancy, operator, ceiling)
    assert isinstance(refused, Err)
    assert isinstance(refused.error, PlanUnusable)
    assert match in refused.error.detail
    assert rig.drive.trace == []


async def test_motion_limits_too_slow_to_ever_move_refuse_the_start() -> None:
    rig = _rig()
    crawling = replace(default_motion_limits(), output_accel=OutputRpmPerSecond(0.01))
    runtime = TrainingRuntime(
        sto=ready_sto(),
        clock=rig.clock,
        drive=rig.drive,
        geometry=GEOMETRY,
        limits=LIMITS,
        safety=rig.runtime.supervisor.limits,
        motion=crawling,
    )
    assert is_ok(runtime.confirm_estop_wiring(OPERATOR))
    refused = await runtime.start_manual(Occupancy.BENCH, OPERATOR, CEILING)
    assert isinstance(refused, Err)
    assert isinstance(refused.error, PlanUnusable)
    assert "too slow" in refused.error.detail


async def test_the_common_start_gates_apply_to_a_manual_start() -> None:
    rig = _rig()
    unattested = await rig.runtime.start_manual(Occupancy.BENCH, OPERATOR, CEILING)
    assert isinstance(unattested, Err)
    assert isinstance(unattested.error, NotAttested)
    assert is_ok(rig.runtime.confirm_estop_wiring(OPERATOR))
    rig.runtime.request_estop("the button")
    standing = await rig.runtime.start_manual(Occupancy.BENCH, OPERATOR, CEILING)
    assert isinstance(standing, Err)
    assert isinstance(standing.error, SafetyStanding)


async def test_a_second_start_while_running_is_refused() -> None:
    rig = await _manual()
    again = await rig.runtime.start_manual(Occupancy.BENCH, OPERATOR, CEILING)
    assert isinstance(again, Err)
    assert again.error == AlreadyStarted(RuntimeState.RUNNING)
    programme = await rig.runtime.start(_program(), runtime_module.Subject("s", OPERATOR))
    assert isinstance(programme, Err)
    assert isinstance(programme.error, AlreadyStarted)


async def test_a_drive_that_cannot_be_armed_refuses_the_manual_start() -> None:
    rig = _rig()
    rig.drive.break_comms()
    assert is_ok(rig.runtime.confirm_estop_wiring(OPERATOR))
    refused = await rig.runtime.start_manual(Occupancy.BENCH, OPERATOR, CEILING)
    assert isinstance(refused, Err)
    assert isinstance(refused.error, runtime_module.DriveUnavailable)
    assert rig.runtime.manual is None
    assert rig.runtime.mode is RunMode.REPOS


async def test_a_faulted_drive_refuses_the_manual_start_at_arming() -> None:
    rig = _rig()
    rig.drive.inject_fault(DriveFault.OVERCURRENT)
    assert is_ok(rig.runtime.confirm_estop_wiring(OPERATOR))
    refused = await rig.runtime.start_manual(Occupancy.BENCH, OPERATOR, CEILING)
    assert isinstance(refused, Err)
    assert isinstance(refused.error, runtime_module.DriveInFault)


# =========================================================================
# The target and the ramp
# =========================================================================


async def test_zero_to_300_to_150_to_zero_follows_the_motion_limits() -> None:
    """The plan's bench sequence: 0 -> 300 -> 150 -> 0 motor rpm, each ramp conforming."""
    rig = await _manual()
    _target(rig, 300)
    climb = await rig.run(25.0)
    assert climb[0].manual is not None
    assert climb[0].manual.ramping
    assert climb[0].manual.ramp_eta is not None
    assert climb[0].manual.ramp_eta > 15.0
    assert _setpoints(climb)[-1] == 300
    # 245 rpm past the passage at 12.4 rpm/s: about twenty seconds, never much faster.
    reached = _setpoints(climb).index(300)
    assert reached * TICK >= 245 / RATE - 1.0
    assert rig.drive.shaft_rpm == pytest.approx(300, abs=2)
    assert climb[-1].manual is not None
    assert not climb[-1].manual.ramping

    _target(rig, 150)
    down = await rig.run(15.0)
    assert _setpoints(down)[-1] == 150
    _target(rig, 0)
    stop = await rig.run(15.0)
    assert _setpoints(stop)[-1] == 0
    _assert_ramp_conforms([0, *_setpoints(climb), *_setpoints(down), *_setpoints(stop)])
    # Target 0 is not a stop: the session still runs, output stage energised.
    assert rig.runtime.state is RuntimeState.RUNNING
    assert rig.drive.is_enabled()


@pytest.mark.parametrize(
    ("requested", "field"),
    [(_out(30), "gap"), (_out(301), "ceiling"), (-1.0, "negative"), (math.nan, "nan")],
)
async def test_a_target_outside_zero_or_min_run_to_ceiling_is_refused_not_clamped(
    requested: float, field: str
) -> None:
    rig = await _manual()
    _target(rig, 200)
    refused = rig.runtime.set_manual_target(OutputRpm(requested))
    assert isinstance(refused, Err), field
    assert isinstance(refused.error, TargetOutOfRange)
    assert refused.error.ceiling == CEILING
    assert rig.runtime.manual_target == 200


async def test_a_target_without_a_manual_session_is_refused() -> None:
    rig = _rig()
    refused = rig.runtime.set_manual_target(_out(100))
    assert refused == Err(NoManualSession(RuntimeState.IDLE))


async def test_the_programme_path_is_untouched_and_reads_as_a_session() -> None:
    rig = _rig()
    rig.fed_bpm = Bpm(82)
    assert is_ok(await rig.start())
    assert rig.runtime.mode is RunMode.SEANCE
    assert rig.runtime.manual is None
    refused = rig.runtime.set_manual_target(_out(100))
    assert refused == Err(NoManualSession(RuntimeState.RUNNING))
    snapshot = await rig.step()
    assert snapshot.manual is None


# =========================================================================
# The arrival time: the screen's work, not the tick's (ANH-218)
# =========================================================================
#
# The banner "ramp in progress, arrival in 1:25" needs a walk of the motion
# profile from the setpoint in force to the target. The tick used to make
# that walk for every snapshot of a ramp: measured on the simulated console
# during a climb from standstill to the nameplate speed, 1.2 ms a tick at the
# median and 2.5 ms at the longest, where everything else the tick does took
# 0.04 ms. The snapshot now names the ramp and whoever shows the arrival time
# walks it. What the operator reads is the same number.


@contextmanager
def _walks() -> Generator[list[tuple[int, int]]]:
    """Every walk of the motion profile made while this is open: ``(from, to)``, in order.

    Whoever asks for it: the runtime and the snapshot both reach
    :func:`~src.training.motion.ramp_duration` by this name. The answers a
    ramp remembers are forgotten first, so that a walk made by an earlier test
    cannot stand in for one this test would have made.
    """
    made: list[tuple[int, int]] = []
    real = motion_module.ramp_duration

    def counting(
        start: MotorRpm, target: MotorRpm, limits: MotionLimits, geometry: MachineGeometry
    ) -> Seconds | None:
        made.append((int(start), int(target)))
        return real(start, target, limits, geometry)

    motion_module._walked.cache_clear()  # pyright: ignore[reportPrivateUsage]  # see above
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(motion_module, "ramp_duration", counting)
        patch.setattr(runtime_module, "ramp_duration", counting)
        yield made


async def test_no_tick_of_a_manual_ramp_walks_the_motion_profile() -> None:
    """A climb to the nameplate speed, a new target on the way down, then a stop.

    Not one walk in any tick of the two ramps. The one walk a tick does make
    is not for the screen: the first tick of an ending works out, once, the
    descent ``session_overrun`` will give it.
    """
    rig = await _manual(ceiling=MotorRpm(1380))
    with _walks() as made:
        _target(rig, 1380)
        climb = await rig.run(115.0)
        _target(rig, 600)
        down = await rig.run(20.0)
        during_the_ramps = list(made)

        speed = int(rig.runtime.applied_rpm)
        rig.runtime.request_stop("operator: stop button")
        stop = await rig.run(120.0)
        in_all = list(made)

    assert _setpoints(climb)[-1] == 1380
    assert sum(1 for snapshot in climb if snapshot.manual and snapshot.manual.ramping) > 500
    assert 600 < _setpoints(down)[-1] < 1380, "the second ramp was over: not this case"
    assert during_the_ramps == [], "a tick walked the motion profile for the screen"
    assert _setpoints(stop)[-1] == 0
    assert in_all == [(speed, 0)], "the ending's own descent is the one walk a tick makes"


async def test_the_arrival_time_of_a_snapshot_is_the_walk_from_what_that_snapshot_holds() -> None:
    """What the operator reads has not changed, and it belongs to its snapshot.

    Every snapshot of a climb and of a descent is kept, and read only once
    the session has moved on and stopped: each gives the walk from ITS
    setpoint to ITS target at the motion limits, the number the tick used to
    put in it, and not anything about where the runtime is now.
    """
    rig = await _manual()
    _target(rig, 300)
    climb = await rig.run(25.0)
    _target(rig, 150)
    down = await rig.run(6.0)
    rig.runtime.request_stop("operator: stop button")
    await rig.run(40.0)
    assert rig.runtime.applied_rpm == 0

    read: list[float] = []
    for snapshot in (*climb, *down):
        view = snapshot.manual
        assert view is not None
        expected = motion_module.ramp_duration(
            snapshot.setpoint.motor_rpm, view.target.motor_rpm, default_motion_limits(), GEOMETRY
        )
        announced = view.ramp_eta
        assert announced == expected, (snapshot.setpoint.motor_rpm, view.target.motor_rpm)
        assert view.ramping == (snapshot.setpoint.motor_rpm != view.target.motor_rpm)
        assert announced is not None
        read.append(float(announced))

    rising = read[: len(climb)]
    assert rising[0] > 15.0
    assert rising[-1] == 0.0
    assert all(later <= earlier for earlier, later in pairwise(rising))
    assert read[len(climb)] > 5.0, "the new target announced no ramp"


async def test_every_reader_of_one_snapshot_shares_one_walk() -> None:
    """Three pages open on the console render the same snapshot: the ramp is walked once."""
    rig = await _manual()
    _target(rig, 300)
    snapshot = (await rig.run(2.0))[-1]
    view = snapshot.manual
    assert view is not None
    with _walks() as made:
        first = view.ramp_eta
        again = view.ramp_eta
        rendered = [ManualRow.of(view) for _ in range(3)]

    start = int(snapshot.setpoint.motor_rpm)
    assert 0 < start < 300
    assert made == [(start, 300)]
    assert first is not None
    assert first > 0.0
    assert again == first
    assert [row.ramp_eta_s for row in rendered if row is not None] == [float(first)] * 3


async def test_two_snapshots_of_the_same_state_carry_the_same_manual_view() -> None:
    """A ramp is a value: at rest on its target, one tick's view equals the next one's."""
    rig = await _manual()
    _target(rig, 200)
    await rig.run(30.0)
    one, other = await rig.run(2 * float(TICK))
    assert one.manual is not None
    assert one.manual == other.manual
    assert one.manual.ramp == Ramp(
        start=MotorRpm(200),
        target=MotorRpm(200),
        limits=default_motion_limits(),
        geometry=GEOMETRY,
    )
    assert one.manual.ramp_eta == 0.0


async def test_no_control_step_of_the_console_walks_the_motion_profile(tmp_path: Path) -> None:
    """The whole step of the real console, its session record written, during a manual ramp.

    Around the runtime's tick the console hands the snapshot to the session
    record and publishes it to the page. Neither reads the arrival time: with
    no page open nothing walks the profile at all, and the walk is made the
    first time a page is rendered from the snapshot.
    """
    console = Console(tmp_path)
    surface = console.panel.surface
    attested = surface.attest_estop_wiring(CONSOLE_OPERATOR)
    started = surface.submit_start_manual(occupancy=Occupancy.BENCH, operator=CONSOLE_OPERATOR)
    spent: list[float] = []
    await console.run(1.0, spent)
    with _walks() as made:
        asked = surface.submit_manual_target(output_rpm=OutputRpm(5.0), operator=CONSOLE_OPERATOR)
        await console.run(10.0, spent)
        during_the_steps = list(made)
        latest = surface.latest
        assert latest is not None
        shown = SnapshotRow.of(latest)
        once_shown = list(made)
    await console.panel.close()

    assert isinstance(attested, Ok)
    assert isinstance(started, Ok)
    assert isinstance(asked, Ok)
    assert latest.manual is not None
    assert latest.manual.ramping, "the ramp was over: not this case"
    assert during_the_steps == [], "a control step walked the motion profile"
    assert once_shown == [(int(latest.setpoint.motor_rpm), int(latest.manual.target.motor_rpm))]
    assert shown.manual is not None
    assert shown.manual.ramp_eta_s == latest.manual.ramp_eta
    assert shown.manual.ramp_eta_s is not None
    assert shown.manual.ramp_eta_s > 0.0


# =========================================================================
# Stopping: target 0, REPOS, no resumption
# =========================================================================


async def test_a_stop_zeroes_the_target_ramps_down_and_returns_to_repos() -> None:
    rig = await _manual()
    _target(rig, 300)
    await rig.run(25.0)
    rig.runtime.request_stop("operator pressed STOP")
    first = await rig.step()
    assert rig.runtime.manual_target == 0
    assert first.mode is RunMode.ARRET
    assert first.manual is not None
    assert first.manual.target.motor_rpm == 0
    refused = rig.runtime.set_manual_target(_out(300))
    assert isinstance(refused, Err)
    assert isinstance(refused.error, ManualEnding)
    down = await rig.run(40.0)
    _assert_ramp_conforms([300, *_setpoints([first, *down])])
    assert rig.runtime.state is RuntimeState.FINISHED
    assert rig.runtime.mode is RunMode.REPOS
    assert rig.runtime.end_reason is EndReason.OPERATOR_STOP
    assert not rig.drive.is_enabled()
    assert rig.runtime.applied_rpm == 0
    # BENCH: no RECOVERY to sit through, nobody was on board.
    assert down[-1].mode is RunMode.REPOS


async def test_a_stop_requested_before_its_tick_already_refuses_a_target() -> None:
    rig = await _manual()
    rig.runtime.request_stop("stop")
    refused = rig.runtime.set_manual_target(_out(100))
    assert isinstance(refused, Err)
    assert isinstance(refused.error, ManualEnding)


async def test_a_finished_machine_writes_only_a_zero_and_can_be_armed_again() -> None:
    rig = await _manual()
    _target(rig, 120)
    await rig.run(10.0)
    rig.runtime.request_stop("stop")
    await rig.run(20.0)
    assert rig.runtime.state is RuntimeState.FINISHED
    rig.drive.trace.clear()
    await rig.run(2.0)
    # The zero keepalive and the reads: no command word, no speed.
    assert set(rig.drive.trace) <= {"lfrd:0", "lfrd:0:ack", "eta", "eta:ack"}
    # A new, explicit start: from scratch, at target 0.
    again = await rig.runtime.start_manual(Occupancy.BENCH, OPERATOR, CEILING)
    assert is_ok(again)
    assert rig.runtime.manual_target == 0
    assert rig.state() is RuntimeState.RUNNING
    assert rig.runtime.end_reason is None
    snapshots = await rig.run(3.0)
    assert set(_setpoints(snapshots)) == {0}


async def test_an_estop_during_a_ramp_zeroes_now_and_nothing_resumes() -> None:
    rig = await _manual()
    _target(rig, 300)
    await rig.run(8.0)
    assert rig.runtime.applied_rpm > MIN_RUN
    calls = rig.drive.emergency_calls
    rig.runtime.request_estop("web e-stop")
    assert rig.drive.emergency_calls == calls + 1
    assert rig.runtime.applied_rpm == 0
    assert rig.runtime.manual_target == 0
    after = await rig.run(10.0)
    assert set(_setpoints(after)) == {0}
    assert all(snapshot.safety_action is SafetyAction.QUICK_STOP for snapshot in after)
    assert is_ok(rig.runtime.acknowledge(OPERATOR, estop_released=True))
    later = await rig.run(10.0)
    assert set(_setpoints(later)) == {0}
    assert rig.runtime.mode is RunMode.REPOS
    assert rig.runtime.manual_target == 0


async def test_a_comms_loss_goes_silent_and_nothing_ever_resumes() -> None:
    rig = await _manual()
    _target(rig, 200)
    await rig.run(10.0)
    rig.drive.break_comms()
    await rig.run(2.0)
    assert rig.runtime.silent
    assert rig.runtime.standing_action is SafetyAction.GO_SILENT
    rig.drive.trace.clear()
    await rig.run(5.0)
    assert rig.drive.trace == []
    refused = await rig.runtime.start_manual(Occupancy.BENCH, OPERATOR, CEILING)
    assert isinstance(refused, Err)
    assert isinstance(refused.error, AlreadyStarted)
    reset = await rig.runtime.fault_reset()
    assert isinstance(reset, Err)
    assert isinstance(reset.error, ResetUndelivered)
    assert rig.drive.trace == []


async def test_the_manual_session_ends_itself_at_its_limit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(runtime_module, "MANUAL_SESSION_LIMIT", Seconds(20.0))
    rig = await _manual()
    _target(rig, 150)
    await rig.run(25.0)
    assert rig.runtime.end_reason is EndReason.PROGRAMME_COMPLETE
    assert rig.runtime.manual_target == 0
    await rig.run(30.0)
    assert rig.runtime.state is RuntimeState.FINISHED


# =========================================================================
# The verdict still decides
# =========================================================================


async def test_freeze_holds_and_the_ramp_resumes_without_a_banked_jump() -> None:
    rig = await _manual()
    _target(rig, 300)
    await rig.run(6.0)
    held = rig.runtime.applied_rpm
    assert MIN_RUN < held < 300
    rig.runtime.trip_from_thread("rig_freeze", SafetyAction.FREEZE, "under test")
    frozen = await rig.run(20.0)
    assert all(snapshot.safety_action is SafetyAction.FREEZE for snapshot in frozen)
    assert set(_setpoints(frozen)) == {held}
    assert is_ok(rig.runtime.acknowledge(OPERATOR))
    resumed = await rig.run(3.0)
    _assert_ramp_conforms([held, *_setpoints(resumed)])
    assert rig.runtime.applied_rpm > held


async def test_reduce_descends_at_the_motion_rate_whatever_the_target() -> None:
    rig = await _manual()
    _target(rig, 300)
    await rig.run(25.0)
    rig.runtime.trip_from_thread("rig_reduce", SafetyAction.REDUCE, "under test")
    down = await rig.run(30.0)
    _assert_ramp_conforms([300, *_setpoints(down)])
    assert _setpoints(down)[-1] == 0
    turning = [snapshot for snapshot in down if snapshot.setpoint.motor_rpm != 0]
    assert turning
    assert all(snapshot.safety_action is SafetyAction.REDUCE for snapshot in turning)
    # A REDUCE is not a stop while the arm turns: the operator's target is kept.
    assert all(
        snapshot.manual is not None and snapshot.manual.target.motor_rpm == 300
        for snapshot in turning
    )
    # The standstill it reaches is one (ANH-176, decisions of 2026-10-05 and
    # 2026-10-06): a stopped arm never restarts by itself, empty capsule
    # included. The session ends there, latched, and the target is zeroed as
    # after any stop. Before, the target stayed at 300 and the arm went back to
    # it as soon as the REDUCE was acknowledged.
    last = down[-1].safety
    assert last is not None
    assert (last.action, last.rule, last.latched) == (
        SafetyAction.RAMP_DOWN,
        RULE_SESSION_STANDSTILL,
        True,
    )
    assert rig.runtime.manual_target == 0
    assert rig.runtime.end_reason is EndReason.SAFETY_VERDICT


async def test_a_ramp_down_verdict_ends_the_session_at_the_motion_rate() -> None:
    rig = await _manual()
    _target(rig, 300)
    await rig.run(25.0)
    rig.runtime.trip_from_thread("rig_ramp", SafetyAction.RAMP_DOWN, "under test")
    down = await rig.run(40.0)
    _assert_ramp_conforms([300, *_setpoints(down)])
    assert rig.runtime.manual_target == 0
    assert rig.runtime.end_reason is EndReason.SAFETY_VERDICT
    assert _setpoints(down)[-1] == 0


# =========================================================================
# Occupancy
# =========================================================================


async def test_bench_runs_with_the_heart_rate_rules_off_and_every_other_on() -> None:
    """Nobody on board: no ECG at all for two minutes is not a reason to stop a bench test."""
    rig = await _manual()
    _target(rig, 200)
    snapshots = await rig.run(120.0, feed=False)
    assert all(snapshot.safety is None for snapshot in snapshots)
    assert rig.runtime.applied_rpm == 200
    # The attendant rule is still live.
    stale = await rig.run(65.0, feed=False, ping=False)
    assert stale[-1].safety is not None
    assert stale[-1].safety.rule == "attendant_absent"


async def _occupied() -> Rig:
    rig = _rig()
    rig.fed_bpm = Bpm(80)
    rig.feed(Bpm(80))
    started = await _manual(rig, occupancy=Occupancy.OCCUPIED)
    # Six more seconds of readings, so the heart rate's trend is known, as it
    # is on a console whose ECG has been running. With a single reading the
    # first target is refused since ANH-178: it used to be accepted and to wait.
    await started.run(6.0)
    return started


async def test_occupied_needs_a_heart_rate_and_never_rises_without_one() -> None:
    rig = await _occupied()
    _target(rig, 300)
    await rig.run(5.0)
    assert rig.runtime.applied_rpm > MIN_RUN
    # The heart rate disappears: the setpoint stops rising within the tracker's
    # freshness window, well before hr_stale's FREEZE at ten seconds.
    blind = await rig.run(9.0, feed=False)
    plateau = _setpoints(blind)[-1]
    assert plateau < 300
    assert _setpoints(blind)[-20:] == [plateau] * 20
    assert all(snapshot.safety is None for snapshot in blind[:40])
    later = await rig.run(3.0, feed=False)
    assert later[-1].safety is not None
    assert later[-1].safety.rule == RULE_HR_STALE
    assert rig.runtime.manual is not None
    assert rig.runtime.manual.cooldown > 0


async def test_occupied_keeps_its_recovery_after_a_stop() -> None:
    rig = await _occupied()
    rig.runtime.request_stop("stop")
    await rig.run(10.0)
    assert rig.runtime.phase is Phase.RECOVERY
    await rig.run(60.0)
    assert rig.runtime.state is RuntimeState.FINISHED


# =========================================================================
# The resting rate of an occupied session, and hr_drop
# =========================================================================

_EVALUATE: Final = SafetySupervisor.evaluate
"""The supervisor's own evaluation, kept before any test wraps it."""


def _record_observations(monkeypatch: pytest.MonkeyPatch) -> list[SafetyObservation]:
    """Keep every observation a runtime hands its supervisor, exactly as it hands it."""
    recorded: list[SafetyObservation] = []

    def recording(self: SafetySupervisor, observation: SafetyObservation) -> SafetyVerdict | None:
        recorded.append(observation)
        return _EVALUATE(self, observation)

    monkeypatch.setattr(SafetySupervisor, "evaluate", recording)
    return recorded


def _first_hr_drop(rig: Rig, observations: Sequence[SafetyObservation]) -> int | None:
    """The observation on which a fresh supervisor, given these, first finds hr_drop."""
    supervisor = SafetySupervisor(clock=rig.clock, limits=_safety_for(_profile()))
    for index, observation in enumerate(observations):
        _EVALUATE(supervisor, observation)
        if any(verdict.rule == RULE_HR_DROP for verdict in supervisor.live):
            return index
    return None


async def _until(rig: Rig, done: Callable[[], bool], *, within: float) -> None:
    """Tick a second at a time until ``done``, failing the test after ``within`` seconds."""
    for _ in range(round(within)):
        if done():
            return
        await rig.run(1.0)
    assert done(), f"not reached within {within} s"


def _resting(rig: Rig) -> Bpm | None:
    """The resting rate, read through a call so mypy does not narrow one assertion into the next."""
    return rig.runtime.resting_bpm


def _floor(rig: Rig) -> SafetyVerdict | None:
    """The latched floor, read through a call for the same reason as :func:`_resting`."""
    return rig.runtime.floor


async def test_an_occupied_session_measures_its_resting_rate_until_the_arm_first_moves() -> None:
    """The last usable reading before the first movement, frozen there, forgotten at the next start.

    A lower reading later, with the arm brought back to rest inside the same
    session, is a heart recovering from a load: it is not a resting rate.
    """
    rig = await _occupied()
    assert _resting(rig) == 80
    rig.fed_bpm = Bpm(76)
    await rig.run(6.0)
    assert _resting(rig) == 76
    _target(rig, 300)
    await _until(rig, lambda: rig.runtime.applied_rpm > 0, within=5.0)
    rig.fed_bpm = Bpm(70)
    await rig.run(10.0)
    assert _resting(rig) == 76
    _target(rig, 0)
    await _until(rig, lambda: rig.runtime.applied_rpm == 0, within=60.0)
    await rig.run(10.0)
    assert rig.runtime.phase is Phase.HOLD
    assert _resting(rig) == 76
    rig.runtime.request_stop("stop")
    await _until(rig, lambda: rig.runtime.state is RuntimeState.FINISHED, within=120.0)
    assert _resting(rig) == 76
    await _manual(rig, occupancy=Occupancy.OCCUPIED, attest=False)
    assert _resting(rig) is None
    await rig.run(2.0)
    assert _resting(rig) == 70


async def test_an_occupied_session_with_no_usable_rate_before_moving_measures_nothing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Nothing usable at rest: no resting rate, so hr_drop keeps the fall it always had.

    The supervisor is told a manual session with no resting rate, which it
    judges on ``peak - hr_drop_bpm`` alone (``tests/test_safety.py``).
    """
    recorded = _record_observations(monkeypatch)
    rig = _rig(tracker_limits=TrackerLimits(stale_after=Seconds(0.1)))
    rig.fed_bpm = Bpm(80)
    rig.feed(Bpm(80))
    await _manual(rig, occupancy=Occupancy.OCCUPIED)
    await rig.run(3.0, feed=False)
    assert _resting(rig) is None
    assert recorded
    assert all(seen.manual_session and seen.resting_bpm is None for seen in recorded)


async def test_a_bench_session_measures_no_resting_rate(monkeypatch: pytest.MonkeyPatch) -> None:
    """Nobody on board: the heart-rate rules are off, and nothing new is measured."""
    recorded = _record_observations(monkeypatch)
    rig = _rig()
    rig.fed_bpm = Bpm(80)
    await _manual(rig)
    _target(rig, 200)
    await rig.run(10.0)
    assert _resting(rig) is None
    assert recorded
    assert all(
        seen.manual_session and seen.resting_bpm is None and not seen.heart_rate_supervised
        for seen in recorded
    )


async def test_a_programme_still_measures_its_resting_rate_in_baseline_only(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A programme is not a manual session, and a stop after BASELINE measures nothing again."""
    recorded = _record_observations(monkeypatch)
    rig = await _running_rig()
    assert _resting(rig) == 82
    rig.runtime.request_stop("stop")
    rig.fed_bpm = Bpm(60)
    await rig.run(20.0)
    assert _resting(rig) == 82
    assert recorded
    assert not any(seen.manual_session for seen in recorded)


async def test_a_collapse_after_an_operator_stop_ends_an_occupied_session_as_a_programme_would(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """RECOVERY after STOP: 15 bpm under the resting rate measured before moving ends the session.

    The heart had come back to 85 bpm; the fall to 65 is 20 bpm, short of the
    unconditional 25, and a manual session with no resting rate goes on.
    Replayed through a fresh supervisor, the very observations this session
    produced end a programme on the same tick, and never a manual session
    without a resting rate.
    """
    recorded = _record_observations(monkeypatch)
    rig = await _occupied()
    assert _resting(rig) == 80
    _target(rig, 300)
    for bpm in range(81, 91):
        rig.fed_bpm = Bpm(bpm)
        await rig.run(4.0)
    assert rig.runtime.applied_rpm > 0
    rig.runtime.request_stop("stop")
    for bpm in range(89, 84, -1):
        rig.fed_bpm = Bpm(bpm)
        await rig.run(4.0)
    await _until(rig, lambda: rig.runtime.phase is Phase.RECOVERY, within=60.0)
    await rig.run(35.0)
    assert _floor(rig) is None
    rig.fed_bpm = Bpm(65)
    await rig.run(15.0)
    floor = _floor(rig)
    assert floor is not None
    assert floor.rule == RULE_HR_DROP
    assert "below the 65 bpm the remaining load (0% of the recent peak) explains" in floor.detail
    observations = tuple(recorded)
    manual = _first_hr_drop(rig, observations)
    assert manual is not None
    assert observations[manual].now == floor.since
    programme = tuple(replace(seen, manual_session=False) for seen in observations)
    assert _first_hr_drop(rig, programme) == manual
    before = tuple(replace(seen, resting_bpm=None) for seen in observations)
    assert _first_hr_drop(rig, before) is None


# =========================================================================
# Fault reset
# =========================================================================


async def _faulted_after_a_session() -> Rig:
    """A drive fault during a manual session: RAMP_DOWN latched, the shaft brought down."""
    rig = await _manual()
    _target(rig, 200)
    await rig.run(20.0)
    rig.drive.inject_fault(DriveFault.MOTOR_OVERLOAD)
    await rig.run(15.0)
    # The stage dropped at speed: the ending lasts the coast-down hold (ANH-92).
    left = rig.runtime.coast_hold_remaining(rig.clock.monotonic())
    assert left is not None
    await rig.run(left + 0.4)
    assert rig.runtime.phase is Phase.DONE
    assert rig.runtime.applied_rpm == 0
    return rig


async def test_a_fault_is_reset_on_request_then_acknowledged_then_the_console_is_at_rest() -> None:
    rig = await _faulted_after_a_session()
    runtime = rig.runtime
    # The run command could not be removed from a faulted drive: still ENDING.
    assert runtime.state is RuntimeState.ENDING
    assert runtime.mode is RunMode.ARRET
    # Any OTHER verdict must be acknowledged first.
    runtime.request_estop("web e-stop")
    behind = await runtime.fault_reset()
    assert isinstance(behind, Err)
    assert isinstance(behind.error, ResetBehindVerdict)
    assert behind.error.verdict.rule == "operator_estop"
    assert ControlWord.FAULT_RESET not in rig.drive.commands
    assert is_ok(runtime.acknowledge(OPERATOR, estop_released=True))
    await rig.run(0.2)
    # drive_fault itself stands, and re-latches while the drive shows FAULT:
    # it is acknowledged AFTER the reset, not before.
    assert runtime.standing is not None
    assert runtime.standing.rule == RULE_DRIVE_FAULT
    assert (await runtime.fault_reset()) == Ok(None)
    assert _last_command(rig) is ControlWord.FAULT_RESET
    assert rig.state() is RuntimeState.FINISHED
    await rig.run(0.2)
    assert _last_command(rig) is ControlWord.SHUTDOWN
    assert rig.drive.state is FakeState.READY
    assert _mode(rig) is RunMode.REPOS
    refused = await runtime.start_manual(Occupancy.BENCH, OPERATOR, CEILING)
    assert isinstance(refused, Err)
    assert isinstance(refused.error, SafetyStanding)
    assert is_ok(runtime.acknowledge(OPERATOR))
    assert is_ok(await runtime.start_manual(Occupancy.BENCH, OPERATOR, CEILING))


async def test_a_fault_reset_while_motion_is_commanded_is_refused() -> None:
    rig = await _manual()
    refused = await rig.runtime.fault_reset()
    assert refused == Err(ResetWhileCommanded(state=RuntimeState.RUNNING, phase=Phase.HOLD))


async def test_a_healthy_drive_has_no_fault_to_reset() -> None:
    rig = _rig()
    never_read = await rig.runtime.fault_reset()
    assert never_read == Err(NoFaultToReset(None))
    await rig.run(1.0)
    healthy = await rig.runtime.fault_reset()
    assert healthy == Err(NoFaultToReset(DriveState.SWITCH_ON_DISABLED))


async def test_a_fault_on_a_turning_shaft_is_not_reset() -> None:
    """You cannot reset your way out of a spinning mass.

    The idle console now latches ``drive_precommanded`` the moment it sees a
    shaft turning that nobody commanded (the failure matrix's idle-console
    defect), so this reaches the shaft check only after that verdict has been
    acknowledged by name and the stop has run its course - with a drive that
    lost torque and is coasting (a FAULT with no ramp-down reaction), which is
    what keeps it turning that long.
    """
    rig = _rig(state=FakeState.FAULT, rpm=MotorRpm(600))
    await rig.run(0.6)
    behind = await rig.runtime.fault_reset()
    assert isinstance(behind, Err)
    assert isinstance(behind.error, ResetWhileCommanded)
    await rig.run(6.0)
    standing = rig.runtime.standing
    assert standing is not None
    assert standing.rule == RULE_DRIVE_PRECOMMANDED
    assert is_ok(rig.runtime.acknowledge(OPERATOR))
    refused = await rig.runtime.fault_reset()
    assert isinstance(refused, Err)
    assert isinstance(refused.error, ShaftStillTurning)


async def test_an_idle_faulted_drive_is_reset_on_request_and_the_write_can_fail() -> None:
    rig = _rig()
    rig.drive.inject_fault(DriveFault.MOTOR_OVERLOAD)
    await rig.run(1.0)
    rig.drive.command_errors[ControlWord.FAULT_RESET] = CommTimeout(after=Seconds(0.1))
    undelivered = await rig.runtime.fault_reset()
    assert isinstance(undelivered, Err)
    assert isinstance(undelivered.error, ResetUndelivered)
    del rig.drive.command_errors[ControlWord.FAULT_RESET]
    rig.drive.command_errors[ControlWord.SHUTDOWN] = CommTimeout(after=Seconds(0.1))
    assert (await rig.runtime.fault_reset()) == Ok(None)
    await rig.run(1.0)
    assert rig.drive.state is FakeState.SWITCH_ON_DISABLED
    assert rig.runtime.mode is RunMode.REPOS


async def test_a_runtime_that_went_silent_between_the_two_words_never_sends_the_second() -> None:
    rig = _rig()
    rig.drive.inject_fault(DriveFault.MOTOR_OVERLOAD)
    await rig.run(1.0)
    assert (await rig.runtime.fault_reset()) == Ok(None)
    rig.runtime.trip_from_thread("rig_silent", SafetyAction.GO_SILENT, "under test")
    rig.clock.advance(Seconds(0.1))
    await rig.runtime.tick(rig.now)
    assert rig.runtime.silent
    rig.drive.trace.clear()
    await rig.run(1.0)
    assert rig.drive.trace == []


# =========================================================================
# The raw LFT code
# =========================================================================


def test_the_raw_lft_code_survives_into_the_report() -> None:
    """LFT = 5 was seen after a comm loss on the bench: the number is what is shown."""
    status = DriveStatus(
        state=DriveState.FAULT,
        status_word=StatusWord(0x0038),
        setpoint_echo_rpm=MotorRpm(0),
        output_rpm=MotorRpm(0),
        current=Amperes(0.0),
        fault=DriveFault.UNKNOWN,
        fault_code=RawRegister(5),
    )
    report = status_fault_report(status)
    assert report is not None
    assert report.raw_code == 5
    no_code = status_fault_report(replace(status, fault_code=None))
    assert no_code is None


async def test_a_tick_too_short_to_pay_for_an_rpm_moves_nothing() -> None:
    """The allowance accrues across ticks: a 20 ms tick buys nothing and loses nothing."""
    rig = await _manual()
    await rig.run(1.0)
    _target(rig, 300)
    rig.clock.advance(Seconds(0.02))
    await rig.runtime.tick(rig.now)
    assert rig.runtime.applied_rpm == 0
    after = await rig.run(1.0)
    _assert_ramp_conforms([0, *_setpoints(after)])
    assert rig.runtime.applied_rpm > MIN_RUN


def test_a_forwarded_presence_never_moves_the_record_backwards() -> None:
    rig = _rig()
    rig.runtime.note_presence(rig.now)
    first = rig.now
    rig.clock.advance(Seconds(5.0))
    rig.runtime.note_presence(first)  # a late, older ping
    rig.runtime.note_presence(rig.now)
    assert rig.runtime.presence_ping() >= rig.now


def _bogus_state(_self: TrainingRuntime) -> RuntimeState:
    return cast("RuntimeState", "bogus")


async def test_a_runtime_state_that_is_not_one_fails_loudly_in_the_mode(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    rig = _rig()
    monkeypatch.setattr(TrainingRuntime, "state", property(_bogus_state))
    with pytest.raises(AssertionError):
        _ = rig.runtime.mode


@pytest.mark.parametrize(
    "fault", [DriveFault.OVERCURRENT, DriveFault.MOTOR_SHORT_CIRCUIT, DriveFault.SAFETY_FUNCTION]
)
async def test_a_fault_that_is_not_resettable_is_never_reset_from_the_console(
    fault: DriveFault,
) -> None:
    """Short circuits, the drive's own hardware, STO: power off and inspect, never a click.

    The fault still latched drive_fault and stopped the machine exactly as any
    other; only the reset is refused, with the mnemonic the drive is showing.
    """
    assert not fault.resettable
    rig = _rig()
    rig.drive.inject_fault(fault)
    await rig.run(1.0)
    refused = await rig.runtime.fault_reset()
    assert isinstance(refused, Err)
    assert isinstance(refused.error, ResetForbidden)
    report = refused.error.report
    assert report is not None
    assert report.fault is fault
    assert ControlWord.FAULT_RESET not in rig.drive.commands
    text = describe_reset_refusal(refused.error)
    assert fault.mnemonic in text
    assert "non rearmable" in text


async def test_a_fault_whose_code_was_not_read_counts_as_not_resettable() -> None:
    """No LFT code: nothing says the fault is benign, so it is not reset."""
    rig = _rig(state=FakeState.FAULT)
    await rig.run(1.0)
    refused = await rig.runtime.fault_reset()
    assert isinstance(refused, Err)
    assert refused.error == ResetForbidden(None)
    assert "inconnu" in describe_reset_refusal(refused.error)


async def test_a_start_excuses_the_gap_its_arming_exchanges_leave(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Arming the real drive takes longer than a stall: the supervisor is told, once a start."""
    excused: list[SafetySupervisor] = []

    def note(supervisor: SafetySupervisor) -> None:
        excused.append(supervisor)

    monkeypatch.setattr(SafetySupervisor, "excuse_tick_gap", note)
    await _manual()
    assert len(excused) == 1
