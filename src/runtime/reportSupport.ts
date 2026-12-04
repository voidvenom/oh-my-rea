import { basename, join } from "node:path";
import type { DetailedCostEstimate } from "../modelConfig.js";
import {
  createPortableReportBundle,
  renderBundleVerification,
  verifyReportBundle,
  writeSessionReportManifest,
  type ReportManifestMeta,
} from "../reportBundle.js";
import { resolveTargetPath } from "../target.js";
import { VERSION } from "../version.js";
import type { OmrContext } from "./context.js";

type UsageNumbers = ReturnType<OmrContext["runtime"]["usage"]["snapshot"]>;

export const reportMeta = (
  ctx: OmrContext,
  evidenceIds: Iterable<string>,
  unknownIds: Iterable<string>,
  usage: UsageNumbers,
  cost: DetailedCostEstimate,
): ReportManifestMeta => ({
  omrVersion: VERSION,
  reaVersion: ctx.rea?.serverVersion ?? null,
  sessionId: ctx.session.id,
  mode: ctx.runtime.policy.mode,
  offline: ctx.runtime.policy.offline,
  targetPath: ctx.currentTarget,
  targetSha256: ctx.runtime.targetSha256,
  targetFormat: ctx.currentMagic?.label ?? null,
  model: ctx.modelId,
  profile: ctx.activeProfile?.id ?? null,
  usage: {
    total_tokens: usage.totalTokens,
    provider_tokens: usage.providerTokens,
    estimated_tokens: usage.estimatedTokens,
    prompt_tokens: usage.promptTokens,
    completion_tokens: usage.completionTokens,
    cached_tokens: usage.cachedTokens,
    cache_write_tokens: usage.cacheWriteTokens,
    actual_cost_usd: cost.actualUsd,
    estimated_only_cost_usd: cost.estimatedUsd,
    total_cost_usd: cost.totalUsd,
    cache_savings_usd: cost.cacheSavingsUsd,
  },
  evidenceIds,
  unknownIds,
});

const manifestCounts = (manifest: { evidence_ids: readonly string[]; unknown_ids: readonly string[]; artifacts: readonly unknown[] }) => ({
  artifacts_count: manifest.artifacts.length,
  evidence_count: manifest.evidence_ids.length,
  unknown_count: manifest.unknown_ids.length,
});

/** `/report manifest [path]` */
export const runReportManifest = async (ctx: OmrContext, rawPath: string | undefined, meta: ReportManifestMeta): Promise<void> => {
  const outPath = rawPath ? resolveTargetPath(rawPath, ctx.cwd) : join(ctx.session.dir, "report-manifest.json");
  const manifest = await writeSessionReportManifest({ manifestPath: outPath, sessionDir: ctx.session.dir, meta });
  ctx.output.commandResult(
    "report",
    { format: "manifest", output_path: outPath, manifest_sha256: manifest.manifest_sha256, ...manifestCounts(manifest) },
    `wrote report manifest (${manifest.artifacts.length} artifact(s), sha256 ${manifest.manifest_sha256.slice(0, 16)}…) → ${outPath}`,
  );
};

/** Companion manifest next to a freshly exported report; returns what to add to the command payload. */
export const writeReportSidecar = async (
  ctx: OmrContext,
  reportPath: string,
  meta: ReportManifestMeta,
): Promise<{ manifest_path: string; manifest_sha256: string }> => {
  const manifestPath = `${reportPath}.manifest.json`;
  const manifest = await writeSessionReportManifest({
    manifestPath,
    sessionDir: ctx.session.dir,
    meta,
    extraFiles: [reportPath],
  });
  return { manifest_path: manifestPath, manifest_sha256: manifest.manifest_sha256 };
};

/** `/report bundle [dir]` */
export const runReportBundle = async (
  ctx: OmrContext,
  rawDir: string | undefined,
  meta: ReportManifestMeta,
  markdown: string,
  dossier: Record<string, unknown>,
): Promise<void> => {
  if (ctx.runtime.policy.mode !== "plan" && ctx.rea?.find("export_evidence_bundle")) {
    try {
      await ctx.rea.call("export_evidence_bundle", { path: ctx.session.evidencePath, overwrite: true });
    } catch {
      // No open target or evidence yet: the bundle still carries the report, plan and scripts.
    }
  }
  const outDir = rawDir ? resolveTargetPath(rawDir, ctx.cwd) : join(ctx.session.dir, "bundle");
  const bundle = await createPortableReportBundle({ outDir, sessionDir: ctx.session.dir, markdown, dossier, meta });
  ctx.output.commandResult(
    "report",
    {
      format: "bundle",
      bundle_dir: bundle.bundleDir,
      manifest_path: bundle.manifestPath,
      manifest_sha256: bundle.manifest.manifest_sha256,
      target_sha256: bundle.manifest.target.sha256,
      ...manifestCounts(bundle.manifest),
    },
    `packaged portable report bundle (${bundle.manifest.artifacts.length} artifact(s), manifest sha256 ${bundle.manifest.manifest_sha256.slice(0, 16)}…) → ${bundle.bundleDir}\nverify anywhere with: omr "/report verify ${basename(bundle.bundleDir)}${bundle.manifest.target.name ? " <target>" : ""}"`,
  );
};

/** `/report verify <bundleDir|manifest.json> [target]` — fully offline. */
export const runReportVerify = async (ctx: OmrContext, args: readonly string[]): Promise<void> => {
  const [pathArg, targetArg] = args;
  if (!pathArg) {
    ctx.output.fail("usage: /report verify <bundleDir|report-manifest.json> [target]");
    return;
  }
  const verification = await verifyReportBundle(resolveTargetPath(pathArg, ctx.cwd), {
    targetPath: targetArg ? resolveTargetPath(targetArg, ctx.cwd) : null,
  });
  ctx.output.commandResult("report", verification, renderBundleVerification(verification));
  if (!verification.ok) ctx.output.fail(`bundle verification failed (${verification.errors.map((issue) => issue.code).join(", ")})`);
};

