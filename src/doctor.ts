import { buildOfflineSummary, type OfflineSource, type OfflineSummary } from "./airgap.js";
import type { BrowserStatusSnapshot } from "./browser.js";
import type { I18n } from "./i18n/index.js";
import type { ModelConfigInfo } from "./modelConfig.js";
import type { ExecutionMode } from "./policy.js";
import type { ReaPort } from "./rea.js";
import type { ReaLauncherSource } from "./reaLauncher.js";
import { normalized } from "./render.js";
import type {
  SandboxBackendId,
  SandboxBackendPreference,
  SandboxProbeSummary,
} from "./sandbox.js";
import { evaluateReaCompatibility, formatReaCompatSummary, type ReaCompatReport } from "./reaCompat.js";
import { formatReaIdentity } from "./setup.js";
import { asArray, asRecord, asString } from "./values.js";
import { VERSION } from "./version.js";

const SECRET_QUERY_PARAM_RE =
  /^(?:api[_-]?key|key|token|access[_-]?token|secret|auth|password|passwd|sig|signature)$/i;
const URL_IN_TEXT_RE = /https?:\/\/[^\s)"']+/gi;
const URL_USERINFO_RE = /\b(https?:\/\/)([^/\s:@]+(?::[^/\s@]+)?@)/gi;
const BEARER_RE = /\b(Bearer\s+)[^\s,;'"`]+/gi;
const KNOWN_TOKEN_RE =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;
const INLINE_KV_RE =
  /\b(api[_-]?key|token|secret|password|passwd|authorization)\s*([=:])\s*([^\s,;'"`]+)/gi;

export const redactUrl = (raw: string): string => {
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) {
      parsed.username = "***";
      parsed.password = "";
    }
    const entries = [...parsed.searchParams.entries()];
    let changed = false;
    const rebuilt = entries.map(([key, value]) => {
      if (SECRET_QUERY_PARAM_RE.test(key)) {
        changed = true;
        return `${encodeURIComponent(key)}=***`;
      }
      return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
    });
    if (changed) {
      const auth = parsed.username ? `${parsed.username}@` : "";
      return `${parsed.protocol}//${auth}${parsed.host}${parsed.pathname}?${rebuilt.join("&")}${parsed.hash}`;
    }
    return parsed.toString();
  } catch {
    return redactDoctorText(raw);
  }
};

export const redactDoctorText = (raw: string): string => {
  let out = raw.replace(URL_IN_TEXT_RE, (match) => redactUrl(match));
  out = out.replace(URL_USERINFO_RE, "$1***@");
  out = out.replace(BEARER_RE, "$1[REDACTED]");
  out = out.replace(KNOWN_TOKEN_RE, "[REDACTED]");
  out = out.replace(INLINE_KV_RE, (match, key: string, sep: string, value: string) =>
    value === "***" || value === "[REDACTED]" ? match : `${key}${sep}[REDACTED]`);
  return out;
};

export interface DoctorNativeProvider {
  readonly id: string;
  readonly name: string | null;
  readonly version: string | null;
  readonly status: "available" | "unavailable" | "unknown";
  readonly code: string | null;
  readonly reason: string | null;
  readonly bound: boolean;
}

export interface DoctorCapabilityProvider {
  readonly id: string;
  readonly name: string | null;
  readonly version: string | null;
  readonly status: "available" | "partial" | "unavailable";
  readonly available_groups: number;
  readonly total_groups: number;
  readonly unavailable_codes: readonly string[];
  readonly unavailable_reasons: readonly string[];
  readonly effects: readonly string[];
}

export interface DoctorSurfaceSummary {
  readonly surface: string;
  readonly total_tools: number;
  readonly available_tools: number;
  readonly target_required_tools: number;
  readonly unavailable_tools: number;
  readonly unavailable_reasons: readonly string[];
  readonly effects: readonly string[];
}

export interface DoctorReport {
  readonly schema: "omr-doctor/v1";
  readonly generated_at: string;
  readonly omr: { readonly version: string };
  readonly rea: {
    readonly version: string | null;
    readonly source: ReaLauncherSource | null;
    readonly path: string | null;
    readonly package_root: string | null;
    readonly protocol_version: string | null;
    readonly catalog_digest: string | null;
    readonly tool_count: number;
  };
  readonly rea_compat: ReaCompatReport;
  readonly offline: OfflineSummary;
  readonly binding: {
    readonly open: boolean;
    readonly provider_id: string | null;
    readonly provider_name: string | null;
    readonly provider_version: string | null;
    readonly target: string | null;
    readonly target_sha256: string | null;
  };
  readonly isolation: {
    readonly mode: ExecutionMode;
    readonly preferred_backend: SandboxBackendPreference;
    readonly active_backend: SandboxBackendId | null;
    readonly fail_closed: boolean;
    readonly backends: ReadonlyArray<{
      readonly id: SandboxBackendId;
      readonly available: boolean;
      readonly version: string | null;
      readonly image: string | null;
      readonly reason: string | null;
    }>;
  };
  readonly native_providers: readonly DoctorNativeProvider[];
  readonly capability_providers: readonly DoctorCapabilityProvider[];
  readonly surfaces: readonly DoctorSurfaceSummary[];
  readonly missing_requirements: readonly string[];
  readonly browser: {
    readonly tool_count: number;
    readonly camofox: {
      readonly reachable: boolean;
      readonly base_url: string;
      readonly container_state: string;
    };
    readonly local_browsers: readonly string[];
    readonly tor: {
      readonly available: boolean;
      readonly proxy_url: string;
    };
  };
  readonly model: {
    readonly disabled: boolean;
    readonly id: string;
    readonly provider_id: string | null;
    readonly base_url: string | null;
    readonly key_source: string | null;
    readonly config_file: string;
    readonly error: string | null;
  };
  readonly env_sources: readonly string[];
  readonly redacted: true;
}

export interface BuildDoctorReportInput {
  readonly binarySessionPayload: unknown;
  readonly rea: Pick<ReaPort, "serverVersion" | "launcher" | "tools"> | null;
  readonly browserStatus: BrowserStatusSnapshot;
  readonly browserToolCount: number;
  readonly envSources: readonly string[];
  readonly noModel: boolean;
  readonly modelId: string;
  readonly modelInfo: ModelConfigInfo | null;
  readonly modelError: string | null;
  readonly configPath: string;
  readonly currentTarget: string | null;
  readonly targetSha256?: string | null | undefined;
  readonly mode?: ExecutionMode | undefined;
  readonly sandboxProbe?: SandboxProbeSummary | null | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly offlineSource?: OfflineSource | null | undefined;
  readonly cliOffline?: boolean | undefined;
}

const optString = (value: unknown): string | null => {
  const s = asString(value).trim();
  return s ? s : null;
};

const uniqueStrings = (items: Iterable<string>): string[] => [...new Set(items)];

export const buildDoctorReport = (input: BuildDoctorReportInput): DoctorReport => {
  const record = asRecord(normalized(input.binarySessionPayload));
  const identity = asRecord(record?.["server_identity"]);
  const pkg = asRecord(identity?.["package"]);
  const srv = asRecord(identity?.["server"]);
  const digests = asRecord(asRecord(identity?.["catalog"])?.["digests"]);

  const reaVersion =
    optString(input.rea?.serverVersion) ??
    optString(srv?.["version"]) ??
    optString(pkg?.["version"]);
  const reaSource = input.rea?.launcher?.source ?? null;
  const reaPath = input.rea?.launcher?.path ?? optString(srv?.["command_path"]);

  const bindingRec = asRecord(record?.["analysis_provider_binding"]);
  const bindingProvider = asRecord(bindingRec?.["provider"]);
  const boundProviderId =
    optString(bindingProvider?.["id"]) ?? optString(bindingRec?.["provider_id"]);
  const binding = {
    open: record?.["open"] === true,
    provider_id: boundProviderId,
    provider_name: optString(bindingProvider?.["name"]),
    provider_version: optString(bindingProvider?.["version"]),
    target:
      optString(bindingRec?.["target"]) ??
      optString(bindingRec?.["path"]) ??
      input.currentTarget,
    target_sha256: input.targetSha256 ?? null,
  };
  const sboxProbe = input.sandboxProbe ?? {
    preferred: "auto" as SandboxBackendPreference,
    active: null,
    backends: [],
    failClosed: true,
  };
  const isolation = {
    mode: input.mode ?? "normal",
    preferred_backend: sboxProbe.preferred,
    active_backend: sboxProbe.active?.id ?? null,
    fail_closed: sboxProbe.failClosed,
    backends: sboxProbe.backends.map((b) => ({
      id: b.id,
      available: b.available,
      version: b.version,
      image: b.image,
      reason: b.reason ? redactDoctorText(b.reason) : null,
    })),
  };

  const nativeStatusOrder = { available: 0, unavailable: 1, unknown: 2 } as const;
  const nativeProviders: DoctorNativeProvider[] = [];
  for (const item of asArray(record?.["analysis_provider_candidates"])) {
    const entry = asRecord(item);
    const provider = asRecord(entry?.["provider"]);
    const availability = asRecord(entry?.["availability"]);
    const id = optString(provider?.["id"]);
    if (!id) continue;
    const rawStatus = optString(availability?.["status"]);
    const status =
      rawStatus === "available"
        ? "available"
        : rawStatus === "unavailable"
          ? "unavailable"
          : "unknown";
    const reason = optString(availability?.["reason"]);
    nativeProviders.push({
      id,
      name: optString(provider?.["name"]),
      version: optString(provider?.["version"]),
      status,
      code: optString(availability?.["code"]),
      reason: reason ? redactDoctorText(reason) : null,
      bound: boundProviderId !== null && boundProviderId === id,
    });
  }
  nativeProviders.sort(
    (a, b) => nativeStatusOrder[a.status] - nativeStatusOrder[b.status] || a.id.localeCompare(b.id),
  );

  const capStatusOrder = { available: 0, partial: 1, unavailable: 2 } as const;
  const capabilityProviders: DoctorCapabilityProvider[] = [];
  for (const item of asArray(record?.["capabilities"])) {
    const entry = asRecord(item);
    const provider = asRecord(entry?.["provider"]);
    const id = optString(provider?.["id"]);
    if (!id) continue;
    const groups = asArray(entry?.["groups"]);
    let availableGroups = 0;
    const codes: string[] = [];
    const reasons: string[] = [];
    const effects: string[] = [];
    for (const rawGroup of groups) {
      const group = asRecord(rawGroup);
      if (!group) continue;
      if (group["available"] === true) {
        availableGroups += 1;
      } else {
        const code = optString(group["availability_code"]);
        if (code) codes.push(code);
        const reason = optString(group["reason"]);
        if (reason) reasons.push(redactDoctorText(reason));
      }
      for (const eff of asArray(group["effects"])) {
        const effName = optString(eff);
        if (effName) effects.push(effName);
      }
    }
    const totalGroups = groups.length;
    const status =
      totalGroups > 0 && availableGroups === totalGroups
        ? "available"
        : availableGroups > 0
          ? "partial"
          : "unavailable";
    capabilityProviders.push({
      id,
      name: optString(provider?.["name"]),
      version: optString(provider?.["version"]),
      status,
      available_groups: availableGroups,
      total_groups: totalGroups,
      unavailable_codes: uniqueStrings(codes).sort(),
      unavailable_reasons: uniqueStrings(reasons),
      effects: uniqueStrings(effects).sort(),
    });
  }
  capabilityProviders.sort(
    (a, b) => capStatusOrder[a.status] - capStatusOrder[b.status] || a.id.localeCompare(b.id),
  );

  const toolAvail = asRecord(record?.["tool_availability"]);
  const surfaceBuckets = new Map<
    string,
    {
      total: number;
      available: number;
      targetRequired: number;
      unavailable: number;
      reasons: Set<string>;
      effects: Set<string>;
    }
  >();
  for (const rawGroup of asArray(toolAvail?.["groups"])) {
    const group = asRecord(rawGroup);
    if (!group) continue;
    const surface = optString(group["surface"]) ?? "other";
    const names = asArray(group["names"]).filter((n) => typeof n === "string");
    const count = names.length;
    let bucket = surfaceBuckets.get(surface);
    if (!bucket) {
      bucket = {
        total: 0,
        available: 0,
        targetRequired: 0,
        unavailable: 0,
        reasons: new Set(),
        effects: new Set(),
      };
      surfaceBuckets.set(surface, bucket);
    }
    bucket.total += count;
    const reason = optString(group["reason"]);
    if (group["available"] === true) {
      bucket.available += count;
    } else if (reason === "target_required") {
      bucket.targetRequired += count;
    } else {
      bucket.unavailable += count;
      if (reason && reason !== "available") bucket.reasons.add(redactDoctorText(reason));
      const remediation = optString(group["remediation"]);
      if (remediation) bucket.reasons.add(redactDoctorText(remediation));
    }
    for (const eff of asArray(group["effects"])) {
      const effName = optString(eff);
      if (effName) bucket.effects.add(effName);
    }
  }
  const surfaces: DoctorSurfaceSummary[] = [...surfaceBuckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([surface, bucket]) => ({
      surface,
      total_tools: bucket.total,
      available_tools: bucket.available,
      target_required_tools: bucket.targetRequired,
      unavailable_tools: bucket.unavailable,
      unavailable_reasons: [...bucket.reasons],
      effects: [...bucket.effects].sort(),
    }));

  const missingRequirements = uniqueStrings(
    asArray(asRecord(toolAvail?.["client_requirements"])?.["missing_required"])
      .map(optString)
      .filter((s): s is string => Boolean(s))
      .map(redactDoctorText),
  );

  return {
    schema: "omr-doctor/v1",
    generated_at: new Date().toISOString(),
    omr: { version: VERSION },
    rea: {
      version: reaVersion,
      source: reaSource,
      path: reaPath,
      package_root: optString(pkg?.["root_path"]),
      protocol_version: optString(identity?.["negotiated_protocol_version"]),
      catalog_digest: optString(digests?.["combined_sha256"]),
      tool_count: input.rea?.tools().length ?? 0,
    },
    rea_compat: evaluateReaCompatibility({
      serverVersion: reaVersion,
      toolNames: input.rea?.tools().map((tool) => tool.name) ?? [],
      binarySessionPayload: input.binarySessionPayload,
      env: input.env,
    }),
    offline: buildOfflineSummary(
      input.env ?? {},
      input.modelInfo ? redactUrl(input.modelInfo.config.baseUrl) : null,
      input.cliOffline ?? false,
      null,
      input.offlineSource ?? null,
    ),
    binding,
    isolation,
    native_providers: nativeProviders,
    capability_providers: capabilityProviders,
    surfaces,
    missing_requirements: missingRequirements,
    browser: {
      tool_count: input.browserToolCount,
      camofox: {
        reachable: input.browserStatus.camofox.reachable,
        base_url: redactUrl(input.browserStatus.camofox.baseUrl),
        container_state: input.browserStatus.camofox.containerState,
      },
      local_browsers: input.browserStatus.installed.filter((b) => b.binary).map((b) => b.id),
      tor: {
        available: input.browserStatus.tor.available,
        proxy_url: redactUrl(input.browserStatus.tor.proxyUrl),
      },
    },
    model: {
      disabled: input.noModel,
      id: input.noModel ? "no-model" : input.modelId,
      provider_id: input.modelInfo?.config.providerId ?? null,
      base_url: input.modelInfo ? redactUrl(input.modelInfo.config.baseUrl) : null,
      key_source: input.modelInfo?.keySource ?? null,
      config_file: input.modelInfo?.file ?? input.configPath,
      error: input.modelError ? redactDoctorText(input.modelError) : null,
    },
    env_sources: [...input.envSources],
    redacted: true,
  };
};

export const renderDoctorReport = (report: DoctorReport, i18n: I18n): string => {
  const { t } = i18n;
  const lines: string[] = [
    `omr ${report.omr.version} · ${t("doctor.backend", {
      tools: report.rea.tool_count,
      browserTools: report.browser.tool_count,
    })}`,
  ];

  const reaId = formatReaIdentity(
    {
      serverVersion: report.rea.version,
      launcher:
        report.rea.source && report.rea.path
          ? { source: report.rea.source, path: report.rea.path }
          : undefined,
    },
    t,
  );
  if (reaId) {
    lines.push(
      `REA  ${reaId}${report.rea.protocol_version ? ` · MCP ${report.rea.protocol_version}` : ""}`,
    );
  }

  lines.push(`${t("doctor.compat")}  ${formatReaCompatSummary(report.rea_compat)}`);

  if (report.binding.open || report.binding.provider_id) {
    const prov = report.binding.provider_id ?? "-";
    const ver = report.binding.provider_version ? ` v${report.binding.provider_version}` : "";
    const target = report.binding.target ? ` · ${report.binding.target}` : "";
    const sha = report.binding.target_sha256 ? ` · sha256:${report.binding.target_sha256.slice(0, 12)}…` : "";
    lines.push(`${t("doctor.binding")}  ${prov}${ver}${target}${sha}`);
  }
  const isoBackends =
    report.isolation.backends.length > 0
      ? report.isolation.backends
          .map(
            (b) =>
              `${b.available ? "✓" : "✗"} ${b.id}${b.image ? ` (${b.image})` : ""}`,
          )
          .join(" · ")
      : report.isolation.active_backend ?? "-";
  lines.push(
    `${t("doctor.isolation")}  mode=${report.isolation.mode} · active=${report.isolation.active_backend ?? "none"} · ${isoBackends}`,
  );

  lines.push(
    `${t("doctor.offline")}  ${report.offline.enabled ? t("offline.on", { source: report.offline.source }) : t("offline.off")}${report.offline.enabled && report.offline.active_endpoint && report.offline.active_endpoint_loopback === false ? ` · ${t("offline.nonLoopback")}` : ""}`,
  );

  if (report.native_providers.length > 0) {
    lines.push(`${t("doctor.nativeProviders")}:`);
    for (const p of report.native_providers) {
      const mark = p.status === "available" ? "✓" : p.status === "unavailable" ? "✗" : "?";
      const ver = p.version ? ` v${p.version}` : "";
      const code = p.code ? ` [${p.code}]` : "";
      const reason = p.reason ? ` — ${p.reason}` : "";
      const bound = p.bound ? " (bound)" : "";
      lines.push(`  ${mark} ${p.id.padEnd(18)}${ver}${code}${reason}${bound}`);
    }
  }

  if (report.capability_providers.length > 0) {
    lines.push(`${t("doctor.capabilityProviders")}:`);
    for (const c of report.capability_providers) {
      const mark = c.status === "available" ? "✓" : c.status === "partial" ? "◐" : "✗";
      const ver = c.version ? ` v${c.version}` : "";
      const codes = c.unavailable_codes.length > 0 ? ` [${c.unavailable_codes.join(", ")}]` : "";
      const reason = c.unavailable_reasons.length > 0 ? ` — ${c.unavailable_reasons[0]}` : "";
      lines.push(`  ${mark} ${c.id.padEnd(18)} ${c.available_groups}/${c.total_groups}${ver}${codes}${reason}`);
    }
  }

  if (report.surfaces.length > 0) {
    lines.push(`${t("doctor.surfaces")}:`);
    for (const s of report.surfaces) {
      const parts = [t("doctor.surfaceReady", { available: s.available_tools, total: s.total_tools })];
      if (s.target_required_tools > 0) {
        parts.push(t("doctor.surfaceTargetRequired", { count: s.target_required_tools }));
      }
      if (s.unavailable_tools > 0) {
        parts.push(t("doctor.surfaceUnavailable", { count: s.unavailable_tools }));
      }
      const reason = s.unavailable_reasons.length > 0 ? ` — ${s.unavailable_reasons[0]}` : "";
      lines.push(`  ${s.surface.padEnd(18)} ${parts.join(" · ")}${reason}`);
    }
  }

  for (const feature of report.missing_requirements) {
    lines.push(`  ! ${t("render.missingFeature", { feature })}`);
  }

  const camoLabel = report.browser.camofox.reachable
    ? t("doctor.camoOnline", { url: report.browser.camofox.base_url })
    : t("doctor.camoOffline", { state: report.browser.camofox.container_state });
  const torLabel = report.browser.tor.available
    ? t("doctor.torOnline", { url: report.browser.tor.proxy_url })
    : t("doctor.torStandby");
  const installedBrowsers = report.browser.local_browsers.join(", ");
  lines.push(
    `${t("doctor.browser")} ${camoLabel} · ${t("doctor.local")} [${installedBrowsers || t("hud.none")}] · ${torLabel}`,
  );
  lines.push(
    `${t("status.environment")}  ${report.env_sources.length > 0 ? report.env_sources.join(", ") : t("doctor.shellOnly")}`,
  );
  lines.push(
    `${t("hud.model")}  ${report.model.disabled ? t("status.noModel") : report.model.id}${report.model.base_url ? ` · ${report.model.base_url} · ${t("doctor.key")} ${report.model.key_source ?? "-"}` : ""}`,
  );
  lines.push(
    `${t("doctor.config")}  ${report.model.config_file}${report.model.error ? ` (${report.model.error})` : ""}`,
  );

  return lines.join("\n");
};
