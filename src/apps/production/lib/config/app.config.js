/**
 * Production app settings (ims_app_config).
 * Settings → App Configuration → Production
 */

export const PRODUCTION_APP_CONFIG_KEYS = Object.freeze({
  MAINTAIN_JOBCARD_TOOLING_REQUIRED: "production_maintain_jobcard_tooling_required",
  MAINTAIN_JOBCARD_FINISH_VALIDATION: "production_maintain_jobcard_finish_validation",
  /** Off until Production Entry is stable; then turn on to enforce Complete vs PE qty. */
  COMPLETE_QTY_GATE_ENABLED: "production_complete_qty_gate_enabled",
  COMPLETE_QTY_TOLERANCE_PCT: "production_complete_qty_tolerance_pct",
  PE_LOCK_I4_QTY: "production_pe_lock_i4_qty",
  ENABLE_DROPDOWN_SELECT: "enable_dropdown_select",
});

export const PRODUCTION_APP_CONFIG_SECTION = Object.freeze({
  id: "production",
  scope: "production",
  title: "Application settings",
  description: "Production app-level options.",
});

const scope = "production";
const section = "production";

export const PRODUCTION_APP_CONFIG_DEFINITIONS = Object.freeze([
  {
    key: PRODUCTION_APP_CONFIG_KEYS.MAINTAIN_JOBCARD_TOOLING_REQUIRED,
    scope,
    section,
    label: "Maintain Job Card — tooling required",
    value_type: "boolean",
    description:
      "Enabled (true) = process plan cannot be saved until tooling is Yes in Production → Tooling. Disabled (false) = tooling not required at save.",
  },
  {
    key: PRODUCTION_APP_CONFIG_KEYS.MAINTAIN_JOBCARD_FINISH_VALIDATION,
    scope,
    section,
    label: "Maintain Job Card — Finish Process validation",
    value_type: "boolean",
    description:
      "Enabled (true) = Prime + Finish Process must be saved/approved. Disabled (false) = only Prime Process is checked (Finish not required to create Job Card).",
  },
  {
    key: PRODUCTION_APP_CONFIG_KEYS.COMPLETE_QTY_GATE_ENABLED,
    scope,
    section,
    label: "Job Card Complete — check Production Entry qty",
    value_type: "boolean",
    description:
      "Off (now) = Complete ignores Production Entry qty. On (later) = when PE rows exist for JC/process, Complete requires produced qty within the tolerance % of plan qty. No PE rows yet → still not blocked.",
  },
  {
    key: PRODUCTION_APP_CONFIG_KEYS.COMPLETE_QTY_TOLERANCE_PCT,
    scope,
    section,
    label: "Job Card Complete — qty tolerance (%)",
    value_type: "number",
    min: 0,
    max: 100,
    description:
      "Used only when “check Production Entry qty” is On. Produced qty must be within ±% of JC plan qty. Example: plan 1000 + 1% ⇒ 990–1010.",
  },
  {
    key: PRODUCTION_APP_CONFIG_KEYS.PE_LOCK_I4_QTY,
    scope,
    section,
    label: "PE — lock Total Production when I4 qty",
    value_type: "boolean",
    description: "On = I4 qty locks Total Production. Off = still editable.",
  },
  {
    key: PRODUCTION_APP_CONFIG_KEYS.ENABLE_DROPDOWN_SELECT,
    scope,
    section,
    label: "PE — dropdown select",
    value_type: "boolean",
    description:
      "On = searchable dropdown plus scan and type where enabled on device. Off = hide dropdown; scan and type only.",
  },
]);

export const PRODUCTION_APP_CONFIG_SEEDS = Object.freeze({
  [PRODUCTION_APP_CONFIG_KEYS.MAINTAIN_JOBCARD_TOOLING_REQUIRED]: "false",
  [PRODUCTION_APP_CONFIG_KEYS.MAINTAIN_JOBCARD_FINISH_VALIDATION]: "true",
  [PRODUCTION_APP_CONFIG_KEYS.COMPLETE_QTY_GATE_ENABLED]: "false",
  [PRODUCTION_APP_CONFIG_KEYS.COMPLETE_QTY_TOLERANCE_PCT]: "1",
  [PRODUCTION_APP_CONFIG_KEYS.PE_LOCK_I4_QTY]: "false",
  [PRODUCTION_APP_CONFIG_KEYS.ENABLE_DROPDOWN_SELECT]: "false",
});
