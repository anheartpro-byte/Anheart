/**
 * The stable error codes of the functions the dashboard calls, in one place.
 *
 * Convex masks the text of a plain `Error` in production: the site would only
 * show a generic sentence with a request reference. A `ConvexError` reaches
 * the browser as it is thrown. A refusal is therefore a `ConvexError` whose
 * data is one of the codes below, never a sentence: the site translates the
 * code (`errors.<code>` in `messages/fr.json` and `messages/en.json`, read by
 * `lib/feedback.ts`). `convex/errors.test.ts` checks that every code has both
 * translations, that no translation is left without its code, and that no
 * backend source throws a code missing from this table.
 *
 * The codes of the machine API (the Raspberry Pi's HTTP routes) are another
 * list, shared with the Pi: `contracts/machine-api.json`, read by
 * `convex/lib/contract.ts`.
 *
 * Each entry is the code and what it means, in English, for whoever reads the
 * server's logs or this file. What the user reads is the translation.
 */
import { ConvexError } from "convex/values";

export const DASHBOARD_ERRORS = {
  // The caller's sign-in (`requireAuth`, `getCurrentUserOrThrow`, ANH-90).
  not_authenticated:
    "The call carries no valid Clerk token: the visitor is signed out, or the session expired.",
  account_not_registered:
    "The Clerk account has no profile on the server: not created yet by the webhook, or deleted.",

  // The organisation of the call (`organizationFromClaims`, `sessionOf`),
  // also the values `users.getCurrentUser` returns as `organizationAccess`.
  no_active_organization:
    "The token names no active organisation while ANHEART_ORG_ID is set.",
  organization_not_synchronized:
    "The token's organisation is not, or no longer, known to the server.",
  unknown_organization_role:
    "The token's organisation role is none of admin, gestionnaire and patient.",
  malformed_organization_claim: "The token's org_id is not a string.",
  no_organization:
    "The account has no organisation, or no active membership in its main one.",

  // The caller's account and organisation.
  not_authorized: "The caller's role does not allow this call.",
  profile_pending:
    "The account's profile is waiting for Clerk: the call can be retried shortly.",
  profile_reconciliation_required:
    "Two profiles claim the same person: an administrator must review them.",
  roles_managed_in_clerk:
    "Roles are changed in Clerk Organizations once ANHEART_ORG_ID is set.",
  shared_profile_admin_only:
    "The profile belongs to several organisations: only an Anheart administrator may change it.",
  organization_not_found:
    "The organisation does not exist, or was deleted in Clerk.",
  rate_limited:
    "The account is over its write limit: retry later. Thrown by `limitUser` (convex/lib/rateLimits.ts) as `{code, message, retryAfterMs}`.",

  // Accounts, patients and gestionnaires.
  user_not_found: "The account does not exist (any more).",
  user_not_managed: "The caller does not manage this account.",
  patient_not_managed: "The caller does not manage this patient.",
  fitness_answers_invalid:
    "The answers do not match the current questionnaire.",
  questionnaire_outdated: "The questionnaire version is not current.",
  fitness_assessment_not_found:
    "The fitness assessment does not exist or is outside the caller's scope.",
  fitness_self_validation:
    "A passenger cannot validate their own fitness assessment.",
  fitness_assessment_superseded:
    "A newer fitness assessment has been submitted.",
  fitness_already_validated:
    "This fitness assessment has already been validated.",
  invalid_validity: "The fitness validity date is missing or invalid.",
  fitness_notes_too_long: "Fitness review notes exceed 1000 characters.",
  consent_text_outdated: "The consent text version is not current.",
  consent_not_active: "No active consent exists to withdraw.",
  rider_not_fit: "The rider has no current, validated fit assessment.",
  fitness_expired: "The rider's fitness assessment has expired.",
  consent_missing: "The rider has no active consent for the current text.",
  cannot_delete_self: "An account cannot delete itself.",
  only_patients_deletable: "A gestionnaire deletes patient accounts only.",
  not_a_patient:
    "The account is not a patient of the organisation the link would live in.",
  gestionnaire_not_found: "The gestionnaire account does not exist here.",
  not_a_gestionnaire:
    "The account is not a gestionnaire of the organisation concerned.",
  gestionnaire_self_only: "A gestionnaire may only add or remove themselves.",
  gestionnaire_already_assigned: "The gestionnaire already has this link.",
  gestionnaire_not_assigned: "The gestionnaire has no such link.",

  // Machines.
  machine_not_found:
    "The machine does not exist, belongs to another organisation, or was deleted.",
  machine_not_managed: "The caller does not manage this machine.",
  machine_in_session: "The machine is in a session: it cannot be deleted.",
  machine_has_pending_session:
    "A session waits for this machine: it cannot be deleted before it is cancelled.",
  machine_not_deleted:
    "The machine is not deleted: there is nothing to restore.",
  last_gestionnaire:
    "The caller is the machine's only gestionnaire: they cannot leave it.",

  // One session at a time (ANH-144). Thrown by `launchAutoSession`.
  rider_busy:
    "The rider already has a session waiting, running, or interrupted on a machine silent since, on any machine: one at a time. Also an arming refusal (below).",
  machine_busy:
    "The machine already has a session waiting, running, or interrupted while it is silent: one at a time. Also the arming refusal of a bench launch (ANH-250).",

  // A bench session launched from the dashboard (`training.launchBenchSession`, ANH-250).
  bench_launch_staff_only:
    "A bench session names no rider: only an admin or a gestionnaire of the machine launches one.",
  machine_contract_too_old:
    "The machine's console has not announced contract 1.9 or later: it cannot read a bench launch.",
  invalid_ballast_mass:
    "A ballast mass is a number of kg greater than 0 and at most MAX_BALLAST_KG (200).",
  notes_too_long: "The notes are longer than MAX_LAUNCH_NOTES (500) characters.",

  // The speed of a bench session set from the dashboard (`training.setBenchTarget`, contract 1.19).
  bench_target_not_running:
    "A speed is set only on a bench session launched from the dashboard that its machine has started and not ended.",
  invalid_bench_target:
    "A bench target is a whole number of motor rpm from 0 to MAX_BENCH_TARGET_MOTOR_RPM (1380).",
  machine_contract_too_old_for_target:
    "The machine's console has not announced contract 1.19 or later: it does not read a speed set from the dashboard.",

  // Launches refused when their machine arms them (ANH-144): the codes of
  // `ARMING_REFUSALS` (convex/training.ts), `rider_busy` above among them.
  // Never thrown at the dashboard: each is the `endCode` of the failed
  // session, which the site words with its translation, and a code of the
  // machine API (contracts/machine-api.json, `arming_refusals`).
  expired_before_start:
    "End code: the machine did not confirm the start within PENDING_SESSION_TTL_S of the launch. A console that arms before confirming may have started.",
  machine_deleted_before_start:
    "End code: the machine was deleted while the launch waited.",
  organization_changed_before_start:
    "End code: the machine left the session's organisation while the launch waited.",
  right_revoked_before_start:
    "End code: whoever launched could no longer launch it, or the rider is no longer a member, when it was checked again.",
  age_refused_before_start:
    "End code: the rider's birth year is no longer known, or gives less than the minimum age.",
  hr_max_changed_before_start:
    "End code: the rider's max heart rate is no longer the one the launch gave the machine.",
  programme_changed:
    "End code (contract 1.12): the programmes the machine held when it armed the launch were no longer those it was made from, or could not be checked against them. Launch it again.",

  // The console's operators and tablets (ANH-152).
  invalid_operator_code:
    "A console code is 6 to 12 digits, neither one digit repeated nor a run up or down.",
  operator_not_enabled:
    "The caller is enabled as an operator on no machine of their organisation: there is no code to set.",
  operator_not_eligible:
    "Only an active admin or gestionnaire of the machine's organisation can be enabled as its operator.",
  machine_operator_not_found:
    "This account is not an operator of the machine, or the machine is not one the caller administers.",
  too_many_operators: "The machine already has the most operators its console reads.",
  invalid_device_name: "A tablet's name is 1 to 100 characters.",
  too_many_devices: "The machine already has the most tablets its console reads.",
  machine_device_not_found:
    "The tablet does not exist, or belongs to a machine the caller does not administer.",

  // Machine keys (ANH-165).
  machine_key_not_found:
    "The machine key does not exist, or belongs to a machine the caller does not administer.",
  invalid_key_overlap:
    "The overlap of a new machine key is not a whole number of minutes between 0 and 10080 (7 days).",
  invalid_key_expiry:
    "The lifetime of a new machine key is not a whole number of minutes between 60 (one hour) and 5256000 (ten years).",

  // Pairing codes (ANH-115).
  pairing_serial_missing:
    "The machine's registry holds no Pi serial number, or not one a console can send: a pairing code serves one Pi.",
  pairing_serial_in_use:
    "Another machine has an open pairing code for the same Pi serial number: revoke it, or let it expire.",

  // Patient invitations.
  invalid_invitation:
    "The name or the e-mail address of the invitation is not valid.",
  invitation_unavailable:
    "The invitation cannot be created for this caller and this address.",
  invitation_failed: "Clerk did not confirm that the invitation was sent.",

  // Launch rights and physiology (convex/training.ts, ANH-90).
  launch_right_patients_only:
    "A launch right is granted to a patient of the machine's organisation: staff launch without one.",
  invalid_hr_max: "A max heart rate is a whole number of bpm, from 100 to 220.",
  invalid_birth_year:
    "A birth year is a whole number that gives an age from 10 to 100.",

  // A launch from the dashboard (`training.launchAutoSession`).
  launch_for_self_only: "A patient launches a session for themselves only.",
  launch_right_missing:
    "The patient holds no launch right on this machine, in its organisation.",
  machine_offline:
    "The machine is offline (no heartbeat for LIVE_FRESH_MS): it cannot take a launch.",
  rider_not_allowed:
    "The rider is not an active member of the machine's organisation.",
  programs_disabled:
    "The machine's auto programmes are disabled: no auto session can be launched on it.",
  medical_parameters_unavailable:
    "No signed medical parameters version is registered on the server, so auto launches are refused.",
  medical_parameters_unsigned:
    "The machine's medical parameters are unsigned: it is in bench mode only, with no programmed session or person on board.",
  medical_parameters_unannounced:
    "The machine's programmes are enabled, but its last heartbeat announced no readable medical parameters version: no auto session is launched on it until one does (ANH-235).",
  programme_not_on_machine:
    "The programme is not, or no longer, among the machine's programmes.",
  rider_hr_max_missing:
    "The rider has neither a usable max heart rate nor a birth year.",
  zone_above_ceiling:
    "The programme's zone exceeds the current medical ceiling for the rider's max heart rate.",
  hard_max_above_hr_max:
    "The programme's hard maximum is above the rider's max heart rate.",
  rider_birth_year_missing: "The rider's birth year is not set.",
  rider_too_young:
    "The rider is younger than the minimum age in the current medical parameters version.",
  invalid_duration: "A duration is a positive number of seconds.",
  duration_above_programme:
    "A launch may shorten the programme's total duration, never lengthen it.",

  // Sessions.
  session_not_found:
    "The session does not exist, or belongs to another organisation.",
  session_not_managed: "The caller may not stop this session.",

  // The rider's feedback after a session (convex/sessionFeedback.ts, ANH-146).
  // No refusal names a value given.
  feedback_rider_only:
    "Only the session's rider gives or changes its feedback from the site.",
  feedback_not_eligible:
    "The session had no one on board (bench session, or the retired recording mode): it takes no feedback.",
  feedback_session_not_ended:
    "The session is not over: its feedback opens at its end.",
  feedback_window_closed:
    "More than EDIT_WINDOW_MS (24 h) have passed since the session's end: its feedback can no longer be given or changed.",
  feedback_invalid:
    "The feedback is not of the scale: whole scores from 0 to 10, a comfort of the list, 500 characters of text at most.",

  // The register of released versions (convex/softwareReleases.ts).
  invalid_release_version: "The version is not <component>-X.Y.Z.",
  validation_level_required: "A Pi version needs a validation level.",
  validation_level_pi_only: "Only a Pi version carries a validation level.",
  invalid_release_date: "The release date is not a positive number of ms.",
  release_notes_too_long: "The notes are longer than MAX_NOTES_LENGTH.",
  level_change_needs_notes:
    "Changing the validation level of a recorded version needs notes.",

  // The machine registry (convex/machineRegistry.ts, ANH-147).
  invalid_registry_field: "A machine registry field has an invalid value.",
  contact_not_in_organization:
    "A contact is not an active member of the machine's organisation.",
  unknown_software_version: "The Pi software version is not registered.",
  unknown_medical_parameters_version:
    "The medical parameters version is not registered.",
  invalid_registry_file:
    "The attachment is missing, invalid, too old or already referenced.",
  invalid_drive_parameters:
    "A drive sheet's values are not whole tenths inside the keypad's ranges, or LSP <= HSP <= tFr does not hold (ANH-115).",
  validation_level_not_next:
    "A review must grant exactly the next validation level.",
  validation_level_not_lower:
    "The target validation level must be lower than the current level.",
  downgrade_reason_required:
    "Lowering validation requires a reason of 3 to 500 characters.",
  occupied_requires_signed_medical_parameters:
    "Occupied validation requires a production medical key and a medical parameters version.",
  machine_validation_insufficient:
    "The machine's validation level does not permit this configuration.",

  // The machine configuration (convex/machineConfigs.ts, ANH-141).
  invalid_machine_config:
    "The console would refuse the configuration. Thrown as `{code, message, problems}`, each problem `{key, detail}` in the console's words.",
  machine_config_not_found:
    "The configuration revision does not exist, or its machine is deleted or out of the caller's reach.",
  machine_config_wrong_status:
    "The revision is not in the state this step starts from.",
  machine_config_unchanged:
    "The revision is the one the machine is already sent.",
  machine_config_keys_not_allowed:
    "An organisation admin proposes or approves only the machine's name and location.",
  machine_config_self_approval:
    "A revision that changes a safety key is approved by another Anheart admin than its author.",
  machine_config_safety_needs_admins:
    "A revision that changes a safety key is proposed by an Anheart admin: an organisation admin's cannot be approved.",
  machine_config_stale:
    "The values were edited from another revision than the one in force now: reload them before proposing.",
  machine_config_reason_required:
    "Rejecting a revision requires a reason of 3 to 500 characters.",

  // The programme catalogue (convex/programmes.ts, ANH-137).
  programme_not_found: "The programme does not exist.",
  programme_wrong_status:
    "The programme is not in the state this transition starts from.",
  programme_refused:
    "The Pi's validation refuses the programme. Thrown as `{code, message, violations}`, `message` being the Pi's own (`detail` in plan.py).",
  programme_id_taken: "Another programme already has this profile id.",
  programme_self_validation:
    "The author of a draft, or its last writer, cannot validate it: another Anheart admin must.",
  programme_medical_version_unavailable:
    "No medical parameters version is registered, as in production until ANH-98: no programme can be validated.",
  programme_medical_version_not_current:
    "The draft was checked against a medical parameters version that is not the current one: save it again.",
  programme_simulation_report_missing:
    "No simulation report is attached to the draft.",
  programme_catalog_too_large:
    "Published, the programme would make the signed catalogue larger than a console reads (ANH-138): retire one first.",
  invalid_medical_signoff:
    "The medical signature needs a signer (1 to 200 characters), a past date and a note of at most 1000 characters.",

  // Alerts to the gestionnaires (convex/notifications.ts).
  notification_not_found:
    "The notification does not exist, or is not the caller's in this organisation.",

  // The incident register (convex/incidents.ts, ANH-145).
  incident_open:
    "A high-severity incident of the machine is open or analysed: no programmed session is launched or armed there until an Anheart admin closes it. Thrown by `launchAutoSession`; also an arming refusal (contract 1.10).",
  drive_intervention_required:
    "A drive fault the console does not reset (`manual_reset_only` in contracts/drive-faults.json) closes the machine's programmed sessions until its incident is closed and an `intervention` logbook entry names it (ANH-149). Thrown by `launchAutoSession`; also an arming refusal (contract 1.16). A bench session stays possible.",
  incident_not_found:
    "The incident does not exist, or concerns a machine the caller does not reach.",
  incident_closed: "The incident is closed: it is no longer analysed.",
  invalid_logbook_entry:
    "A logbook entry's line is under 3 or over 200 characters, its details under 3 or over 2000, its date in the future or before the machine existed, or it names an incident without being an intervention.",
  invalid_logbook_file:
    "The attachment is not a PDF, JPEG or PNG of at most 10 MiB uploaded within the hour, or it is already attached to an entry.",
  logbook_kind_not_allowed:
    "The caller may not write this kind of entry: an Anheart admin writes interventions, calibrations, parts replaced and notes, an org_admin of the machine's organisation notes only; the server writes the others.",
  logbook_incident_mismatch:
    "The incident named by an intervention does not exist, or is not one of this machine.",
  incident_text_required:
    "Analysing or closing an incident requires its cause and its action, each of 1 to INCIDENT_TEXT_MAX (2000) characters.",
} as const satisfies Record<string, string>;

/** A stable error code of the dashboard's functions. */
export type DashboardErrorCode = keyof typeof DASHBOARD_ERRORS;

export const DASHBOARD_ERROR_CODES = Object.keys(
  DASHBOARD_ERRORS,
) as DashboardErrorCode[];

/**
 * The refusal to throw: `throw refusal("machine_not_found")`. Its data is the
 * code alone, which Convex sends to the browser as it is.
 */
export function refusal(code: DashboardErrorCode): ConvexError<string> {
  return new ConvexError<string>(code);
}
