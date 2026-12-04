/**
 * REA compatibility gate. omr talks to REA over MCP; this module compares what the connected server reports
 * (version, protocol, catalog digest, tool names) with what omr was built against, and says plainly whether the
 * pairing is compatible, degraded or incompatible. It never contacts the network.
 */
import { normalized } from "./render.js";
import { parseVersion } from "./setup.js";
import { asRecord, asString } from "./values.js";

export const REA_COMPAT_SCHEMA = "omr-rea-compat/v1";
export const REA_MIN_SUPPORTED_MAJOR = 6;
export const REA_MAX_SUPPORTED_MAJOR = 7;
export const REA_SUPPORTED_RANGE = ">=6.0.0 <8.0.0";
export const CORE_REQUIRED_REA_TOOLS = ["binary_session", "open_binary"] as const;
export const RECOMMENDED_REA_TOOLS = ["close_binary", "get_evidence_bundle", "list_unknowns", "export_evidence_bundle"] as const;
export const SUPPORTED_MCP_PROTOCOLS: ReadonlySet<string> = new Set(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);

export type ReaCompatMode = "warn" | "strict" | "off";
export type ReaCompatStatus = "compatible" | "degraded" | "incompatible" | "unknown";
export type ReaCompatSeverity = "info" | "warn" | "error";

export interface ReaCompatFinding {
  readonly severity: ReaCompatSeverity;
  readonly code: string;
  readonly message: string;
  readonly remediation?: string;
}

export interface ReaCompatReport {
  readonly schema: typeof REA_COMPAT_SCHEMA;
  readonly mode: ReaCompatMode;
  readonly status: ReaCompatStatus;
  readonly supported_range: string;
  readonly version: string | null;
  readonly protocol_version: string | null;
  readonly catalog_digest: string | null;
  readonly tool_count: number;
  readonly findings: readonly ReaCompatFinding[];
}

export class ReaCompatError extends Error {
  constructor(readonly report: ReaCompatReport) {
    super(`REA is incompatible with this omr (strict mode): ${formatReaCompatSummary(report)}`);
    this.name = "ReaCompatError";
  }
}

export const parseReaCompatMode = (raw: string | undefined): ReaCompatMode => {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "strict") return "strict";
  if (value === "off" || value === "0" || value === "false" || value === "no") return "off";
  return "warn";
};

export interface ReaCompatInput {
  readonly serverVersion?: string | null | undefined;
  readonly toolNames?: readonly string[] | undefined;
  /** `binary_session { detail: "complete" }` payload (enveloped or already normalized). */
  readonly binarySessionPayload?: unknown;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

const pinMatches = (pin: string, version: string): boolean => {
  const clean = pin.trim().replace(/^v/i, "");
  if (!clean) return true;
  return version === clean || version.startsWith(`${clean.replace(/\.+$/, "")}.`);
};

export const evaluateReaCompatibility = (input: ReaCompatInput): ReaCompatReport => {
  const env = input.env ?? process.env;
  const mode = parseReaCompatMode(env["OMR_REA_COMPAT"]);
  const identity = asRecord(asRecord(normalized(input.binarySessionPayload))?.["server_identity"]);
  const pkg = asRecord(identity?.["package"]);
  const server = asRecord(identity?.["server"]);
  const rawVersion = input.serverVersion?.trim() || asString(pkg?.["version"]) || asString(server?.["version"]) || "";
  const version = rawVersion ? (parseVersion(rawVersion)?.join(".") ?? null) : null;
  const protocolVersion = asString(identity?.["negotiated_protocol_version"]) || null;
  const digests = asRecord(asRecord(identity?.["catalog"])?.["digests"]);
  const catalogDigest = asString(digests?.["combined_sha256"]) || null;
  const toolNames = input.toolNames ?? [];
  const findings: ReaCompatFinding[] = [];
  const base = {
    schema: REA_COMPAT_SCHEMA,
    mode,
    supported_range: REA_SUPPORTED_RANGE,
    version,
    protocol_version: protocolVersion,
    catalog_digest: catalogDigest,
    tool_count: toolNames.length,
  } as const;
  if (mode === "off") return { ...base, status: "compatible", findings };

  if (!version) {
    findings.push({ severity: "info", code: "version_unknown", message: "The connected REA did not report a version." });
  } else {
    const major = parseVersion(version)![0];
    if (major < REA_MIN_SUPPORTED_MAJOR) {
      findings.push({
        severity: "error",
        code: "version_too_old",
        message: `REA ${version} is older than the supported range ${REA_SUPPORTED_RANGE}.`,
        remediation: "Run `omr update` or install rea-agents@^7.0.0.",
      });
    } else if (major > REA_MAX_SUPPORTED_MAJOR) {
      findings.push({
        severity: "warn",
        code: "version_major_ahead",
        message: `REA ${version} is newer than the range omr was verified against (${REA_SUPPORTED_RANGE}).`,
        remediation: "Check the omr release notes; set OMR_REA_COMPAT=strict to block major drift.",
      });
    }
  }

  const pin = (env["OMR_REA_EXPECTED_VERSION"] ?? "").trim();
  if (pin && (!version || !pinMatches(pin, version))) {
    findings.push({
      severity: "error",
      code: "version_pin_mismatch",
      message: `OMR_REA_EXPECTED_VERSION=${pin} but the connected REA reports ${version ?? "no version"}.`,
    });
  }
  const digestPin = (env["OMR_REA_EXPECTED_CATALOG_DIGEST"] ?? "").trim().toLowerCase();
  if (digestPin && (!catalogDigest || !catalogDigest.toLowerCase().startsWith(digestPin))) {
    findings.push({
      severity: "error",
      code: "catalog_digest_mismatch",
      message: `OMR_REA_EXPECTED_CATALOG_DIGEST=${digestPin} but the connected catalog digest is ${catalogDigest ?? "unavailable"}.`,
    });
  }

  if (toolNames.length > 0 || version !== null) {
    const have = new Set(toolNames);
    const missingCore = CORE_REQUIRED_REA_TOOLS.filter((name) => !have.has(name));
    if (missingCore.length > 0) {
      findings.push({
        severity: "error",
        code: "core_tools_missing",
        message: `REA does not expose required tool(s): ${missingCore.join(", ")}.`,
        remediation: "Update REA or check OMR_REA_COMMAND.",
      });
    }
    const missingOptional = RECOMMENDED_REA_TOOLS.filter((name) => !have.has(name));
    if (version !== null && missingOptional.length > 0) {
      findings.push({
        severity: "warn",
        code: "optional_tools_missing",
        message: `REA does not expose recommended tool(s): ${missingOptional.join(", ")}; related commands may be limited.`,
      });
    }
  }

  if (protocolVersion && !SUPPORTED_MCP_PROTOCOLS.has(protocolVersion)) {
    findings.push({
      severity: "warn",
      code: "protocol_mismatch",
      message: `REA negotiated MCP protocol ${protocolVersion}, which omr has not been verified with.`,
    });
  }
  if (asRecord(identity?.["protocol_features"])?.["elicitation"] === false) {
    findings.push({
      severity: "info",
      code: "elicitation_server_inactive",
      message: "The connected REA reports protocol_features.elicitation=false; server-initiated elicitation prompts are inactive.",
    });
  }

  const status: ReaCompatStatus = findings.some((f) => f.severity === "error")
    ? "incompatible"
    : findings.some((f) => f.severity === "warn")
      ? "degraded"
      : version === null
        ? "unknown"
        : "compatible";
  return { ...base, status, findings };
};

export const formatReaCompatSummary = (report: ReaCompatReport): string => {
  const head = `${report.status}${report.version ? ` · REA ${report.version}` : ""} · supported ${report.supported_range}`;
  const issues = report.findings.filter((f) => f.severity !== "info").map((f) => `${f.code}: ${f.message}${f.remediation ? ` ${f.remediation}` : ""}`);
  return issues.length > 0 ? `${head} — ${issues.join(" | ")}` : head;
};
