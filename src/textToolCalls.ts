import type { ChatToolCall } from "./model.js";

export type TextToolCallFormat = "dsml" | "deepseek" | "hermes";

export interface TextToolCallExtraction {
  calls: ChatToolCall[];
  remaining: string;
  format: TextToolCallFormat;
}

interface RawCall {
  name: string;
  args: unknown;
}

interface Match {
  calls: RawCall[];
  start: number;
  end: number;
}

const BAR = "[｜|]";

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseJson = (raw: string): unknown => {
  try {
    return JSON.parse(raw.trim());
  } catch {
    return undefined;
  }
};

const matchDsml = (text: string): Match | null => {
  const invokeRe = new RegExp(
    `<${BAR}DSML${BAR}\\s*invoke\\s+name\\s*=\\s*"([^"]+)"\\s*>([\\s\\S]*?)<\\/${BAR}DSML${BAR}\\s*invoke\\s*>`,
    "g",
  );
  const wrapperRe = new RegExp(`<${BAR}DSML${BAR}\\s*(?:function_)?calls\\s*>`, "g");
  const closeRe = new RegExp(`^\\s*<\\/${BAR}DSML${BAR}\\s*(?:function_)?calls\\s*>`);
  let wrapperStart = -1;
  for (let m = wrapperRe.exec(text); m; m = wrapperRe.exec(text)) wrapperStart = m.index;
  const invokes: Array<{ name: string; body: string; start: number; end: number }> = [];
  for (let m = invokeRe.exec(text); m; m = invokeRe.exec(text)) {
    invokes.push({ name: m[1]!, body: m[2]!, start: m.index, end: m.index + m[0].length });
  }
  const scoped = wrapperStart >= 0 ? invokes.filter((i) => i.start > wrapperStart) : invokes;
  if (scoped.length === 0) return null;
  const calls: RawCall[] = scoped.map((invoke) => {
    const paramRe = new RegExp(
      `<${BAR}DSML${BAR}\\s*parameter\\s+name\\s*=\\s*"([^"]+)"(?:\\s+string\\s*=\\s*"(true|false)")?\\s*>([\\s\\S]*?)<\\/${BAR}DSML${BAR}\\s*parameter\\s*>`,
      "g",
    );
    const args: Record<string, unknown> = {};
    for (let p = paramRe.exec(invoke.body); p; p = paramRe.exec(invoke.body)) {
      const raw = p[3]!;
      if (p[2] === "true") args[p[1]!] = raw;
      else {
        const parsed = parseJson(raw);
        args[p[1]!] = parsed === undefined ? raw : parsed;
      }
    }
    return { name: invoke.name, args };
  });
  const last = scoped[scoped.length - 1]!;
  let end = last.end;
  const close = closeRe.exec(text.slice(end));
  if (close) end += close[0].length;
  const start = wrapperStart >= 0 ? wrapperStart : scoped[0]!.start;
  return { calls, start, end };
};

const matchDeepSeekLegacy = (text: string): Match | null => {
  const blockRe = new RegExp(
    `<${BAR}tool[▁_ ]call[▁_ ]begin${BAR}>([\\s\\S]*?)<${BAR}tool[▁_ ]call[▁_ ]end${BAR}>`,
    "g",
  );
  const sepRe = new RegExp(`<${BAR}tool[▁_ ]sep${BAR}>`);
  const blocks: Array<{ index: number; end: number; body: string }> = [];
  for (let m = blockRe.exec(text); m; m = blockRe.exec(text)) {
    blocks.push({ index: m.index, end: m.index + m[0].length, body: m[1]! });
  }
  if (blocks.length === 0) return null;
  const calls: RawCall[] = [];
  for (const block of blocks) {
    const parts = block.body.split(sepRe);
    const first = (parts[0] ?? "").trim();
    let name: string;
    let rawArgs: string;
    if (first === "function") {
      const rest = parts.slice(1).join("\n");
      const newline = rest.indexOf("\n");
      name = (newline === -1 ? rest : rest.slice(0, newline)).trim();
      rawArgs = newline === -1 ? "" : rest.slice(newline + 1);
    } else {
      name = first;
      rawArgs = parts.slice(1).join("\n");
    }
    rawArgs = rawArgs.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
    const parsed = rawArgs ? parseJson(rawArgs) : {};
    calls.push({ name, args: parsed });
  }
  let start = blocks[0]!.index;
  let end = blocks[blocks.length - 1]!.end;
  const beginWrap = new RegExp(`<${BAR}tool[▁_ ]calls[▁_ ]begin${BAR}>\\s*$`).exec(text.slice(0, start));
  if (beginWrap) start = beginWrap.index;
  const endWrap = new RegExp(`^\\s*<${BAR}tool[▁_ ]calls[▁_ ]end${BAR}>`).exec(text.slice(end));
  if (endWrap) end += endWrap[0].length;
  return { calls, start, end };
};

const matchHermes = (text: string): Match | null => {
  const re = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g;
  const blocks: Array<{ index: number; end: number; body: string }> = [];
  for (let m = re.exec(text); m; m = re.exec(text)) {
    blocks.push({ index: m.index, end: m.index + m[0].length, body: m[1]! });
  }
  if (blocks.length === 0) return null;
  const calls: RawCall[] = [];
  for (const block of blocks) {
    const parsed = parseJson(block.body);
    if (!isPlainObject(parsed) || typeof parsed["name"] !== "string") {
      calls.push({ name: "", args: undefined });
      continue;
    }
    let args: unknown = parsed["arguments"] ?? parsed["parameters"] ?? {};
    if (typeof args === "string") args = parseJson(args);
    calls.push({ name: parsed["name"], args });
  }
  return { calls, start: blocks[0]!.index, end: blocks[blocks.length - 1]!.end };
};

/**
 * Find tool calls a model wrote as text (DeepSeek DSML, legacy DeepSeek markers, Hermes `<tool_call>`) instead
 * of through the function-calling interface. The extraction is all-or-nothing: unknown tool names, non-object
 * arguments, or (when `requireTrailing`) prose after the calls make it return null so nothing is half-executed.
 */
export const extractTextToolCalls = (
  text: string,
  knownTools: ReadonlySet<string>,
  idPrefix: string,
  options: { requireTrailing: boolean },
): TextToolCallExtraction | null => {
  if (!text) return null;
  const attempts: Array<[TextToolCallFormat, (value: string) => Match | null]> = [
    ["dsml", matchDsml],
    ["deepseek", matchDeepSeekLegacy],
    ["hermes", matchHermes],
  ];
  for (const [format, matcher] of attempts) {
    const match = matcher(text);
    if (!match) continue;
    if (match.calls.length === 0) return null;
    if (options.requireTrailing && text.slice(match.end).trim().length > 0) return null;
    const calls: ChatToolCall[] = [];
    for (const [index, call] of match.calls.entries()) {
      if (!knownTools.has(call.name) || !isPlainObject(call.args)) return null;
      calls.push({
        id: `${idPrefix}_${index}`,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.args) },
      });
    }
    const remaining = `${text.slice(0, match.start)}${text.slice(match.end)}`.trimEnd();
    return { calls, remaining, format };
  }
  return null;
};
