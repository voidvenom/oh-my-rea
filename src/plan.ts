import { createHash } from "node:crypto";
import { readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ConcurrencyLimiter } from "./concurrency.js";
import { writeJsonAtomic } from "./durable.js";
import type { ExecutionStore } from "./execution.js";
import type { LocalTool } from "./localTools.js";
import { asArray, asRecord, asString } from "./values.js";

export interface PlanStep {
  readonly id: string;
  readonly title: string;
  readonly objective: string;
  readonly tools: readonly string[];
  readonly expected_output: string;
  readonly side_effects: readonly string[];
}

export interface PlanApproval {
  readonly approved_at: string;
  readonly approved_digest: string;
  readonly approved_target: string | null;
  readonly approved_target_sha256: string | null;
  readonly target_mode: "normal" | "sandbox";
}

export interface SessionPlan {
  readonly schema: "omr-plan/v1";
  readonly revision: number;
  readonly updated_at: string;
  readonly target: string | null;
  readonly target_sha256: string | null;
  readonly goal: string;
  readonly approach: string;
  readonly recommended_mode: "normal" | "sandbox";
  readonly evidence_refs: readonly string[];
  readonly steps: readonly PlanStep[];
  readonly risks_and_allowances: readonly string[];
  readonly stop_criteria: readonly string[];
  readonly plan_sha256: string;
  readonly approval: PlanApproval | null;
}

export type PlanApprovalStatus = "none" | "draft" | "approved" | "drifted";

export interface PlanStatusSnapshot {
  readonly status: PlanApprovalStatus;
  readonly reason: string | null;
  readonly plan: SessionPlan | null;
}

export interface PlanDraftInput {
  readonly goal: string;
  readonly approach: string;
  readonly recommended_mode?: "normal" | "sandbox" | undefined;
  readonly evidence_refs?: readonly string[] | undefined;
  readonly steps: readonly PlanStep[];
  readonly risks_and_allowances?: readonly string[] | undefined;
  readonly stop_criteria?: readonly string[] | undefined;
}

const canonicalSort = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalSort);
  const rec = asRecord(value);
  if (!rec) return value;
  return Object.fromEntries(
    Object.keys(rec)
      .sort()
      .map((k) => [k, canonicalSort(rec[k])]),
  );
};

export const computePlanDigest = (
  content: Pick<
    SessionPlan,
    | "target"
    | "target_sha256"
    | "goal"
    | "approach"
    | "recommended_mode"
    | "evidence_refs"
    | "steps"
    | "risks_and_allowances"
    | "stop_criteria"
  >,
): string => {
  const payload = {
    target: content.target ?? null,
    target_sha256: content.target_sha256 ?? null,
    goal: content.goal,
    approach: content.approach,
    recommended_mode: content.recommended_mode,
    evidence_refs: content.evidence_refs,
    steps: content.steps,
    risks_and_allowances: content.risks_and_allowances,
    stop_criteria: content.stop_criteria,
  };
  return createHash("sha256")
    .update(JSON.stringify(canonicalSort(payload)))
    .digest("hex");
};

const normalizeStep = (raw: unknown, index: number): PlanStep => {
  const rec = asRecord(raw);
  if (!rec) {
    throw new Error(`Plan step #${index + 1} must be an object.`);
  }
  const title = asString(rec["title"]).trim();
  const objective = asString(rec["objective"]).trim() || title;
  if (!title) {
    throw new Error(`Plan step #${index + 1} requires a non-empty title.`);
  }
  const id = asString(rec["id"]).trim() || `step-${index + 1}`;
  const tools = asArray(rec["tools"])
    .map((item) => asString(item).trim())
    .filter(Boolean);
  const expected = asString(rec["expected_output"]).trim() || "Observed Evidence or command output";
  const sideEffects = asArray(rec["side_effects"])
    .map((item) => asString(item).trim())
    .filter(Boolean);
  return {
    id,
    title,
    objective,
    tools,
    expected_output: expected,
    side_effects: sideEffects,
  };
};

const normalizeDraft = (raw: unknown): PlanDraftInput => {
  const rec = asRecord(raw);
  if (!rec) throw new Error("Plan input must be a JSON object.");
  const goal = asString(rec["goal"]).trim();
  const approach = asString(rec["approach"]).trim();
  if (!goal) throw new Error("omr_plan set requires a non-empty `goal`.");
  if (!approach) throw new Error("omr_plan set requires a non-empty `approach`.");
  const rawSteps = asArray(rec["steps"]);
  if (rawSteps.length === 0) {
    throw new Error("omr_plan set requires at least one step in `steps`.");
  }
  const recMode = asString(rec["recommended_mode"]).trim().toLowerCase();
  const recommended_mode: "normal" | "sandbox" =
    recMode === "sandbox" ? "sandbox" : "normal";
  const evidence_refs = [
    ...new Set(
      asArray(rec["evidence_refs"])
        .map((item) => asString(item).trim())
        .filter(Boolean),
    ),
  ];
  const steps = rawSteps.slice(0, 32).map(normalizeStep);
  const risks_and_allowances = asArray(rec["risks_and_allowances"])
    .map((item) => asString(item).trim())
    .filter(Boolean);
  const stop_criteria = asArray(rec["stop_criteria"])
    .map((item) => asString(item).trim())
    .filter(Boolean);
  return {
    goal,
    approach,
    recommended_mode,
    evidence_refs,
    steps,
    risks_and_allowances,
    stop_criteria,
  };
};

export const renderPlanMarkdown = (
  plan: SessionPlan,
  status?: { readonly status: PlanApprovalStatus; readonly reason: string | null },
): string => {
  const lines: string[] = [
    "# OMR Investigation / Attack Plan",
    "",
    `- **Revision:** ${plan.revision}`,
    `- **Plan SHA-256:** \`${plan.plan_sha256}\``,
    `- **Updated At:** ${plan.updated_at}`,
    `- **Target:** \`${plan.target ?? "(none)"}\``,
    `- **Target SHA-256:** \`${plan.target_sha256 ?? "(none)"}\``,
    `- **Recommended Execution Mode:** \`${plan.recommended_mode}\``,
    `- **Status:** \`${status?.status ?? (plan.approval ? "approved" : "draft")}\`${status?.reason ? ` — ${status.reason}` : ""}`,
  ];
  if (plan.approval) {
    lines.push(
      `- **Approved For Mode:** \`${plan.approval.target_mode}\` (${plan.approval.approved_at})`,
      `- **Approved Digest:** \`${plan.approval.approved_digest}\``,
    );
  }
  lines.push("", "## Goal", "", plan.goal, "", "## Strategy & Approach", "", plan.approach);
  if (plan.evidence_refs.length > 0) {
    lines.push(
      "",
      "## Supporting Evidence References",
      "",
      ...plan.evidence_refs.map((id) => `- \`${id}\``),
    );
  }
  lines.push("", "## Planned Steps", "");
  for (const step of plan.steps) {
    lines.push(
      `### ${step.id}: ${step.title}`,
      `- **Objective:** ${step.objective}`,
      `- **Tools:** ${step.tools.length > 0 ? step.tools.map((t) => `\`${t}\``).join(", ") : "(unspecified)"}`,
      `- **Expected Output:** ${step.expected_output}`,
      `- **Side Effects:** ${step.side_effects.length > 0 ? step.side_effects.join(", ") : "none declared"}`,
      "",
    );
  }
  if (plan.risks_and_allowances.length > 0) {
    lines.push(
      "## Risks & Required Allowances",
      "",
      ...plan.risks_and_allowances.map((item) => `- ${item}`),
    );
  }
  if (plan.stop_criteria.length > 0) {
    lines.push(
      "",
      "## Stop Criteria",
      "",
      ...plan.stop_criteria.map((item) => `- ${item}`),
    );
  }
  return `${lines.join("\n")}\n`;
};

export class PlanStore {
  readonly jsonPath: string;
  readonly mdPath: string;
  private current: SessionPlan | null = null;
  private ready: Promise<void> | null = null;
  private readonly writer = new ConcurrencyLimiter(1);

  constructor(
    readonly directory: string,
    private readonly events?: ExecutionStore | undefined,
  ) {
    this.jsonPath = join(directory, "plan.json");
    this.mdPath = join(directory, "plan.md");
  }

  initialize(): Promise<void> {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      try {
        const info = await stat(this.jsonPath);
        if (info.size > 2_097_152) {
          throw new Error("Plan file exceeds 2 MiB limit");
        }
        const parsed = asRecord(JSON.parse(await readFile(this.jsonPath, "utf8")));
        if (
          !parsed ||
          parsed["schema"] !== "omr-plan/v1" ||
          parsed["cleared"] === true ||
          typeof parsed["plan_sha256"] !== "string" ||
          typeof parsed["goal"] !== "string" ||
          !Array.isArray(parsed["steps"])
        ) {
          return;
        }
        this.current = parsed as unknown as SessionPlan;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
    })();
    return this.ready;
  }

  async read(): Promise<SessionPlan | null> {
    await this.initialize();
    return this.current ? structuredClone(this.current) : null;
  }

  async flush(): Promise<void> {
    await this.initialize();
    await this.writer.run(async () => {});
  }

  private async persist(plan: SessionPlan | null): Promise<void> {
    if (!plan) {
      await Promise.all([
        writeFile(this.mdPath, "# OMR Investigation / Attack Plan\n\n*(no plan saved)*\n", { mode: 0o600 }).catch(() => {}),
        unlink(this.jsonPath).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }),
      ]);
      this.current = null;
      return;
    }
    this.current = plan;
    await writeJsonAtomic(this.jsonPath, plan);
    await writeFile(this.mdPath, renderPlanMarkdown(plan), { mode: 0o600 });
  }

  async set(
    rawInput: unknown,
    context: { readonly target: string | null; readonly targetSha256: string | null },
  ): Promise<SessionPlan> {
    await this.initialize();
    const draft = normalizeDraft(rawInput);
    return this.writer.run(async () => {
      const nextRev = (this.current?.revision ?? 0) + 1;
      const body = {
        target: context.target,
        target_sha256: context.targetSha256,
        goal: draft.goal,
        approach: draft.approach,
        recommended_mode: draft.recommended_mode ?? "normal",
        evidence_refs: draft.evidence_refs ?? [],
        steps: draft.steps,
        risks_and_allowances: draft.risks_and_allowances ?? [],
        stop_criteria: draft.stop_criteria ?? [],
      };
      const plan_sha256 = computePlanDigest(body);
      const next: SessionPlan = {
        schema: "omr-plan/v1",
        revision: nextRev,
        updated_at: new Date().toISOString(),
        ...body,
        plan_sha256,
        // Editing the plan always invalidates prior approval.
        approval: null,
      };
      await this.persist(next);
      await this.events?.append("plan.updated", {
        revision: next.revision,
        plan_sha256: next.plan_sha256,
        target: next.target,
        target_sha256: next.target_sha256,
        recommended_mode: next.recommended_mode,
        steps: next.steps.length,
      });
      return structuredClone(next);
    });
  }

  async approve(
    targetMode: "normal" | "sandbox",
    context: { readonly target: string | null; readonly targetSha256: string | null },
  ): Promise<SessionPlan> {
    await this.initialize();
    return this.writer.run(async () => {
      if (!this.current) {
        throw new Error("No plan exists in this session yet. Create one in /plan mode first.");
      }
      const recomputed = computePlanDigest(this.current);
      if (recomputed !== this.current.plan_sha256) {
        throw new Error("Plan content digest mismatch (plan was modified out-of-band); re-save the plan before approving.");
      }
      if (
        this.current.target !== context.target ||
        this.current.target_sha256 !== context.targetSha256
      ) {
        throw new Error(
          `Target changed or drifted since plan revision #${this.current.revision} was created. Re-create or update the plan for the current target before approving.`,
        );
      }
      const approval: PlanApproval = {
        approved_at: new Date().toISOString(),
        approved_digest: this.current.plan_sha256,
        approved_target: context.target,
        approved_target_sha256: context.targetSha256,
        target_mode: targetMode,
      };
      const approved: SessionPlan = {
        ...this.current,
        approval,
      };
      await this.persist(approved);
      await this.events?.append("plan.approved", {
        revision: approved.revision,
        plan_sha256: approved.plan_sha256,
        target: approval.approved_target,
        target_sha256: approval.approved_target_sha256,
        target_mode: approval.target_mode,
      });
      return structuredClone(approved);
    });
  }

  async clear(): Promise<void> {
    await this.initialize();
    await this.writer.run(async () => {
      await this.persist(null);
      await this.events?.append("plan.cleared", {});
    });
  }

  approvalStatus(
    currentTarget: string | null,
    currentTargetSha256: string | null,
  ): PlanStatusSnapshot {
    const plan = this.current;
    if (!plan) {
      return { status: "none", reason: null, plan: null };
    }
    const recomputed = computePlanDigest(plan);
    if (recomputed !== plan.plan_sha256) {
      return {
        status: "drifted",
        reason: "plan digest mismatch (edited out-of-band)",
        plan: structuredClone(plan),
      };
    }
    if (
      plan.target !== currentTarget ||
      plan.target_sha256 !== currentTargetSha256
    ) {
      return {
        status: "drifted",
        reason: "bound target path or SHA-256 changed since plan was authored",
        plan: structuredClone(plan),
      };
    }
    if (!plan.approval) {
      return {
        status: "draft",
        reason: "pending operator approval",
        plan: structuredClone(plan),
      };
    }
    if (
      plan.approval.approved_digest !== plan.plan_sha256 ||
      plan.approval.approved_target !== currentTarget ||
      plan.approval.approved_target_sha256 !== currentTargetSha256
    ) {
      return {
        status: "drifted",
        reason: "approved plan digest or target no longer matches current state",
        plan: structuredClone(plan),
      };
    }
    return {
      status: "approved",
      reason: `approved for ${plan.approval.target_mode} mode`,
      plan: structuredClone(plan),
    };
  }
}

export const planTool = (
  store: PlanStore,
  getTargetContext: () => {
    readonly target: string | null;
    readonly targetSha256: string | null;
  },
): LocalTool => ({
  definition: {
    type: "function",
    function: {
      name: "omr_plan",
      description:
        "Read or save the durable investigation/execution plan in `<session>/plan.json` and `plan.md`. Use action='get' to inspect current plan & approval state, or action='set' to persist a structured plan grounded in observed Evidence IDs.",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["get", "set"],
            description: "Operation: 'get' (default) reads the plan; 'set' saves a new revision.",
          },
          goal: {
            type: "string",
            description: "High-level investigation, analysis, or attack-surface objective.",
          },
          approach: {
            type: "string",
            description: "Concrete strategy, methodology, and execution order.",
          },
          recommended_mode: {
            type: "string",
            enum: ["normal", "sandbox"],
            description: "Recommended execution mode upon approval ('sandbox' for untrusted/dangerous binaries, 'normal' otherwise).",
          },
          evidence_refs: {
            type: "array",
            items: { type: "string" },
            description: "Observed `ev_...` IDs supporting the plan.",
          },
          steps: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                title: { type: "string" },
                objective: { type: "string" },
                tools: { type: "array", items: { type: "string" } },
                expected_output: { type: "string" },
                side_effects: { type: "array", items: { type: "string" } },
              },
              required: ["title", "objective"],
              additionalProperties: false,
            },
          },
          risks_and_allowances: {
            type: "array",
            items: { type: "string" },
          },
          stop_criteria: {
            type: "array",
            items: { type: "string" },
          },
        },
        required: ["action"],
        additionalProperties: false,
      },
    },
  },
  backend: "plan",
  readOnly: (args) => (args["action"] ?? "get") === "get",
  invoke: async (args, signal) => {
    signal?.throwIfAborted();
    const action = asString(args["action"]).trim() || "get";
    const ctx = getTargetContext();
    if (action === "get") {
      await store.initialize();
      const snapshot = store.approvalStatus(ctx.target, ctx.targetSha256);
      return {
        tool: "omr_plan",
        text: JSON.stringify(snapshot, null, 2),
        structuredContent: snapshot,
        isError: false,
        durationMs: 0,
        evidenceIds: [],
      };
    }
    if (action === "set") {
      const saved = await store.set(args, ctx);
      const snapshot = store.approvalStatus(ctx.target, ctx.targetSha256);
      return {
        tool: "omr_plan",
        text: JSON.stringify(
          {
            saved: true,
            revision: saved.revision,
            plan_sha256: saved.plan_sha256,
            recommended_mode: saved.recommended_mode,
            status: snapshot.status,
            json_path: store.jsonPath,
            md_path: store.mdPath,
            next_step: `Operator can inspect with /plan show and approve with /plan approve${saved.recommended_mode === "sandbox" ? " sandbox" : ""}`,
          },
          null,
          2,
        ),
        structuredContent: saved,
        isError: false,
        durationMs: 0,
        evidenceIds: [...saved.evidence_refs],
      };
    }
    throw new Error("omr_plan action must be 'get' or 'set'");
  },
});
