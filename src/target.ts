import { createHash } from "node:crypto";
import { createReadStream, readdirSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { completionPath, localFilePath } from "./platform.js";

export const MAX_TARGET_DIGEST_BYTES = 512 * 1024 * 1024;

/**
 * Stream a regular target file's SHA-256 hex digest without buffering the whole
 * artifact into RAM. Returns `null` for absent paths, directories, or files
 * exceeding `maxBytes`.
 */
export const computeTargetSha256 = async (
  path: string | null | undefined,
  options?: { readonly maxBytes?: number; readonly signal?: AbortSignal },
): Promise<string | null> => {
  if (!path) return null;
  const maxBytes = options?.maxBytes ?? MAX_TARGET_DIGEST_BYTES;
  try {
    options?.signal?.throwIfAborted();
    const info = await stat(path);
    if (!info.isFile() || info.size > maxBytes) return null;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path, {
      ...(options?.signal ? { signal: options.signal } : {}),
    })) {
      hash.update(chunk);
    }
    return hash.digest("hex");
  } catch {
    return null;
  }
};

export const shortDigest = (
  sha256: string | null | undefined,
  length = 12,
): string | null => (sha256 ? `${sha256.slice(0, length)}…` : null);

export const TARGET_EXTENSIONS = [
  ".apk",
  ".aab",
  ".ipa",
  ".dmg",
  ".asar",
  ".exe",
  ".dll",
  ".sys",
  ".so",
  ".dylib",
  ".elf",
  ".bin",
  ".ko",
  ".o",
  ".wasm",
  ".dex",
  ".jar",
  ".pcap",
  ".pcapng",
  ".fw",
  ".img",
  ".rom",
  ".dmp",
  ".macho",
] as const;

const isTargetFilename = (name: string): boolean => {
  const lower = name.toLowerCase();
  return TARGET_EXTENSIONS.some((ext) => lower.endsWith(ext));
};

/** Strip surrounding quotes, expand `~`, and resolve relative paths against `cwd`. */
export const resolveTargetPath = (raw: string, cwd = process.cwd()): string => {
  let text = raw.trim();
  if (
    (text.startsWith('"') && text.endsWith('"') && text.length >= 2) ||
    (text.startsWith("'") && text.endsWith("'") && text.length >= 2)
  ) {
    text = text.slice(1, -1).trim();
  }
  if (!text) return "";
  if (/^file:/i.test(text)) {
    try { return localFilePath(text); } catch { return ""; }
  }
  if (text === "~") return homedir();
  if (text.startsWith("~/") || text.startsWith("~\\")) {
    return join(homedir(), text.slice(2));
  }
  return resolve(cwd, text);
};

/** Shallow scan (<= 256 entries, zero file reads) for candidate artifacts in `cwd`. */
export const listTargetCandidates = async (cwd: string): Promise<string[]> => {
  let entries;
  try {
    entries = await readdir(cwd, { withFileTypes: true });
  } catch {
    return [];
  }
  const matches: string[] = [];
  for (const entry of entries.slice(0, 256)) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isFile() && isTargetFilename(entry.name)) {
      matches.push(resolve(cwd, entry.name));
    } else if (
      entry.isDirectory() &&
      entry.name.toLowerCase().endsWith(".app")
    ) {
      matches.push(resolve(cwd, entry.name));
    }
  }
  return matches.sort((a, b) => a.localeCompare(b));
};

export const detectTarget = async (cwd: string): Promise<string | null> => {
  const files = await listTargetCandidates(cwd);
  return files.length === 1 ? files[0]! : null;
};

/**
 * Fast filesystem completion for `/open <Tab>` and `/export <Tab>` in the TUI.
 * Prioritizes recognizable reverse-engineering artifacts first, then directories.
 */
export const completePathInput = (
  partial: string,
  cwd = process.cwd(),
): string[] => {
  const { searchDir, prefix, displayDirPrefix } = completionPath(partial.replace(/^["']/, ""), cwd);

  let entries;
  try {
    entries = readdirSync(searchDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const scored: Array<{ text: string; rank: number }> = [];
  for (const entry of entries.slice(0, 256)) {
    if (!prefix && entry.name.startsWith(".")) continue;
    if (prefix && !entry.name.toLowerCase().startsWith(prefix)) continue;
    const isDir = entry.isDirectory();
    const isTarget = entry.isFile() && isTargetFilename(entry.name);
    const suffix = isDir ? "/" : "";
    const rawCandidate = `${displayDirPrefix}${entry.name}${suffix}`;
    const formatted = rawCandidate.includes(" ")
      ? `"${rawCandidate}"`
      : rawCandidate;
    const rank = isTarget ? 0 : isDir ? 1 : 2;
    scored.push({ text: formatted, rank });
  }

  return scored
    .sort((a, b) => a.rank - b.rank || a.text.localeCompare(b.text))
    .slice(0, 24)
    .map((item) => item.text);
};
