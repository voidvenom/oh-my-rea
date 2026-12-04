import { normalized } from "./render.js";
import {
  probeSandboxBackends,
  type SandboxBackendId,
  type SandboxBackendPreference,
  type SandboxProbeSummary,
} from "./sandbox.js";
import { asArray, asRecord, asString } from "./values.js";

export type ExecutionMode = "normal" | "plan" | "sandbox";
export const EXECUTION_MODES = ["normal", "plan", "sandbox"] as const;

export const parseExecutionMode = (
  raw: string | null | undefined,
): ExecutionMode | null => {
  const clean = (raw ?? "").trim().toLowerCase();
  if (clean === "normal" || clean === "plan" || clean === "sandbox") {
    return clean;
  }
  return null;
};

export interface PolicyDecision {
  readonly allowed: boolean;
  readonly mode: ExecutionMode;
  readonly reason: string | null;
  readonly code: string | null;
}

export interface PolicySummary {
  readonly mode: ExecutionMode;
  readonly offline: boolean;
  readonly read_only: boolean;
  readonly network: "host" | "none";
  readonly isolation_backend: SandboxBackendId | null;
  readonly isolation_active: boolean;
  readonly sandbox_preference: SandboxBackendPreference;
  readonly sandbox_reason: string | null;
}

const PLAN_ALLOW_REA_TOOLS: ReadonlySet<string> = new Set([
  "open_binary",
  "binary_session",
  "get_evidence_bundle",
  "list_unknowns",
  "verify_unknown_resolution",
  "search_guidance",
  "guided_workflows",
  "read_guidance_section",
  "inspect_analysis_settings",
  "evaluate_reconstruction_coverage",
  "inspect_native_api",
  "trace_call_path",
  "trace_feature",
  "build_call_path",
  "compare_functions",
  "compare_artifacts",
  "match_native_functions",
  "get_navigation_context",
  "inspect_address_context",
]);

const SANDBOX_ALLOW_REA_TOOLS: ReadonlySet<string> = new Set([
  ...PLAN_ALLOW_REA_TOOLS,
  "close_binary",
  "open_bundle_resources",
  "reset_investigation",
  "record_unknown",
  "update_unknown",
  "export_evidence_bundle",
  "import_evidence_bundle",
]);

/** Dynamic/device/browser/host-executing tools denied in BOTH `plan` and `sandbox` modes. */
const ALWAYS_HOST_DYNAMIC_OR_MUTATING_RE =
  /^(?:start_|stop_|capture_|observe_|instrument_|load_|unload_|resume_|act_|execute_|install_|uninstall_|push_|pull_|check_build_task$|measure_build_task$|mark_build_checkpoint$|export_build_environment$|close_build_computer$|collect_adb_bugreport$|open_jeb_project$|cutter_command$|gdb_console$|rizin_debug_command$|list_adb_|inspect_adb_|read_adb_|resolve_adb_|list_browser_|inspect_web_|analyze_web_|discover_webmcp_|list_electron_|inspect_electron_page$|list_javascript_runtime_|list_frida_|list_cutter_)/;

/** Additional mutating/export/annotation tools denied in `plan` mode. */
const PLAN_ONLY_DENY_RE =
  /^(?:open_bundle_resources$|reset_investigation$|extract_|export_|import_|set_|unset_|annotate_|define_|update_|record_|decompile_all$|recover_|goto_)/;

/** Safe static prefixes allowed in `plan` mode when REA did not declare dynamic/mutating effects. */
const PLAN_STATIC_FALLBACK_RE =
  /^(?:inspect_|search_|list_|read_|analyze_|procedure_|xrefs$|address_|binary_overview$|batch_decompile$|get_call_graph$|get_objc_|find_xrefs_|demangle_|decode_|identify_|trace_dylib_|trace_android_|compare_|verify_|resolve_|comment$|inline_comment$|current_|next_address$|prev_address$|project_|audit_release_exposure$|build_reconstruction_obligation_ledger$)/;

const PLAN_BLOCKED_EFFECTS: ReadonlySet<string> = new Set([
  "executesForeignCode",
  "mutatesTarget",
  "mutatesDevice",
  "accessesNetwork",
  "changesUiState",
  "mayDiscardData",
]);

const SANDBOX_BLOCKED_EFFECTS: ReadonlySet<string> = new Set([
  "executesForeignCode",
  "mutatesDevice",
  "accessesNetwork",
]);

/** Web/remote capture REA tools blocked by offline/air-gap even in normal mode. */
const OFFLINE_NETWORK_REA_RE =
  /^(?:list_browser_|inspect_web_|analyze_web_|discover_webmcp_|capture_browser_|observe_web_|inspect_web_network_|list_electron_|inspect_electron_page$|list_javascript_runtime_|observe_javascript_runtime$)/;

const READ_ONLY_META_TOOLS: ReadonlySet<string> = new Set([
  "rea_tools",
  "rea_guide",
  "rea_prompt",
  "omr_workflow",
  "omr_task",
]);

const READ_ONLY_BROWSER_ACTIONS: ReadonlySet<string> = new Set([
  "status",
  "context",
  "tabs",
]);

const allow = (mode: ExecutionMode): PolicyDecision => ({
  allowed: true,
  mode,
  reason: null,
  code: null,
});

const deny = (
  mode: ExecutionMode,
  code: string,
  reason: string,
): PolicyDecision => ({
  allowed: false,
  mode,
  code,
  reason,
});

export class SessionPolicy {
  private _mode: ExecutionMode;
  private _sandboxPreference: SandboxBackendPreference;
  private _sandboxProbe: SandboxProbeSummary | null = null;
  private _offline = false;
  private readonly reaEffects = new Map<string, Set<string>>();

  constructor(
    initialMode: ExecutionMode = "normal",
    sandboxPreference: SandboxBackendPreference = "auto",
  ) {
    this._mode = initialMode;
    this._sandboxPreference = sandboxPreference;
  }

  get mode(): ExecutionMode {
    return this._mode;
  }

  get sandboxPreference(): SandboxBackendPreference {
    return this._sandboxPreference;
  }

  get sandboxProbe(): SandboxProbeSummary | null {
    return this._sandboxProbe;
  }

  /** Offline/air-gap: no non-loopback network, even in `normal` mode. */
  get offline(): boolean {
    return this._offline;
  }

  setOffline(enabled: boolean): void {
    this._offline = enabled;
  }

  setMode(
    mode: ExecutionMode,
    sandboxPreference?: SandboxBackendPreference,
  ): void {
    this._mode = mode;
    if (sandboxPreference !== undefined) {
      this._sandboxPreference = sandboxPreference;
      this._sandboxProbe = null;
    }
  }

  async refreshSandboxProbe(
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<SandboxProbeSummary> {
    this._sandboxProbe = await probeSandboxBackends(this._sandboxPreference, env);
    return this._sandboxProbe;
  }

  ingestToolAvailability(binarySessionPayload: unknown): void {
    const rec = asRecord(normalized(binarySessionPayload));
    const avail = asRecord(rec?.["tool_availability"]);
    const groups = asArray(avail?.["groups"]);
    for (const rawGroup of groups) {
      const group = asRecord(rawGroup);
      if (!group) continue;
      const effList = asArray(group["effects"])
        .map((e) => asString(e).trim())
        .filter(Boolean);
      for (const rawName of asArray(group["names"])) {
        const name = asString(rawName).trim();
        if (!name) continue;
        let set = this.reaEffects.get(name);
        if (!set) {
          set = new Set();
          this.reaEffects.set(name, set);
        }
        for (const eff of effList) set.add(eff);
      }
    }
  }

  summary(): PolicySummary {
    const active = this._sandboxProbe?.active ?? null;
    const missingReason =
      this._sandboxProbe && !active
        ? this._sandboxProbe.backends
            .map((b) => `${b.id}: ${b.reason ?? "unavailable"}`)
            .join("; ")
        : null;
    return {
      mode: this._mode,
      offline: this._offline,
      read_only: this._mode === "plan",
      network: this._mode === "normal" && !this._offline ? "host" : "none",
      isolation_backend:
        this._mode === "sandbox" ? (active?.id ?? null) : null,
      isolation_active: this._mode === "sandbox" && active !== null,
      sandbox_preference: this._sandboxPreference,
      sandbox_reason: this._mode === "sandbox" ? missingReason : null,
    };
  }

  checkReaTool(
    name: string,
    readOnlyHint: boolean | null | undefined,
    caller: "model" | "operator" = "model",
  ): PolicyDecision {
    if (this._mode === "normal") {
      if (this._offline) {
        const networked = OFFLINE_NETWORK_REA_RE.test(name) || this.reaEffects.get(name)?.has("accessesNetwork") === true;
        if (networked) {
          return deny("normal", "offline_no_network", `Offline/air-gap mode blocks network REA tool "${name}". Turn it off with /offline off.`);
        }
      }
      return allow("normal");
    }

    if (this._mode === "plan") {
      if (caller === "operator" && name === "close_binary") {
        return allow("plan");
      }
      if (PLAN_ALLOW_REA_TOOLS.has(name)) {
        return allow("plan");
      }
      if (
        ALWAYS_HOST_DYNAMIC_OR_MUTATING_RE.test(name) ||
        PLAN_ONLY_DENY_RE.test(name) ||
        name === "close_binary"
      ) {
        return deny(
          "plan",
          "plan_read_only",
          `Plan mode is read-only: REA tool "${name}" is blocked. Save the strategy with omr_plan and run /plan approve before executing or mutating state.`,
        );
      }
      const effects = this.reaEffects.get(name);
      if (effects) {
        for (const eff of effects) {
          if (PLAN_BLOCKED_EFFECTS.has(eff)) {
            return deny(
              "plan",
              "plan_read_only",
              `Plan mode is read-only: REA tool "${name}" declares side effect "${eff}".`,
            );
          }
        }
        if (
          effects.has("idempotent") ||
          (!effects.has("launchesProcess") && !effects.has("writesFilesystem"))
        ) {
          return allow("plan");
        }
        return deny(
          "plan",
          "plan_read_only",
          `Plan mode is read-only: REA tool "${name}" is non-idempotent (${[...effects].join(", ")}).`,
        );
      }
      if (readOnlyHint === true || PLAN_STATIC_FALLBACK_RE.test(name)) {
        return allow("plan");
      }
      return deny(
        "plan",
        "plan_read_only",
        `Plan mode is read-only: REA tool "${name}" is not verified read-only.`,
      );
    }

    // sandbox mode
    if (SANDBOX_ALLOW_REA_TOOLS.has(name)) {
      return allow("sandbox");
    }
    if (ALWAYS_HOST_DYNAMIC_OR_MUTATING_RE.test(name)) {
      return deny(
        "sandbox",
        "sandbox_host_exec_blocked",
        `Sandbox mode blocks host-side dynamic/network/device REA tool "${name}". Run untrusted execution strictly inside omr_sandbox_exec or omr_run.`,
      );
    }
    const effects = this.reaEffects.get(name);
    if (effects) {
      for (const eff of effects) {
        if (SANDBOX_BLOCKED_EFFECTS.has(eff)) {
          return deny(
            "sandbox",
            "sandbox_host_exec_blocked",
            `Sandbox mode blocks host-side REA tool "${name}" (effect: ${eff}). Use omr_sandbox_exec or omr_run for isolated execution.`,
          );
        }
      }
    }
    return allow("sandbox");
  }

  checkLocalTool(
    name: string,
    args: Record<string, unknown>,
    isReadOnly: boolean,
  ): PolicyDecision {
    if (name === "omr_ask_user") {
      return allow(this._mode);
    }
    if (this._mode === "normal") {
      if (name === "omr_sandbox_exec" && this._sandboxProbe && !this._sandboxProbe.active) {
        return deny(
          "normal",
          "sandbox_unavailable",
          "Sandbox fail-closed: no OS isolation backend (bwrap/docker/podman) is available on this host.",
        );
      }
      return allow("normal");
    }

    if (this._mode === "plan") {
      if (name === "omr_plan" || name === "omr_coverage") {
        return allow("plan");
      }
      if (name === "omr_sandbox_exec") {
        return deny(
          "plan",
          "plan_read_only",
          "Plan mode is read-only: omr_sandbox_exec is disabled until /plan approve sandbox.",
        );
      }
      if (isReadOnly) {
        return allow("plan");
      }
      return deny(
        "plan",
        "plan_read_only",
        `Plan mode is read-only: mutating local tool "${name}" (${asString(args["action"]) || "write"}) is blocked.`,
      );
    }

    // sandbox mode
    if (name === "omr_sandbox_exec") {
      if (this._sandboxProbe && !this._sandboxProbe.active) {
        return deny(
          "sandbox",
          "sandbox_unavailable",
          "Sandbox fail-closed: no OS isolation backend (bwrap/docker/podman) is available on this host.",
        );
      }
      return allow("sandbox");
    }
    if (name === "omr_recipe" && asString(args["action"]).trim() === "run") {
      const recipe = asString(args["recipe"]).trim();
      if (recipe === "browser-javascript") {
        return deny(
          "sandbox",
          "sandbox_no_network",
          "Sandbox mode blocks browser-javascript recipe (requires host browser / network).",
        );
      }
    }
    return allow("sandbox");
  }

  checkBrowserTool(name: string, args: Record<string, unknown>): PolicyDecision {
    if (this._mode === "normal" && !this._offline) return allow("normal");
    if (name === "omr_browser") {
      const action = asString(args["action"]).trim().toLowerCase() || "status";
      if (READ_ONLY_BROWSER_ACTIONS.has(action)) {
        return allow(this._mode);
      }
    }
    if (this._mode === "normal") {
      return deny(
        "normal",
        "offline_no_network",
        `Offline/air-gap mode blocks browser action "${name}" (${asString(args["action"]) || "interactive"}). Turn it off with /offline off.`,
      );
    }
    return deny(
      this._mode,
      this._mode === "plan" ? "plan_read_only" : "sandbox_no_network",
      `${this._mode === "plan" ? "Plan mode is read-only" : "Sandbox mode isolates network"}: browser action "${name}" (${asString(args["action"]) || "interactive"}) is blocked.`,
    );
  }

  checkScriptRun(args: Record<string, unknown>): PolicyDecision {
    if (this._mode === "normal") {
      if (this._offline && args["network"] === true) {
        return deny("normal", "offline_no_network", "Offline/air-gap mode blocks omr_run with network=true. Turn it off with /offline off.");
      }
      return allow("normal");
    }
    if (this._mode === "plan") {
      return deny(
        "plan",
        "plan_read_only",
        "Plan mode is read-only: omr_run script execution is disabled until /plan approve.",
      );
    }
    if (args["network"] === true) {
      return deny(
        "sandbox",
        "sandbox_no_network",
        "Sandbox mode enforces network=none: omr_run with network=true is blocked.",
      );
    }
    if (this._sandboxProbe && !this._sandboxProbe.active) {
      return deny(
        "sandbox",
        "sandbox_unavailable",
        "Sandbox fail-closed: no OS isolation backend (bwrap/docker/podman) is available on this host.",
      );
    }
    return allow("sandbox");
  }

  checkShell(): PolicyDecision {
    if (this._mode === "normal") return allow("normal");
    if (this._mode === "plan") {
      return deny(
        "plan",
        "plan_read_only",
        "Plan mode is read-only: host shell (! / !!) is blocked. Use /mode normal or /mode sandbox to run commands.",
      );
    }
    if (this._sandboxProbe && !this._sandboxProbe.active) {
      return deny(
        "sandbox",
        "sandbox_unavailable",
        "Sandbox fail-closed: no OS isolation backend (bwrap/docker/podman) is available for shell execution.",
      );
    }
    return allow("sandbox");
  }

  checkScreenshot(mode: string): PolicyDecision {
    if (this._mode === "normal") {
      if (this._offline && mode === "browser") {
        return deny(
          "normal",
          "offline_no_network",
          "Offline/air-gap mode blocks browser screenshots (network disabled). Turn it off with /offline off.",
        );
      }
      return allow("normal");
    }
    if (mode === "binary") return allow(this._mode);
    return deny(
      this._mode,
      this._mode === "plan" ? "plan_read_only" : "sandbox_host_exec_blocked",
      `${this._mode} mode only permits mode="binary" for omr_screenshot (host/device capture "${mode}" is blocked).`,
    );
  }

  checkViewImage(source: string): PolicyDecision {
    if (this._mode === "normal") {
      if (this._offline && /^https?:\/\//i.test(source.trim())) {
        return deny("normal", "offline_no_network", "Offline/air-gap mode blocks external URL loading in omr_view_image.");
      }
      return allow("normal");
    }
    if (/^https?:\/\//i.test(source.trim())) {
      return deny(
        this._mode,
        this._mode === "plan" ? "plan_read_only" : "sandbox_no_network",
        `${this._mode} mode blocks external URL loading in omr_view_image.`,
      );
    }
    return allow(this._mode);
  }

  checkBrokerCall(
    name: string,
    args: Record<string, unknown>,
    opts: {
      readonly backend?: "rea" | "browser" | "local" | undefined;
      readonly canonicalName?: string | undefined;
      readonly readOnlyHint?: boolean | null | undefined;
      readonly localReadOnly?: boolean | undefined;
      readonly currentTarget?: string | null | undefined;
    } = {},
  ): PolicyDecision {
    if (this._mode === "normal" && !this._offline) {
      if (name === "omr_sandbox_exec") {
        return this.checkLocalTool(name, args, false);
      }
      return allow("normal");
    }
    if (READ_ONLY_META_TOOLS.has(name)) {
      return allow(this._mode);
    }
    if (name === "omr_run") {
      return this.checkScriptRun(args);
    }
    if (name === "omr_screenshot") {
      const requested = asString(args["mode"]).trim().toLowerCase();
      const effective = requested || (opts.currentTarget ? "binary" : "desktop");
      return this.checkScreenshot(effective);
    }
    if (name === "omr_view_image") {
      return this.checkViewImage(asString(args["source"]) || asString(args["path"]));
    }
    if (name === "rea_call") {
      const nested = asString(args["name"]).trim();
      const nestedArgs = asRecord(args["arguments"]) ?? {};
      if (!nested) return allow(this._mode);
      if (nested === "rea_call") {
        return deny(
          this._mode,
          "policy_recursive_call",
          `${this._mode} mode blocks recursive rea_call dispatch.`,
        );
      }
      if (nested === "omr_run") {
        return this.checkScriptRun(nestedArgs);
      }
      if (nested === "omr_screenshot") {
        const requested = asString(nestedArgs["mode"]).trim().toLowerCase();
        const effective = requested || (opts.currentTarget ? "binary" : "desktop");
        return this.checkScreenshot(effective);
      }
      if (nested === "omr_view_image") {
        return this.checkViewImage(
          asString(nestedArgs["source"]) || asString(nestedArgs["path"]),
        );
      }
      if (opts.backend === "local") {
        return this.checkLocalTool(nested, nestedArgs, opts.localReadOnly === true);
      }
      if (opts.backend === "browser") {
        return this.checkBrowserTool(nested, nestedArgs);
      }
      return this.checkReaTool(opts.canonicalName ?? nested, opts.readOnlyHint, "model");
    }
    if (opts.backend === "local") {
      return this.checkLocalTool(name, args, opts.localReadOnly === true);
    }
    if (opts.backend === "browser") {
      return this.checkBrowserTool(name, args);
    }
    if (opts.backend === "rea") {
      return this.checkReaTool(opts.canonicalName ?? name, opts.readOnlyHint, "model");
    }
    // Unknown backend/name in non-normal mode fails closed.
    return this.checkReaTool(name, opts.readOnlyHint, "model");
  }
}
