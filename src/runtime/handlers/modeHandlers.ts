import { renderPlanMarkdown } from "../../plan.js";
import { buildOfflineSummary, setOfflineEnv, type OfflineSummary } from "../../airgap.js";
import { redactUrl } from "../../doctor.js";
import { saveModelRuntimeSettings } from "../../modelConfig.js";
import { parseExecutionMode, type ExecutionMode } from "../../policy.js";
import {
  parseSandboxBackendPreference,
  type SandboxBackendPreference,
  type SandboxProbeSummary,
} from "../../sandbox.js";
import type { CommandRegistry } from "../commandRegistry.js";
import type { OmrContext } from "../context.js";
import { errorMessageOf, splitShellTokens } from "../utils.js";

export const activateExecutionMode = async (
  ctx: OmrContext,
  mode: ExecutionMode,
  sandboxBackend?: SandboxBackendPreference,
): Promise<SandboxProbeSummary | null> => {
  ctx.runtime.policy.setMode(mode, sandboxBackend);
  if (mode !== "normal" && ctx.rea?.find("binary_session")) {
    const capSnap = await ctx.rea
      .call("binary_session", { detail: "complete" })
      .catch(() => null);
    if (capSnap && !capSnap.isError) {
      ctx.runtime.policy.ingestToolAvailability(capSnap.payload);
    }
  }
  let probe: SandboxProbeSummary | null = null;
  if (mode === "sandbox") {
    probe = await ctx.runtime.policy.refreshSandboxProbe(ctx.env);
  }
  await ctx.runtime.events.append("policy.mode_changed", {
    mode,
    sandbox_preference: ctx.runtime.policy.sandboxPreference,
    sandbox_backend: probe?.active?.id ?? null,
    target_sha256: ctx.runtime.targetSha256,
  });
  await ctx.persistMeta();
  const summary = ctx.runtime.policy.summary();
  ctx.output.emit("mode.changed", {
    mode,
    policy: summary,
    ...(probe ? { sandbox: probe } : {}),
  });
  await ctx.syncLocalStatus();
  return probe;
};

const formatModeSummary = (
  ctx: OmrContext,
  probe: SandboxProbeSummary,
): string => {
  const { t } = ctx.output.i18n;
  const s = ctx.runtime.policy.summary();
  const lines = [
    t("mode.current", {
      mode: s.mode,
      network: s.network,
      ro: s.read_only ? "yes" : "no",
    }),
    t("mode.sandboxActive", {
      backend: probe.active
        ? `${probe.active.id}${probe.active.image ? ` (${probe.active.image})` : ""}${probe.active.version ? ` · ${probe.active.version}` : ""}`
        : t("mode.failClosed"),
    }),
    `${t("mode.backends")}:`,
    ...probe.backends.map((b) => {
      const icon = b.available ? "✓" : "✗";
      const img = b.image ? ` [${b.image}]` : "";
      const ver = b.version ? ` (${b.version})` : "";
      const detail = b.available ? b.guarantees[0] ?? "ready" : b.reason ?? "unavailable";
      return `  ${icon} ${b.id.padEnd(8)}${img}${ver} — ${detail}`;
    }),
  ];
  if (s.mode === "sandbox" && !probe.active) {
    lines.push("", t("mode.sandboxUnavailableWarning"));
  }
  return lines.join("\n");
};

export const registerModeHandlers = (registry: CommandRegistry): void => {
  registry.register("offline", async (ctx, rest) => {
    const { t } = ctx.output.i18n;
    let saveFlag = false;
    const positional: string[] = [];
    for (const token of splitShellTokens(rest)) {
      if (token === "--save" || token === "-s") saveFlag = true;
      else positional.push(token.toLowerCase());
    }
    const sub = positional[0] ?? "status";
    const known = ["status", "show", "info", "on", "enable", "off", "disable"];
    if (positional.length > 1 || !known.includes(sub)) {
      ctx.output.fail(t("offline.usage"));
      return;
    }
    const describe = (): { summary: OfflineSummary; text: string } => {
      const summary = buildOfflineSummary(
        ctx.env,
        ctx.modelController.modelInfo?.config.baseUrl ?? null,
        ctx.opts.offline,
        ctx.modelController.storedModelConfig,
        ctx.offlineSource,
      );
      const lines = [`${t("doctor.offline")}  ${summary.enabled ? t("offline.on", { source: summary.source }) : t("offline.off")}`];
      if (summary.enabled && summary.active_endpoint) {
        lines.push(
          t("offline.endpoint", {
            url: redactUrl(summary.active_endpoint),
            kind: summary.active_endpoint_loopback ? t("offline.loopback") : t("offline.nonLoopback"),
          }),
        );
      }
      if (summary.enabled) lines.push(t("offline.blocked", { surfaces: summary.blocked_surfaces.join("; ") }));
      return { summary, text: lines.join("\n") };
    };

    if (sub === "status" || sub === "show" || sub === "info") {
      const { summary, text } = describe();
      ctx.output.commandResult("offline", summary, text);
      return;
    }

    const enable = sub === "on" || sub === "enable";
    let savedPath: string | null = null;
    if (saveFlag) {
      try {
        savedPath = saveModelRuntimeSettings({ offline: enable }, ctx.env).path;
      } catch (error) {
        ctx.output.fail(errorMessageOf(error));
        return;
      }
    }
    if (enable) {
      setOfflineEnv(ctx.env, true);
      ctx.runtime.policy.setOffline(true);
      ctx.offlineSource = saveFlag ? "config" : "env";
      if (ctx.rea?.find("binary_session")) {
        const capSnap = await ctx.rea.call("binary_session", { detail: "complete" }).catch(() => null);
        if (capSnap && !capSnap.isError) ctx.runtime.policy.ingestToolAvailability(capSnap.payload);
      }
    } else {
      setOfflineEnv(ctx.env, false);
      ctx.runtime.policy.setOffline(false);
      ctx.offlineSource = "off";
    }
    await ctx.persistMeta();
    await ctx.runtime.events.append("policy.offline_changed", { offline: enable, source: ctx.offlineSource, saved: savedPath !== null });
    ctx.output.emit("offline.changed", { offline: enable, source: ctx.offlineSource, policy: ctx.runtime.policy.summary() });
    await ctx.syncLocalStatus();
    const { summary, text } = describe();
    ctx.output.commandResult(
      "offline",
      { ...summary, saved_path: savedPath },
      savedPath ? `${text}\n${t("offline.saved", { path: savedPath })}` : text,
    );
  });

  registry.register("mode", async (ctx, rest) => {
    const { t } = ctx.output.i18n;
    const tokens = splitShellTokens(rest);
    const first = (tokens[0] ?? "").toLowerCase();

    if (!first || first === "status" || first === "show" || first === "info") {
      const probe = await ctx.runtime.policy.refreshSandboxProbe(ctx.env);
      const summary = ctx.runtime.policy.summary();
      ctx.output.commandResult(
        "mode",
        {
          mode: summary.mode,
          policy: summary,
          sandbox: probe,
          target_sha256: ctx.runtime.targetSha256,
        },
        formatModeSummary(ctx, probe),
      );
      return;
    }

    const parsedMode = parseExecutionMode(first);
    if (!parsedMode || tokens.length > 2) {
      ctx.output.fail(t("mode.usage"));
      return;
    }

    let backendPref: SandboxBackendPreference | undefined;
    if (tokens[1] !== undefined) {
      if (parsedMode !== "sandbox") {
        ctx.output.fail(t("mode.usage"));
        return;
      }
      const parsedPref = parseSandboxBackendPreference(tokens[1]);
      if (!parsedPref) {
        ctx.output.fail(t("mode.usage"));
        return;
      }
      backendPref = parsedPref;
    }

    const probe = await activateExecutionMode(ctx, parsedMode, backendPref);
    const summary = ctx.runtime.policy.summary();

    if (parsedMode === "sandbox" && probe) {
      const text = formatModeSummary(ctx, probe);
      ctx.output.commandResult(
        "mode",
        { mode: summary.mode, policy: summary, sandbox: probe },
        text,
      );
      return;
    }

    const msgKey =
      parsedMode === "plan" ? "mode.switchedPlan" : "mode.switchedNormal";
    ctx.output.commandResult(
      "mode",
      { mode: summary.mode, policy: summary },
      t(msgKey, { mode: parsedMode }),
    );
  });

  registry.register("plan", async (ctx, rest, rawLine) => {
    const { t } = ctx.output.i18n;
    await ctx.runtime.plan.initialize();
    const tokens = splitShellTokens(rest);
    const sub = (tokens[0] ?? "").toLowerCase();
    const targetCtx = {
      target: ctx.currentTarget,
      targetSha256: ctx.runtime.targetSha256,
    };

    if (sub === "show" || sub === "status" || sub === "view") {
      const snap = ctx.runtime.plan.approvalStatus(
        targetCtx.target,
        targetCtx.targetSha256,
      );
      if (!snap.plan) {
        ctx.output.commandResult("plan", snap, t("plan.empty"));
        return;
      }
      ctx.output.commandResult(
        "plan",
        snap,
        renderPlanMarkdown(snap.plan, {
          status: snap.status,
          reason: snap.reason,
        }),
      );
      return;
    }

    if (sub === "clear" || sub === "reset") {
      await ctx.runtime.plan.clear();
      await ctx.syncLocalStatus();
      ctx.output.commandResult("plan", { cleared: true }, t("plan.cleared"));
      return;
    }

    if (sub === "approve") {
      const rawTargetMode = (tokens[1] ?? "").toLowerCase();
      if (
        tokens.length > 2 ||
        (rawTargetMode &&
          rawTargetMode !== "normal" &&
          rawTargetMode !== "sandbox")
      ) {
        ctx.output.fail(t("plan.usage"));
        return;
      }
      const existing = await ctx.runtime.plan.read();
      const targetMode: "normal" | "sandbox" =
        rawTargetMode === "sandbox"
          ? "sandbox"
          : rawTargetMode === "normal"
            ? "normal"
            : existing?.recommended_mode === "sandbox"
              ? "sandbox"
              : "normal";
      try {
        const approved = await ctx.runtime.plan.approve(targetMode, targetCtx);
        const probe = await activateExecutionMode(ctx, targetMode);
        const warning =
          targetMode === "sandbox" && probe && !probe.active
            ? `\n${t("mode.sandboxUnavailableWarning")}`
            : "";
        ctx.output.commandResult(
          "plan",
          {
            approved: true,
            revision: approved.revision,
            plan_sha256: approved.plan_sha256,
            mode: targetMode,
            target_sha256: targetCtx.targetSha256,
            ...(probe ? { sandbox: probe } : {}),
          },
          t("plan.approved", {
            digest: approved.plan_sha256.slice(0, 12),
            mode: targetMode,
          }) + warning,
        );
      } catch (error) {
        ctx.output.fail(errorMessageOf(error));
      }
      return;
    }

    if (ctx.runtime.policy.mode !== "plan") {
      await activateExecutionMode(ctx, "plan");
    }

    if (!rest.trim()) {
      const snap = ctx.runtime.plan.approvalStatus(
        targetCtx.target,
        targetCtx.targetSha256,
      );
      const rendered = snap.plan
        ? renderPlanMarkdown(snap.plan, {
            status: snap.status,
            reason: snap.reason,
          })
        : t("plan.entered");
      ctx.output.commandResult("plan", { mode: "plan", ...snap }, rendered);
      return;
    }

    if (ctx.opts.noModel || !ctx.modelController.modelInfo) {
      ctx.output.fail(
        ctx.opts.noModel
          ? t("plan.needsModel")
          : t("workflow.noModel", {
              detail: ctx.modelController.modelError ?? "unknown error",
            }),
      );
      return;
    }

    ctx.output.ui?.addUser(rawLine);
    const goalPrompt = `[PLAN MODE · READ-ONLY STRATEGY]\nDraft an Evidence-backed investigation / execution plan for the following objective without running dynamic tools, shell commands, or mutating state:\n${rest}\n\n1. Inspect static target metadata and key artifacts read-only via REA tools (cite [ev_...] IDs).\n2. Persist the structured plan via \`omr_plan { action: "set", goal, approach, recommended_mode, evidence_refs, steps, risks_and_allowances, stop_criteria }\` (recommend "sandbox" if untrusted code will need to be run).\n3. Present the steps, expected outputs, risks, and tell the operator how to approve (\`/plan approve\` or \`/plan approve sandbox\`).`;
    await ctx.runTurn(goalPrompt, `plan: ${rest.slice(0, 64)}`);
  });
};
