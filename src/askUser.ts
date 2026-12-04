import { performance } from "node:perf_hooks";
import type { BrokerOutcome } from "./broker.js";
import type { ExecutionStore } from "./execution.js";
import type { I18n } from "./i18n/index.js";
import type { LocalTool } from "./localTools.js";
import { asArray, asNumber, asRecord, asString } from "./values.js";

export interface AskUserOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string | undefined;
  readonly recommended?: boolean | undefined;
}

export interface AskUserNumericConstraint {
  readonly integer: boolean;
  readonly minimum?: number | undefined;
  readonly maximum?: number | undefined;
}

export interface AskUserQuestion {
  readonly id: string;
  readonly header?: string | undefined;
  readonly question: string;
  readonly kind: "choice" | "text";
  readonly multiSelect: boolean;
  readonly allowCustom: boolean;
  readonly customPlaceholder?: string | undefined;
  readonly defaultValue?: string | undefined;
  readonly required: boolean;
  readonly options: readonly AskUserOption[];
  readonly numeric?: AskUserNumericConstraint | undefined;
}

export interface AskUserRequest {
  readonly title?: string | undefined;
  readonly context?: string | undefined;
  readonly source?: "agent" | "mcp_elicitation" | undefined;
  readonly questions: readonly AskUserQuestion[];
}

export interface AskUserAnswer {
  readonly id: string;
  readonly question: string;
  readonly selectedOptionIds: readonly string[];
  readonly selectedLabels: readonly string[];
  readonly customText: string | null;
  readonly value: string | readonly string[];
  readonly usedRecommended: boolean;
}

export interface AskUserResponse {
  readonly status: "answered" | "cancelled" | "unavailable";
  readonly reason?: string | null | undefined;
  readonly answers: readonly AskUserAnswer[];
  readonly durationMs: number;
}

export type AskUserHandler = (
  request: AskUserRequest,
  signal?: AbortSignal,
) => Promise<AskUserResponse>;

export type McpElicitResult =
  | {
      readonly action: "accept";
      readonly content: Record<string, string | number | boolean | string[]>;
    }
  | { readonly action: "decline" | "cancel" };

export interface ElicitFieldMeta {
  readonly field: string;
  readonly type:
    | "string"
    | "number"
    | "integer"
    | "boolean"
    | "enum"
    | "multi_enum";
  readonly required: boolean;
}

const RECOMMENDED_TAG_RE = /\s*[\(\[]\s*(?:recommended|önerilen)\s*[\)\]]\s*/gi;
const OTHER_OPTION_LABEL_RE =
  /^(?:other|custom|diğer|başka|özel)(?:\s*\(.*\)|[\s:….-]*(?:specify|write|enter|yaz|belirt|input).*)?$/i;

const cleanOptionLabel = (
  rawLabel: string,
): { label: string; taggedRecommended: boolean } => {
  RECOMMENDED_TAG_RE.lastIndex = 0;
  const taggedRecommended = RECOMMENDED_TAG_RE.test(rawLabel);
  RECOMMENDED_TAG_RE.lastIndex = 0;
  const label = rawLabel
    .replace(RECOMMENDED_TAG_RE, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  return { label: label || rawLabel.trim(), taggedRecommended };
};

const normalizeOption = (
  raw: unknown,
  index: number,
  usedIds: Set<string>,
): AskUserOption => {
  if (typeof raw === "string") {
    const cleaned = cleanOptionLabel(raw);
    if (!cleaned.label) {
      throw new Error(`Option #${index + 1} requires a non-empty label.`);
    }
    let id = `opt-${index + 1}`;
    while (usedIds.has(id)) id = `${id}_`;
    usedIds.add(id);
    return {
      id,
      label: cleaned.label,
      ...(cleaned.taggedRecommended ? { recommended: true } : {}),
    };
  }
  const rec = asRecord(raw);
  if (!rec) {
    throw new Error(`Option #${index + 1} must be an object or string.`);
  }
  const rawLabel = asString(rec["label"]).trim();
  if (!rawLabel) {
    throw new Error(`Option #${index + 1} requires a non-empty \`label\`.`);
  }
  const cleaned = cleanOptionLabel(rawLabel);
  const rawId = asString(rec["id"]).trim();
  let id = rawId || `opt-${index + 1}`;
  while (usedIds.has(id)) id = `${id}_${index + 1}`;
  usedIds.add(id);
  const description = asString(rec["description"]).trim() || undefined;
  const recommended =
    rec["recommended"] === true || cleaned.taggedRecommended ? true : undefined;
  return {
    id,
    label: cleaned.label,
    ...(description ? { description } : {}),
    ...(recommended ? { recommended: true } : {}),
  };
};

const normalizeQuestion = (
  raw: unknown,
  index: number,
  usedQuestionIds: Set<string>,
): AskUserQuestion => {
  const rec = asRecord(raw);
  if (!rec) {
    throw new Error(`Question #${index + 1} must be a JSON object.`);
  }
  const questionText = asString(rec["question"]).trim();
  if (!questionText) {
    throw new Error(`Question #${index + 1} requires a non-empty \`question\`.`);
  }
  const rawId = asString(rec["id"]).trim();
  let id = rawId || `q${index + 1}`;
  while (usedQuestionIds.has(id)) id = `${id}_${index + 1}`;
  usedQuestionIds.add(id);

  const header = asString(rec["header"]).trim() || undefined;
  const multiSelect = Boolean(rec["multi_select"] ?? rec["multiSelect"]);

  const rawOptions = asArray(rec["options"]).slice(0, 8);
  const usedOptIds = new Set<string>();
  let options = rawOptions.map((item, optIdx) =>
    normalizeOption(item, optIdx, usedOptIds),
  );

  const explicitAllowCustom =
    typeof rec["allow_custom"] === "boolean"
      ? rec["allow_custom"]
      : typeof rec["allowCustom"] === "boolean"
        ? rec["allowCustom"]
        : undefined;
  const kind: "choice" | "text" = options.length > 0 ? "choice" : "text";
  const allowCustom =
    kind === "choice" ? (explicitAllowCustom ?? true) : false;

  // Strip a trailing caller-supplied "Other" option when the UI already provides custom text input.
  if (allowCustom && options.length >= 2) {
    const last = options[options.length - 1]!;
    if (OTHER_OPTION_LABEL_RE.test(last.label)) {
      options = options.slice(0, -1);
    }
  }

  const customPlaceholder =
    asString(rec["custom_placeholder"] ?? rec["customPlaceholder"]).trim() ||
    undefined;
  const defaultValue =
    asString(rec["default_value"] ?? rec["defaultValue"]).trim() || undefined;
  const required = rec["required"] !== false;

  const numRec = asRecord(rec["numeric"]);
  const numeric: AskUserNumericConstraint | undefined = numRec
    ? {
        integer: numRec["integer"] === true,
        ...(asNumber(numRec["minimum"]) !== null
          ? { minimum: asNumber(numRec["minimum"])! }
          : {}),
        ...(asNumber(numRec["maximum"]) !== null
          ? { maximum: asNumber(numRec["maximum"])! }
          : {}),
      }
    : undefined;

  return {
    id,
    ...(header ? { header } : {}),
    question: questionText,
    kind,
    multiSelect,
    allowCustom,
    ...(customPlaceholder ? { customPlaceholder } : {}),
    ...(defaultValue ? { defaultValue } : {}),
    required,
    options,
    ...(numeric ? { numeric } : {}),
  };
};

export const normalizeAskUserInput = (raw: unknown): AskUserRequest => {
  const rec = asRecord(raw);
  if (!rec) {
    throw new Error("omr_ask_user input must be a JSON object.");
  }
  const rawQuestions = asArray(rec["questions"]);
  if (rawQuestions.length === 0 || rawQuestions.length > 6) {
    throw new Error("omr_ask_user requires between 1 and 6 questions.");
  }
  const usedIds = new Set<string>();
  const questions = rawQuestions.map((item, idx) =>
    normalizeQuestion(item, idx, usedIds),
  );
  const title = asString(rec["title"]).trim() || undefined;
  const context = asString(rec["context"]).trim() || undefined;
  return {
    ...(title ? { title } : {}),
    ...(context ? { context } : {}),
    source: "agent",
    questions,
  };
};

export const validateAskUserTextValue = (
  question: AskUserQuestion,
  rawText: string,
  i18n?: I18n,
): string | null => {
  const trimmed = rawText.trim();
  if (!trimmed) {
    if (!question.required) return null;
    return i18n ? i18n.t("ask.requiredHint") : "An answer is required.";
  }
  const numSpec = question.numeric;
  if (numSpec) {
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      return i18n
        ? i18n.t("ask.invalidNumber")
        : "Please enter a valid number.";
    }
    if (numSpec.integer && !Number.isInteger(parsed)) {
      return i18n
        ? i18n.t("ask.invalidInteger")
        : "Please enter a whole integer.";
    }
    if (numSpec.minimum !== undefined && parsed < numSpec.minimum) {
      return i18n
        ? i18n.t("ask.numberMin", { min: String(numSpec.minimum) })
        : `Value must be at least ${numSpec.minimum}.`;
    }
    if (numSpec.maximum !== undefined && parsed > numSpec.maximum) {
      return i18n
        ? i18n.t("ask.numberMax", { max: String(numSpec.maximum) })
        : `Value must be at most ${numSpec.maximum}.`;
    }
  }
  return null;
};

export const formatAskUserOutcome = (
  request: AskUserRequest,
  response: AskUserResponse,
): BrokerOutcome => {
  const structured = {
    schema: "omr-ask-user/v1",
    status: response.status,
    reason: response.reason ?? null,
    answers: response.answers,
  };
  let text: string;
  if (response.status === "answered") {
    const lines = [
      `Operator answered ${response.answers.length} question(s)${request.title ? ` (${request.title})` : ""}:`,
    ];
    for (const ans of response.answers) {
      const valText = Array.isArray(ans.value)
        ? ans.value.join(", ")
        : String(ans.value || "(empty)");
      const tags = [
        ans.usedRecommended ? "recommended" : "",
        ans.customText !== null ? "custom" : "",
      ].filter(Boolean);
      const suffix = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
      lines.push(`- ${ans.id} ("${ans.question}"): ${valText}${suffix}`);
    }
    text = lines.join("\n");
  } else if (response.status === "cancelled") {
    text = `Operator cancelled or dismissed the prompt${response.reason ? ` (${response.reason})` : ""}. Proceed cautiously or adjust the approach without assuming unconfirmed preferences.`;
  } else {
    text = `Interactive user prompting is unavailable in this environment (${response.reason ?? "non-interactive session"}). Proceed with reasonable defaults or explain what input is needed.`;
  }
  return {
    tool: "omr_ask_user",
    text,
    structuredContent: structured,
    isError: false,
    durationMs: response.durationMs,
    evidenceIds: [],
  };
};

export const askUserTool = (
  handler: AskUserHandler,
  _events?: ExecutionStore,
): LocalTool => ({
  definition: {
    type: "function",
    function: {
      name: "omr_ask_user",
      description:
        "Ask the operator 1–6 structured clarification, choice, or free-text questions interactively. Supports single/multi-select options with `recommended: true` (highlighted as Recommended) and automatically provides a custom 'Other' text input for choices unless `allow_custom: false`. Never pass an explicit 'Other' option. In non-interactive/headless mode, returns status='unavailable'.",
      parameters: {
        type: "object",
        properties: {
          title: {
            type: "string",
            description: "Short modal title shown to the operator.",
          },
          context: {
            type: "string",
            description:
              "Concise factual context explaining why input is needed.",
          },
          questions: {
            type: "array",
            minItems: 1,
            maxItems: 6,
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                header: {
                  type: "string",
                  description: "Short tab label (1-3 words).",
                },
                question: {
                  type: "string",
                  description: "Clear question text.",
                },
                multi_select: {
                  type: "boolean",
                  description:
                    "Allow toggling multiple choices (default false).",
                },
                allow_custom: {
                  type: "boolean",
                  description:
                    "Show custom free-text 'Other' box below choices (default true when options exist).",
                },
                custom_placeholder: { type: "string" },
                default_value: { type: "string" },
                options: {
                  type: "array",
                  maxItems: 8,
                  items: {
                    type: "object",
                    properties: {
                      id: { type: "string" },
                      label: { type: "string" },
                      description: { type: "string" },
                      recommended: {
                        type: "boolean",
                        description:
                          "Highlight this option as Recommended and pre-focus it.",
                      },
                    },
                    required: ["label"],
                    additionalProperties: false,
                  },
                },
              },
              required: ["question"],
              additionalProperties: false,
            },
          },
        },
        required: ["questions"],
        additionalProperties: false,
      },
    },
  },
  backend: "local",
  readOnly: () => false,
  invoke: async (args, signal) => {
    signal?.throwIfAborted();
    const request = normalizeAskUserInput(args);
    const response = await handler(request, signal);
    return formatAskUserOutcome(request, response);
  },
});

const cancelledResponse = (
  started: number,
  reason: string,
  answers: readonly AskUserAnswer[] = [],
): AskUserResponse => ({
  status: "cancelled",
  reason,
  answers,
  durationMs: Math.round(performance.now() - started),
});

const isCancelToken = (raw: string): boolean => {
  const low = raw.trim().toLowerCase();
  return low === "/cancel" || low === "cancel" || low === ":q";
};

export const promptPlainAskUser = async (
  request: AskUserRequest,
  deps: {
    readonly readLine: (
      prompt: string,
      signal?: AbortSignal,
    ) => Promise<string | null>;
    readonly write: (text: string) => void;
    readonly i18n: I18n;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<AskUserResponse> => {
  const started = performance.now();
  const { readLine, write, i18n, signal } = deps;
  const answers: AskUserAnswer[] = [];

  if (request.title) write(`\n? ${request.title}\n`);
  if (request.context) write(`  ${request.context}\n`);

  for (let qIdx = 0; qIdx < request.questions.length; qIdx += 1) {
    const q = request.questions[qIdx]!;
    if (signal?.aborted) {
      return cancelledResponse(started, "aborted", answers);
    }
    const prefix =
      request.questions.length > 1
        ? `[${qIdx + 1}/${request.questions.length}] `
        : "";
    const hdr = q.header ? `${q.header}: ` : "";
    write(`\n${prefix}${hdr}${q.question}\n`);

    if (q.kind === "text") {
      const defHint = q.defaultValue ? ` [${q.defaultValue}]` : "";
      while (true) {
        const line = await readLine(
          `${i18n.t("ask.plainTextPrompt")}${defHint}: `,
          signal,
        );
        if (line === null || signal?.aborted) {
          return cancelledResponse(started, "operator cancelled", answers);
        }
        if (isCancelToken(line)) {
          return cancelledResponse(started, "operator cancelled", answers);
        }
        const resolved = line.trim() || (q.defaultValue ?? "");
        const err = validateAskUserTextValue(q, resolved, i18n);
        if (err) {
          write(`  ! ${err}\n`);
          continue;
        }
        answers.push({
          id: q.id,
          question: q.question,
          selectedOptionIds: [],
          selectedLabels: resolved ? [resolved] : [],
          customText: resolved || null,
          value: resolved,
          usedRecommended: false,
        });
        break;
      }
      continue;
    }

    const recIdx = q.options.findIndex((o) => o.recommended);
    const defaultOptNum = recIdx >= 0 ? recIdx + 1 : 1;
    for (let i = 0; i < q.options.length; i += 1) {
      const opt = q.options[i]!;
      const recTag = opt.recommended ? ` ★ (${i18n.t("ask.recommended")})` : "";
      write(`  ${i + 1}. ${opt.label}${recTag}\n`);
      if (opt.description) {
        write(`     ${opt.description}\n`);
      }
    }
    if (q.allowCustom) {
      write(`  0. ${i18n.t("ask.otherLabel")}\n`);
    }
    write(`  (${i18n.t("ask.plainCancelHint")})\n`);

    while (true) {
      const promptStr = q.multiSelect
        ? `${i18n.t("ask.plainMultiPrompt")}: `
        : `${i18n.t("ask.plainSelectPrompt", { default: String(defaultOptNum) })}: `;
      const line = await readLine(promptStr, signal);
      if (line === null || signal?.aborted) {
        return cancelledResponse(started, "operator cancelled", answers);
      }
      if (isCancelToken(line)) {
        return cancelledResponse(started, "operator cancelled", answers);
      }
      const trimmed = line.trim();

      if (!q.multiSelect) {
        if (!trimmed) {
          const chosen = q.options[defaultOptNum - 1];
          if (chosen) {
            answers.push({
              id: q.id,
              question: q.question,
              selectedOptionIds: [chosen.id],
              selectedLabels: [chosen.label],
              customText: null,
              value: chosen.id,
              usedRecommended: chosen.recommended === true,
            });
            break;
          }
          if (!q.required) {
            answers.push({
              id: q.id,
              question: q.question,
              selectedOptionIds: [],
              selectedLabels: [],
              customText: null,
              value: "",
              usedRecommended: false,
            });
            break;
          }
          write(`  ! ${i18n.t("ask.requiredHint")}\n`);
          continue;
        }

        if (/^-?\d+$/.test(trimmed)) {
          const n = Number(trimmed);
          if (n === 0 && q.allowCustom) {
            let customAnswer: string | null = null;
            while (true) {
              const customLine = await readLine(
                `${i18n.t("ask.plainOtherPrompt")}: `,
                signal,
              );
              if (customLine === null || signal?.aborted || isCancelToken(customLine)) {
                return cancelledResponse(started, "operator cancelled", answers);
              }
              const err = validateAskUserTextValue(
                { ...q, kind: "text", numeric: undefined },
                customLine,
                i18n,
              );
              if (err) {
                write(`  ! ${err}\n`);
                continue;
              }
              customAnswer = customLine.trim();
              break;
            }
            answers.push({
              id: q.id,
              question: q.question,
              selectedOptionIds: [],
              selectedLabels: [customAnswer],
              customText: customAnswer,
              value: customAnswer,
              usedRecommended: false,
            });
            break;
          }
          if (n >= 1 && n <= q.options.length) {
            const chosen = q.options[n - 1]!;
            answers.push({
              id: q.id,
              question: q.question,
              selectedOptionIds: [chosen.id],
              selectedLabels: [chosen.label],
              customText: null,
              value: chosen.id,
              usedRecommended: chosen.recommended === true,
            });
            break;
          }
          write(
            `  ! Choose ${q.allowCustom ? "0 or " : ""}1..${q.options.length}.\n`,
          );
          continue;
        }

        const matched = q.options.find(
          (o) =>
            o.id.toLowerCase() === trimmed.toLowerCase() ||
            o.label.toLowerCase() === trimmed.toLowerCase(),
        );
        if (matched) {
          answers.push({
            id: q.id,
            question: q.question,
            selectedOptionIds: [matched.id],
            selectedLabels: [matched.label],
            customText: null,
            value: matched.id,
            usedRecommended: matched.recommended === true,
          });
          break;
        }
        if (q.allowCustom) {
          answers.push({
            id: q.id,
            question: q.question,
            selectedOptionIds: [],
            selectedLabels: [trimmed],
            customText: trimmed,
            value: trimmed,
            usedRecommended: false,
          });
          break;
        }
        write(`  ! Choose 1..${q.options.length}.\n`);
        continue;
      }

      // Multi-select
      if (!trimmed) {
        if (!q.required) {
          answers.push({
            id: q.id,
            question: q.question,
            selectedOptionIds: [],
            selectedLabels: [],
            customText: null,
            value: [],
            usedRecommended: false,
          });
          break;
        }
        write(`  ! ${i18n.t("ask.selectAtLeastOne")}\n`);
        continue;
      }

      const parts = trimmed
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean);
      const selectedOpts: AskUserOption[] = [];
      const customParts: string[] = [];
      let badInput = false;
      let askCustomLater = false;

      for (const part of parts) {
        if (/^-?\d+$/.test(part)) {
          const n = Number(part);
          if (n === 0 && q.allowCustom) {
            askCustomLater = true;
          } else if (n >= 1 && n <= q.options.length) {
            const opt = q.options[n - 1]!;
            if (!selectedOpts.some((s) => s.id === opt.id)) {
              selectedOpts.push(opt);
            }
          } else {
            write(
              `  ! Invalid option number "${part}" (valid: ${q.allowCustom ? "0, " : ""}1..${q.options.length}).\n`,
            );
            badInput = true;
            break;
          }
        } else if (q.allowCustom) {
          customParts.push(part);
        } else {
          write(`  ! Invalid option "${part}" (valid: 1..${q.options.length}).\n`);
          badInput = true;
          break;
        }
      }
      if (badInput) continue;

      if (askCustomLater) {
        const extra = await readLine(`${i18n.t("ask.plainOtherPrompt")}: `, signal);
        if (extra === null || signal?.aborted || isCancelToken(extra)) {
          return cancelledResponse(started, "operator cancelled", answers);
        }
        if (extra.trim()) customParts.push(extra.trim());
      }

      const customText = customParts.length > 0 ? customParts.join(", ") : null;
      if (selectedOpts.length === 0 && !customText && q.required) {
        write(`  ! ${i18n.t("ask.selectAtLeastOne")}\n`);
        continue;
      }
      const valueList = [
        ...selectedOpts.map((o) => o.id),
        ...(customText ? [customText] : []),
      ];
      answers.push({
        id: q.id,
        question: q.question,
        selectedOptionIds: selectedOpts.map((o) => o.id),
        selectedLabels: [
          ...selectedOpts.map((o) => o.label),
          ...(customText ? [customText] : []),
        ],
        customText,
        value: valueList,
        usedRecommended: selectedOpts.some((o) => o.recommended === true),
      });
      break;
    }
  }

  return {
    status: "answered",
    answers,
    durationMs: Math.round(performance.now() - started),
  };
};

// ---------------------------------------------------------------------------
// MCP elicitation/create (form mode) adapter
// ---------------------------------------------------------------------------

export const elicitRequestToAskUser = (
  params: unknown,
  i18n?: I18n,
): {
  readonly request: AskUserRequest;
  readonly fieldMeta: Map<string, ElicitFieldMeta>;
} | null => {
  const rec = asRecord(params);
  if (!rec) return null;
  if (asString(rec["mode"]).trim().toLowerCase() === "url") {
    return null;
  }
  const message = asString(rec["message"]).trim();
  const schema = asRecord(rec["requestedSchema"]);
  const props = asRecord(schema?.["properties"]);
  if (!props) return null;
  const entries = Object.entries(props);
  if (entries.length === 0) return null;

  const requiredSet = new Set(
    asArray(schema?.["required"])
      .map((item) => asString(item).trim())
      .filter(Boolean),
  );

  const questions: AskUserQuestion[] = [];
  const fieldMeta = new Map<string, ElicitFieldMeta>();

  for (const [field, rawDef] of entries.slice(0, 6)) {
    const def = asRecord(rawDef);
    if (!def) continue;
    const isRequired = requiredSet.has(field);
    const title = asString(def["title"]).trim() || field;
    const description = asString(def["description"]).trim();
    const qText = description ? `${title} — ${description}` : title;
    const type = asString(def["type"]).trim();

    if (type === "boolean") {
      const defBool =
        typeof def["default"] === "boolean" ? def["default"] : undefined;
      const yesLabel = i18n?.language === "tr" ? "Evet" : "Yes";
      const noLabel = i18n?.language === "tr" ? "Hayır" : "No";
      questions.push({
        id: field,
        header: title.slice(0, 24),
        question: qText,
        kind: "choice",
        multiSelect: false,
        allowCustom: false,
        required: isRequired,
        options: [
          {
            id: "true",
            label: yesLabel,
            ...(defBool === true ? { recommended: true } : {}),
          },
          {
            id: "false",
            label: noLabel,
            ...(defBool === false ? { recommended: true } : {}),
          },
        ],
      });
      fieldMeta.set(field, { field, type: "boolean", required: isRequired });
      continue;
    }

    if (type === "array") {
      const items = asRecord(def["items"]);
      const defArr = new Set(
        asArray(def["default"]).map((v) => asString(v)).filter(Boolean),
      );
      const anyOf = asArray(items?.["anyOf"]);
      const rawEnum = asArray(items?.["enum"]);
      const options: AskUserOption[] = [];
      if (anyOf.length > 0) {
        for (const entry of anyOf) {
          const er = asRecord(entry);
          const val = asString(er?.["const"]);
          const lbl = asString(er?.["title"]).trim() || val;
          if (!val) continue;
          options.push({
            id: val,
            label: lbl,
            ...(defArr.has(val) ? { recommended: true } : {}),
          });
        }
      } else if (rawEnum.length > 0) {
        for (const entry of rawEnum) {
          const val = asString(entry);
          if (!val) continue;
          options.push({
            id: val,
            label: val,
            ...(defArr.has(val) ? { recommended: true } : {}),
          });
        }
      }
      if (options.length > 0) {
        questions.push({
          id: field,
          header: title.slice(0, 24),
          question: qText,
          kind: "choice",
          multiSelect: true,
          allowCustom: false,
          required: isRequired,
          options,
        });
        fieldMeta.set(field, {
          field,
          type: "multi_enum",
          required: isRequired,
        });
        continue;
      }
    }

    const oneOf = asArray(def["oneOf"]);
    const rawEnum = asArray(def["enum"]);
    if (oneOf.length > 0 || rawEnum.length > 0) {
      const defStr = asString(def["default"]).trim();
      const enumNames = asArray(def["enumNames"]).map((v) => asString(v).trim());
      const options: AskUserOption[] = [];
      if (oneOf.length > 0) {
        for (const entry of oneOf) {
          const er = asRecord(entry);
          const val = asString(er?.["const"]);
          const lbl = asString(er?.["title"]).trim() || val;
          if (!val) continue;
          options.push({
            id: val,
            label: lbl,
            ...(defStr && val === defStr ? { recommended: true } : {}),
          });
        }
      } else {
        for (let idx = 0; idx < rawEnum.length; idx += 1) {
          const val = asString(rawEnum[idx]);
          if (!val) continue;
          const lbl = enumNames[idx] || val;
          options.push({
            id: val,
            label: lbl,
            ...(defStr && val === defStr ? { recommended: true } : {}),
          });
        }
      }
      if (options.length > 0) {
        questions.push({
          id: field,
          header: title.slice(0, 24),
          question: qText,
          kind: "choice",
          multiSelect: false,
          allowCustom: false,
          required: isRequired,
          options,
        });
        fieldMeta.set(field, { field, type: "enum", required: isRequired });
        continue;
      }
    }

    if (type === "number" || type === "integer") {
      const defNum = asNumber(def["default"]);
      const minNum = asNumber(def["minimum"]);
      const maxNum = asNumber(def["maximum"]);
      questions.push({
        id: field,
        header: title.slice(0, 24),
        question: qText,
        kind: "text",
        multiSelect: false,
        allowCustom: false,
        ...(defNum !== null ? { defaultValue: String(defNum) } : {}),
        required: isRequired,
        options: [],
        numeric: {
          integer: type === "integer",
          ...(minNum !== null ? { minimum: minNum } : {}),
          ...(maxNum !== null ? { maximum: maxNum } : {}),
        },
      });
      fieldMeta.set(field, { field, type, required: isRequired });
      continue;
    }

    const defStr = asString(def["default"]).trim() || undefined;
    questions.push({
      id: field,
      header: title.slice(0, 24),
      question: qText,
      kind: "text",
      multiSelect: false,
      allowCustom: false,
      ...(defStr ? { defaultValue: defStr } : {}),
      required: isRequired,
      options: [],
    });
    fieldMeta.set(field, { field, type: "string", required: isRequired });
  }

  if (questions.length === 0) return null;

  return {
    request: {
      title: i18n ? i18n.t("ask.mcpBadge") : "REA Request",
      ...(message ? { context: message } : {}),
      source: "mcp_elicitation",
      questions,
    },
    fieldMeta,
  };
};

export const askUserResponseToElicitResult = (
  response: AskUserResponse,
  fieldMeta: ReadonlyMap<string, ElicitFieldMeta>,
): McpElicitResult => {
  if (response.status === "unavailable") {
    return { action: "decline" };
  }
  if (response.status === "cancelled") {
    return { action: "cancel" };
  }
  const content: Record<string, string | number | boolean | string[]> = {};
  for (const ans of response.answers) {
    const meta = fieldMeta.get(ans.id);
    if (!meta) continue;
    if (meta.type === "boolean") {
      const raw = ans.selectedOptionIds[0] ?? String(ans.value);
      content[ans.id] = raw === "true";
    } else if (meta.type === "multi_enum") {
      content[ans.id] = [...ans.selectedOptionIds];
    } else if (meta.type === "enum") {
      const val = ans.selectedOptionIds[0] ?? "";
      if (val || meta.required) content[ans.id] = val;
    } else if (meta.type === "number" || meta.type === "integer") {
      const raw = String(ans.value ?? "").trim();
      if (!raw && !meta.required) continue;
      const num = Number(raw);
      if (Number.isFinite(num)) {
        content[ans.id] = meta.type === "integer" ? Math.trunc(num) : num;
      }
    } else {
      const raw = String(ans.value ?? "").trim();
      if (!raw && !meta.required) continue;
      content[ans.id] = raw;
    }
  }
  return { action: "accept", content };
};
