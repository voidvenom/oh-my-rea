/**
 * Versioned `/report` manifest and portable, offline-verifiable evidence bundle.
 *
 * Nothing here touches the network, REA or a model: a bundle can be verified on a machine that has only
 * Node and the bundle directory. The manifest lists every artifact with its SHA-256 and size and carries a
 * digest of its own canonical JSON, so any changed byte is detected.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { ExecutionMode } from "./policy.js";
import { computeTargetSha256 } from "./target.js";
import { asArray, asRecord, asString } from "./values.js";

export const REPORT_MANIFEST_SCHEMA = "omr-report-manifest/v1";
export const BUNDLE_VERIFY_SCHEMA = "omr-bundle-verify/v1";
export const REPORT_MANIFEST_FILE = "report-manifest.json";

export interface ReportToolChainEntry {
  readonly tool: string;
  readonly backend: string;
  readonly count: number;
  readonly errors: number;
}

export interface ReportArtifactEntry {
  readonly path: string;
  readonly role: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface ReportUsageSummary {
  readonly total_tokens: number;
  readonly provider_tokens: number;
  readonly estimated_tokens: number;
  readonly prompt_tokens: number;
  readonly completion_tokens: number;
  readonly cached_tokens: number;
  readonly cache_write_tokens: number;
  readonly actual_cost_usd: number;
  readonly estimated_only_cost_usd: number;
  readonly total_cost_usd: number;
  readonly cache_savings_usd: number;
}

export interface ReportManifest {
  readonly schema: typeof REPORT_MANIFEST_SCHEMA;
  readonly generated_at: string;
  readonly omr_version: string;
  readonly rea_version: string | null;
  readonly session_id: string;
  readonly mode: ExecutionMode;
  readonly offline: boolean;
  readonly target: {
    readonly name: string | null;
    readonly sha256: string | null;
    readonly format: string | null;
  };
  readonly model: string;
  readonly profile: string | null;
  readonly usage: ReportUsageSummary;
  readonly evidence_ids: readonly string[];
  readonly unknown_ids: readonly string[];
  readonly tool_chain: readonly ReportToolChainEntry[];
  readonly artifacts: readonly ReportArtifactEntry[];
  readonly manifest_sha256: string;
}

export interface ReportManifestMeta {
  readonly omrVersion: string;
  readonly reaVersion: string | null;
  readonly sessionId: string;
  readonly mode: ExecutionMode;
  readonly offline: boolean;
  /** Only the basename is recorded; absolute host paths never enter a portable manifest. */
  readonly targetPath: string | null;
  readonly targetSha256: string | null;
  readonly targetFormat: string | null;
  readonly model: string;
  readonly profile: string | null;
  readonly usage: ReportUsageSummary;
  readonly evidenceIds: Iterable<string>;
  readonly unknownIds: Iterable<string>;
  readonly generatedAt?: string;
}

/** Deterministic JSON: object keys sorted recursively, array order preserved. */
export const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
};

export const sha256Buffer = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

export const sha256File = async (path: string): Promise<{ sha256: string; bytes: number }> => {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    const buffer = chunk as Buffer;
    bytes += buffer.length;
    hash.update(buffer);
  }
  return { sha256: hash.digest("hex"), bytes };
};

export const computeManifestSha256 = (manifest: Omit<ReportManifest, "manifest_sha256">): string =>
  sha256Buffer(canonicalJson(manifest));

export const summarizeToolChain = async (executionLogPath: string): Promise<readonly ReportToolChainEntry[]> => {
  let raw: string;
  try {
    raw = await readFile(executionLogPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const started = new Map<string, { tool: string; backend: string }>();
  const failed = new Set<string>();
  const finished = new Set<string>();
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let event: Record<string, unknown> | null;
    try {
      event = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    const data = asRecord(event?.["data"]);
    const id = asString(data?.["id"]);
    if (!event || !data || !id) continue;
    if (event["type"] === "invocation.started") {
      started.set(id, { tool: asString(data["tool"]) || "unknown", backend: asString(data["backend"]) || "unknown" });
    } else if (event["type"] === "invocation.completed") {
      finished.add(id);
      if (asRecord(data["result"])?.["isError"] === true) failed.add(id);
    } else if (event["type"] === "invocation.failed" || event["type"] === "invocation.uncertain") {
      finished.add(id);
      failed.add(id);
    }
  }
  const groups = new Map<string, { tool: string; backend: string; count: number; errors: number }>();
  for (const [id, info] of started) {
    if (!finished.has(id)) continue;
    const key = `${info.tool}\u0000${info.backend}`;
    const entry = groups.get(key) ?? { ...info, count: 0, errors: 0 };
    entry.count += 1;
    if (failed.has(id)) entry.errors += 1;
    groups.set(key, entry);
  }
  return [...groups.values()].sort((a, b) => a.tool.localeCompare(b.tool) || a.backend.localeCompare(b.backend));
};

const posix = (path: string): string => path.split(sep).join("/");

const roleOf = (relPath: string): string => {
  const name = relPath.toLowerCase();
  if (name === "report.md" || name === "forensic-report.md") return "report_markdown";
  if (name === "report.json" || name === "forensic-report.json") return "report_json";
  if (name === "evidence-bundle.json") return "evidence_bundle";
  if (name === "evidence.json") return "evidence_export";
  if (name === "plan.json" || name === "plan.md") return "plan";
  if (name === "task-state.json") return "task_state";
  if (name === "usage.json") return "usage_ledger";
  if (name === "journal.jsonl") return "journal";
  if (name.startsWith("scripts/")) return "script";
  return "file";
};

const exists = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
};

const listScripts = async (sessionDir: string): Promise<string[]> => {
  try {
    const entries = await readdir(join(sessionDir, "scripts"), { withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
  } catch {
    return [];
  }
};

const SESSION_FILES = [
  "evidence-bundle.json",
  "evidence.json",
  "plan.json",
  "plan.md",
  "task-state.json",
  "usage.json",
  "journal.jsonl",
] as const;

const hashEntries = async (
  baseDir: string,
  relPaths: readonly string[],
): Promise<ReportArtifactEntry[]> => {
  const entries: ReportArtifactEntry[] = [];
  for (const rel of [...new Set(relPaths.map(posix))].sort()) {
    const full = join(baseDir, ...rel.split("/"));
    if (!(await exists(full))) continue;
    const { sha256, bytes } = await sha256File(full);
    entries.push({ path: rel, role: roleOf(rel), sha256, bytes });
  }
  return entries;
};

export const buildReportManifest = async (
  meta: ReportManifestMeta,
  sessionDir: string,
  artifacts: readonly ReportArtifactEntry[],
): Promise<ReportManifest> => {
  const body: Omit<ReportManifest, "manifest_sha256"> = {
    schema: REPORT_MANIFEST_SCHEMA,
    generated_at: meta.generatedAt ?? new Date().toISOString(),
    omr_version: meta.omrVersion,
    rea_version: meta.reaVersion,
    session_id: meta.sessionId,
    mode: meta.mode,
    offline: meta.offline,
    target: {
      name: meta.targetPath ? basename(meta.targetPath) : null,
      sha256: meta.targetSha256,
      format: meta.targetFormat,
    },
    model: meta.model,
    profile: meta.profile,
    usage: meta.usage,
    evidence_ids: [...new Set(meta.evidenceIds)].sort(),
    unknown_ids: [...new Set(meta.unknownIds)].sort(),
    tool_chain: await summarizeToolChain(join(sessionDir, "execution.jsonl")),
    artifacts: [...artifacts].sort((a, b) => a.path.localeCompare(b.path)),
  };
  return { ...body, manifest_sha256: computeManifestSha256(body) };
};

export interface PortableBundleInput {
  readonly outDir: string;
  readonly sessionDir: string;
  readonly markdown: string;
  /** `omr-report/v1` dossier; written as report.json before anything is hashed. */
  readonly dossier: Record<string, unknown>;
  readonly meta: ReportManifestMeta;
}

export interface PortableBundleResult {
  readonly bundleDir: string;
  readonly manifestPath: string;
  readonly manifest: ReportManifest;
}

export const createPortableReportBundle = async (input: PortableBundleInput): Promise<PortableBundleResult> => {
  const outDir = resolve(input.outDir);
  if (resolve(input.sessionDir) === outDir) {
    throw new Error("Bundle output directory must be separate from the live session directory.");
  }
  await mkdir(outDir, { recursive: true });
  const rels: string[] = ["report.md", "report.json"];
  await writeFile(join(outDir, "report.md"), input.markdown, "utf8");
  await writeFile(
    join(outDir, "report.json"),
    `${JSON.stringify({ ...input.dossier, manifest_path: REPORT_MANIFEST_FILE }, null, 2)}\n`,
    "utf8",
  );
  for (const name of SESSION_FILES) {
    const source = join(input.sessionDir, name);
    if (!(await exists(source))) continue;
    await copyFile(source, join(outDir, name));
    rels.push(name);
  }
  const scripts = await listScripts(input.sessionDir);
  if (scripts.length > 0) {
    await mkdir(join(outDir, "scripts"), { recursive: true });
    for (const name of scripts) {
      await copyFile(join(input.sessionDir, "scripts", name), join(outDir, "scripts", name));
      rels.push(`scripts/${name}`);
    }
  }
  const artifacts = await hashEntries(outDir, rels);
  const manifest = await buildReportManifest(input.meta, input.sessionDir, artifacts);
  const manifestPath = join(outDir, REPORT_MANIFEST_FILE);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return { bundleDir: outDir, manifestPath, manifest };
};

export interface SessionManifestInput {
  readonly manifestPath: string;
  readonly sessionDir: string;
  readonly meta: ReportManifestMeta;
  /** Extra files (e.g. the exported report); only those inside the manifest directory are indexed. */
  readonly extraFiles?: readonly string[];
}

export const writeSessionReportManifest = async (input: SessionManifestInput): Promise<ReportManifest> => {
  const manifestDir = dirname(resolve(input.manifestPath));
  await mkdir(manifestDir, { recursive: true });
  const rels: string[] = [];
  if (resolve(input.sessionDir) === manifestDir) {
    for (const name of ["report.md", "forensic-report.md", "forensic-report.json", ...SESSION_FILES]) {
      if (await exists(join(manifestDir, name))) rels.push(name);
    }
    for (const name of await listScripts(manifestDir)) rels.push(`scripts/${name}`);
  }
  for (const file of input.extraFiles ?? []) {
    const rel = relative(manifestDir, resolve(file));
    if (!rel || rel.startsWith("..") || resolve(manifestDir, rel) !== resolve(file)) continue;
    rels.push(posix(rel));
  }
  const manifest = await buildReportManifest(input.meta, input.sessionDir, await hashEntries(manifestDir, rels));
  await writeFile(input.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return manifest;
};

export interface BundleVerificationIssue {
  readonly code: string;
  readonly detail: string;
}

export interface BundleArtifactStatus {
  readonly path: string;
  readonly status: "ok" | "missing" | "size_mismatch" | "hash_mismatch" | "unsafe_path";
}

export interface BundleVerificationResult {
  readonly schema: typeof BUNDLE_VERIFY_SCHEMA;
  readonly ok: boolean;
  readonly manifest_path: string;
  readonly manifest_sha256: string | null;
  readonly artifacts_checked: number;
  readonly artifacts: readonly BundleArtifactStatus[];
  readonly target_sha256_status: "not_checked" | "matched" | "mismatch" | "manifest_has_no_target_hash" | "target_unreadable";
  readonly errors: readonly BundleVerificationIssue[];
  readonly warnings: readonly BundleVerificationIssue[];
}

const unsafeRelativePath = (path: string): boolean =>
  !path ||
  path.startsWith("/") ||
  path.startsWith("\\") ||
  /^[a-zA-Z]:/.test(path) ||
  path.includes("\\") ||
  path.includes("\0") ||
  path.split("/").some((part) => part === ".." || part === "." || part === "");

export const verifyReportBundle = async (
  bundleOrManifestPath: string,
  options: { readonly targetPath?: string | null } = {},
): Promise<BundleVerificationResult> => {
  const errors: BundleVerificationIssue[] = [];
  const warnings: BundleVerificationIssue[] = [];
  const artifacts: BundleArtifactStatus[] = [];
  let manifestPath = resolve(bundleOrManifestPath);
  try {
    if ((await stat(manifestPath)).isDirectory()) manifestPath = join(manifestPath, REPORT_MANIFEST_FILE);
  } catch {
    // Reported below as manifest_unreadable.
  }
  const result = (
    manifestSha: string | null,
    targetStatus: BundleVerificationResult["target_sha256_status"],
  ): BundleVerificationResult => ({
    schema: BUNDLE_VERIFY_SCHEMA,
    ok: errors.length === 0,
    manifest_path: manifestPath,
    manifest_sha256: manifestSha,
    artifacts_checked: artifacts.length,
    artifacts,
    target_sha256_status: targetStatus,
    errors,
    warnings,
  });

  let manifest: Record<string, unknown> | null = null;
  try {
    manifest = asRecord(JSON.parse(await readFile(manifestPath, "utf8")));
  } catch (error) {
    errors.push({ code: "manifest_unreadable", detail: error instanceof Error ? error.message : String(error) });
    return result(null, "not_checked");
  }
  if (!manifest || manifest["schema"] !== REPORT_MANIFEST_SCHEMA) {
    errors.push({ code: "manifest_schema", detail: `expected ${REPORT_MANIFEST_SCHEMA}` });
    return result(null, "not_checked");
  }
  const declared = asString(manifest["manifest_sha256"]);
  if (!/^[0-9a-f]{64}$/.test(declared)) {
    errors.push({ code: "manifest_digest_missing", detail: "manifest_sha256 is absent or malformed" });
  } else {
    const { manifest_sha256: _ignored, ...body } = manifest;
    const actual = computeManifestSha256(body as Omit<ReportManifest, "manifest_sha256">);
    if (actual !== declared) {
      errors.push({ code: "manifest_digest_mismatch", detail: `declared ${declared} but the manifest hashes to ${actual}` });
    }
  }

  const manifestDir = dirname(manifestPath);
  const realManifestDir = await realpath(manifestDir).catch(() => manifestDir);
  const entries = asArray(manifest["artifacts"]);
  for (const raw of entries) {
    const entry = asRecord(raw);
    const path = asString(entry?.["path"]);
    if (!entry || unsafeRelativePath(path)) {
      artifacts.push({ path: path || "(missing)", status: "unsafe_path" });
      errors.push({ code: "unsafe_path", detail: path || "artifact entry without a path" });
      continue;
    }
    const full = resolve(manifestDir, ...path.split("/"));
    const rel = relative(manifestDir, full);
    if (rel.startsWith("..") || rel === "") {
      artifacts.push({ path, status: "unsafe_path" });
      errors.push({ code: "unsafe_path", detail: path });
      continue;
    }
    let st;
    try {
      st = await lstat(full);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        artifacts.push({ path, status: "missing" });
        errors.push({ code: "artifact_missing", detail: path });
        continue;
      }
      throw error;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      artifacts.push({ path, status: "unsafe_path" });
      errors.push({ code: "unsafe_path", detail: `${path} (symlink or non-regular file)` });
      continue;
    }
    const realFull = await realpath(full);
    const realRel = relative(realManifestDir, realFull);
    if (!realRel || realRel.startsWith("..") || realRel === ".") {
      artifacts.push({ path, status: "unsafe_path" });
      errors.push({ code: "unsafe_path", detail: `${path} (resolves outside bundle)` });
      continue;
    }
    const actual = await sha256File(realFull);
    if (actual.bytes !== entry["bytes"]) {
      artifacts.push({ path, status: "size_mismatch" });
      errors.push({ code: "artifact_size_mismatch", detail: `${path}: expected ${String(entry["bytes"])} bytes, found ${actual.bytes}` });
    } else if (actual.sha256 !== entry["sha256"]) {
      artifacts.push({ path, status: "hash_mismatch" });
      errors.push({ code: "artifact_hash_mismatch", detail: path });
    } else {
      artifacts.push({ path, status: "ok" });
    }
  }

  const evidenceIds = asArray(manifest["evidence_ids"]).map((value) => asString(value)).filter(Boolean);
  if (evidenceIds.length > 0) {
    const okEvidence = entries
      .map((raw) => asRecord(raw))
      .filter((entry) => asString(entry?.["role"]).startsWith("evidence") && artifacts.some((item) => item.path === asString(entry?.["path"]) && item.status === "ok"));
    if (okEvidence.length === 0) {
      warnings.push({ code: "evidence_not_packaged", detail: `${evidenceIds.length} cited Evidence ID(s) but no evidence bundle in the manifest` });
    } else {
      const texts = await Promise.all(okEvidence.map((entry) => readFile(join(manifestDir, ...asString(entry?.["path"]).split("/")), "utf8").catch(() => "")));
      const absent = evidenceIds.filter((id) => !texts.some((text) => text.includes(id)));
      if (absent.length > 0) {
        warnings.push({ code: "evidence_ids_absent", detail: `${absent.length} cited Evidence ID(s) are not present in the packaged evidence bundle` });
      }
    }
  }

  let targetStatus: BundleVerificationResult["target_sha256_status"] = "not_checked";
  if (options.targetPath) {
    const expected = asString(asRecord(manifest["target"])?.["sha256"]);
    if (!expected) {
      targetStatus = "manifest_has_no_target_hash";
      warnings.push({ code: "manifest_has_no_target_hash", detail: "the manifest does not record a target SHA-256" });
    } else {
      const actual = await computeTargetSha256(options.targetPath);
      if (!actual) {
        targetStatus = "target_unreadable";
        errors.push({ code: "target_unreadable", detail: options.targetPath });
      } else if (actual.toLowerCase() !== expected.toLowerCase()) {
        targetStatus = "mismatch";
        errors.push({ code: "target_sha256_mismatch", detail: `manifest ${expected} but the file hashes to ${actual}` });
      } else {
        targetStatus = "matched";
      }
    }
  }
  return result(declared || null, targetStatus);
};

export const renderBundleVerification = (result: BundleVerificationResult): string => {
  const lines = [
    `${result.ok ? "✓ bundle verified" : "✗ bundle verification FAILED"} · ${result.artifacts_checked} artifact(s) · ${result.manifest_path}`,
    ...(result.manifest_sha256 ? [`manifest sha256  ${result.manifest_sha256}`] : []),
    `target sha256    ${result.target_sha256_status}`,
  ];
  for (const issue of result.errors) lines.push(`  ✗ ${issue.code}: ${issue.detail}`);
  for (const issue of result.warnings) lines.push(`  ! ${issue.code}: ${issue.detail}`);
  return lines.join("\n");
};
