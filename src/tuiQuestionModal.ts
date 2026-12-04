import { performance } from "node:perf_hooks";
import {
  padEndAnsi,
  sanitizeText,
  truncateAnsi,
  visibleWidth,
  wrapPlain,
  type ColorTheme,
} from "./ansi.js";
import {
  validateAskUserTextValue,
  type AskUserAnswer,
  type AskUserQuestion,
  type AskUserRequest,
  type AskUserResponse,
} from "./askUser.js";
import type { I18n } from "./i18n/index.js";

export interface QuestionModalCursor {
  readonly row: number;
  readonly col: number;
  readonly visible: boolean;
}

export interface QuestionModalFrame {
  readonly lines: string[];
  readonly cursor: QuestionModalCursor;
}

interface QuestionStepState {
  cursorRow: number;
  readonly selectedIds: Set<string>;
  customText: string;
  customCursor: number;
  touched: boolean;
}

interface RowHit {
  readonly kind: "option" | "other" | "tab";
  readonly index: number;
}

const hline = (width: number): string => "─".repeat(Math.max(0, width));

const prevCp = (text: string, index: number): number => {
  if (index <= 0) return 0;
  if (index >= 2) {
    const hi = text.charCodeAt(index - 2);
    const lo = text.charCodeAt(index - 1);
    if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) {
      return index - 2;
    }
  }
  return index - 1;
};

const nextCp = (text: string, index: number): number => {
  if (index >= text.length) return text.length;
  const cp = text.codePointAt(index)!;
  return Math.min(text.length, index + (cp > 0xffff ? 2 : 1));
};

const sliceVisibleWindow = (
  text: string,
  cursor: number,
  maxWidth: number,
): { visible: string; cursorCol: number } => {
  const safeMax = Math.max(4, maxWidth);
  const fullW = visibleWidth(text);
  const before = text.slice(0, cursor);
  const cursorW = visibleWidth(before);
  if (fullW <= safeMax) {
    return { visible: text, cursorCol: cursorW };
  }
  // Scroll horizontally to keep cursor inside window
  const targetStartCol = Math.max(0, cursorW - safeMax + 2);
  let i = 0;
  let passed = 0;
  while (i < text.length && passed < targetStartCol) {
    const n = nextCp(text, i);
    passed += visibleWidth(text.slice(i, n));
    i = n;
  }
  const rest = text.slice(i);
  const clipped = truncateAnsi(rest, safeMax);
  const prefixBeforeCursor =
    cursor >= i ? text.slice(i, cursor) : "";
  return {
    visible: clipped,
    cursorCol: Math.min(safeMax, visibleWidth(prefixBeforeCursor)),
  };
};

export class QuestionModalController {
  private openState = false;
  private request: AskUserRequest | null = null;
  private states: QuestionStepState[] = [];
  private questionIndex = 0;
  private notice: string | null = null;
  private startedAt = 0;
  private resolver: ((response: AskUserResponse) => void) | null = null;
  private signalAbortCleanup: (() => void) | null = null;
  private rowHits = new Map<number, RowHit>();

  constructor(private readonly repaint: () => void) {}

  isOpen(): boolean {
    return this.openState;
  }

  open(request: AskUserRequest, signal?: AbortSignal): Promise<AskUserResponse> {
    if (this.openState) {
      this.cancel("superseded by new prompt");
    }
    if (signal?.aborted) {
      return Promise.resolve({
        status: "cancelled",
        reason: "aborted",
        answers: [],
        durationMs: 0,
      });
    }

    this.request = request;
    this.states = request.questions.map((q) => {
      const recIdx = q.options.findIndex((o) => o.recommended === true);
      const initialText = q.kind === "text" ? (q.defaultValue ?? "") : "";
      return {
        cursorRow: recIdx >= 0 ? recIdx : 0,
        selectedIds: new Set<string>(),
        customText: initialText,
        customCursor: initialText.length,
        touched: false,
      };
    });
    this.questionIndex = 0;
    this.notice = null;
    this.startedAt = performance.now();
    this.openState = true;
    this.rowHits.clear();

    const { promise, resolve } = Promise.withResolvers<AskUserResponse>();
    this.resolver = resolve;

    if (signal) {
      const onAbort = (): void => this.cancel("aborted");
      signal.addEventListener("abort", onAbort, { once: true });
      this.signalAbortCleanup = () =>
        signal.removeEventListener("abort", onAbort);
    }

    this.repaint();
    return promise;
  }

  cancel(reason = "operator cancelled"): void {
    if (!this.openState) return;
    this.settle({
      status: "cancelled",
      reason,
      answers: [],
      durationMs: Math.round(performance.now() - this.startedAt),
    });
  }

  private settle(response: AskUserResponse): void {
    const resolve = this.resolver;
    const cleanup = this.signalAbortCleanup;
    this.openState = false;
    this.request = null;
    this.states = [];
    this.questionIndex = 0;
    this.notice = null;
    this.resolver = null;
    this.signalAbortCleanup = null;
    this.rowHits.clear();
    cleanup?.();
    this.repaint();
    resolve?.(response);
  }

  private current(): { q: AskUserQuestion; st: QuestionStepState } | null {
    if (!this.openState || !this.request) return null;
    const q = this.request.questions[this.questionIndex];
    const st = this.states[this.questionIndex];
    if (!q || !st) return null;
    return { q, st };
  }

  private rowCountFor(q: AskUserQuestion): number {
    return q.kind === "text" ? 1 : q.options.length + (q.allowCustom ? 1 : 0);
  }

  private isEditingText(q: AskUserQuestion, st: QuestionStepState): boolean {
    return (
      q.kind === "text" || (q.allowCustom && st.cursorRow === q.options.length)
    );
  }

  private insertTextAtCursor(st: QuestionStepState, text: string): void {
    const clean = sanitizeText(text).replace(/\n+/g, " ");
    if (!clean) return;
    st.customText = `${st.customText.slice(0, st.customCursor)}${clean}${st.customText.slice(st.customCursor)}`;
    st.customCursor += clean.length;
    st.touched = true;
    this.notice = null;
  }

  handlePlain(text: string): void {
    const cur = this.current();
    if (!cur || !text) return;
    const { q, st } = cur;
    if (this.isEditingText(q, st)) {
      this.insertTextAtCursor(st, text);
      this.repaint();
      return;
    }

    const trimmed = text.trim();
    if (text === " " && q.multiSelect && st.cursorRow < q.options.length) {
      const opt = q.options[st.cursorRow]!;
      if (st.selectedIds.has(opt.id)) st.selectedIds.delete(opt.id);
      else st.selectedIds.add(opt.id);
      st.touched = true;
      this.notice = null;
      this.repaint();
      return;
    }
    if (/^[1-8]$/.test(trimmed)) {
      const idx = Number(trimmed) - 1;
      if (idx >= 0 && idx < q.options.length) {
        st.cursorRow = idx;
        this.notice = null;
        this.repaint();
      }
      return;
    }
    if (trimmed === "0" && q.allowCustom) {
      st.cursorRow = q.options.length;
      this.notice = null;
      this.repaint();
    }
  }

  scrollBy(deltaUpLines: number): void {
    const cur = this.current();
    if (!cur) return;
    const { q, st } = cur;
    const total = this.rowCountFor(q);
    if (total <= 1) return;
    st.cursorRow = Math.max(0, Math.min(total - 1, st.cursorRow - deltaUpLines));
    this.notice = null;
    this.repaint();
  }

  handleClick(row1Based: number, i18n?: I18n): boolean {
    const cur = this.current();
    if (!cur) return false;
    const hit = this.rowHits.get(row1Based);
    if (!hit) return true;
    const { q, st } = cur;
    this.notice = null;

    if (hit.kind === "tab") {
      if (hit.index >= 0 && hit.index < (this.request?.questions.length ?? 0)) {
        this.questionIndex = hit.index;
        this.repaint();
      }
      return true;
    }

    if (hit.kind === "other") {
      if (q.allowCustom) {
        st.cursorRow = q.options.length;
        this.repaint();
      }
      return true;
    }

    if (hit.kind === "option" && hit.index >= 0 && hit.index < q.options.length) {
      const wasSelectedRow = st.cursorRow === hit.index;
      st.cursorRow = hit.index;
      if (q.multiSelect) {
        const opt = q.options[hit.index]!;
        if (st.selectedIds.has(opt.id)) st.selectedIds.delete(opt.id);
        else st.selectedIds.add(opt.id);
        st.touched = true;
        this.repaint();
        return true;
      }
      if (wasSelectedRow && i18n) {
        this.confirmCurrentQuestion(i18n);
      } else {
        st.selectedIds.clear();
        st.selectedIds.add(q.options[hit.index]!.id);
        st.touched = true;
        this.repaint();
      }
      return true;
    }
    return true;
  }

  handleKey(sequence: string, i18n: I18n): void {
    const cur = this.current();
    if (!cur) return;
    const { q, st } = cur;
    const editing = this.isEditingText(q, st);
    const totalRows = this.rowCountFor(q);
    const totalQuestions = this.request?.questions.length ?? 1;

    switch (sequence) {
      case "\x1b": // Esc
      case "\x03": // Ctrl+C
        this.cancel("operator cancelled");
        return;

      case "\t": // Tab -> next question
        if (totalQuestions > 1) {
          this.questionIndex = (this.questionIndex + 1) % totalQuestions;
          this.notice = null;
          this.repaint();
        }
        return;

      case "\x1b[Z": // Shift+Tab -> prev question
        if (totalQuestions > 1) {
          this.questionIndex =
            (this.questionIndex - 1 + totalQuestions) % totalQuestions;
          this.notice = null;
          this.repaint();
        }
        return;

      case "\x1b[A": // Up
      case "\x1bOA":
        if (totalRows > 1) {
          st.cursorRow = (st.cursorRow - 1 + totalRows) % totalRows;
          this.notice = null;
          this.repaint();
        }
        return;

      case "\x1b[B": // Down
      case "\x1bOB":
        if (totalRows > 1) {
          st.cursorRow = (st.cursorRow + 1) % totalRows;
          this.notice = null;
          this.repaint();
        }
        return;

      case "\x1b[D": // Left
      case "\x1bOD":
        if (editing) {
          st.customCursor = prevCp(st.customText, st.customCursor);
          this.repaint();
        } else if (totalQuestions > 1) {
          this.questionIndex =
            (this.questionIndex - 1 + totalQuestions) % totalQuestions;
          this.notice = null;
          this.repaint();
        }
        return;

      case "\x1b[C": // Right
      case "\x1bOC":
        if (editing) {
          st.customCursor = nextCp(st.customText, st.customCursor);
          this.repaint();
        } else if (totalQuestions > 1) {
          this.questionIndex = (this.questionIndex + 1) % totalQuestions;
          this.notice = null;
          this.repaint();
        }
        return;

      case "\x1b[H":
      case "\x1b[1~":
      case "\x01": // Ctrl+A
        if (editing) {
          st.customCursor = 0;
          this.repaint();
        } else {
          st.cursorRow = 0;
          this.repaint();
        }
        return;

      case "\x1b[F":
      case "\x1b[4~":
      case "\x05": // Ctrl+E
        if (editing) {
          st.customCursor = st.customText.length;
          this.repaint();
        } else if (totalRows > 0) {
          st.cursorRow = totalRows - 1;
          this.repaint();
        }
        return;

      case "\x7f": // Backspace
      case "\b":
        if (editing && st.customCursor > 0) {
          const prev = prevCp(st.customText, st.customCursor);
          st.customText = `${st.customText.slice(0, prev)}${st.customText.slice(st.customCursor)}`;
          st.customCursor = prev;
          st.touched = true;
          this.notice = null;
          this.repaint();
        }
        return;

      case "\x1b[3~": // Delete
        if (editing && st.customCursor < st.customText.length) {
          const next = nextCp(st.customText, st.customCursor);
          st.customText = `${st.customText.slice(0, st.customCursor)}${st.customText.slice(next)}`;
          st.touched = true;
          this.notice = null;
          this.repaint();
        }
        return;

      case "\x15": // Ctrl+U
        if (editing && st.customText.length > 0) {
          st.customText = "";
          st.customCursor = 0;
          this.notice = null;
          this.repaint();
        }
        return;

      case "\x17": // Ctrl+W
      case "\x1b\x7f":
        if (editing && st.customCursor > 0) {
          const before = st.customText.slice(0, st.customCursor);
          const stripped = before.replace(/\S+\s*$/, "");
          st.customText = `${stripped}${st.customText.slice(st.customCursor)}`;
          st.customCursor = stripped.length;
          this.notice = null;
          this.repaint();
        }
        return;

      case " ":
        if (editing) {
          this.insertTextAtCursor(st, " ");
          this.repaint();
          return;
        }
        if (q.multiSelect && st.cursorRow < q.options.length) {
          const opt = q.options[st.cursorRow]!;
          if (st.selectedIds.has(opt.id)) st.selectedIds.delete(opt.id);
          else st.selectedIds.add(opt.id);
          st.touched = true;
          this.notice = null;
          this.repaint();
        }
        return;

      case "\r":
      case "\n":
        this.confirmCurrentQuestion(i18n);
        return;

      default:
        return;
    }
  }

  private confirmCurrentQuestion(i18n: I18n): void {
    const cur = this.current();
    if (!cur || !this.request) return;
    const { q, st } = cur;

    if (q.kind === "text") {
      const err = validateAskUserTextValue(q, st.customText, i18n);
      if (err) {
        this.notice = err;
        this.repaint();
        return;
      }
      st.touched = true;
      this.notice = null;
      this.advanceOrSubmit();
      return;
    }

    if (!q.multiSelect) {
      if (q.allowCustom && st.cursorRow === q.options.length) {
        const err = validateAskUserTextValue(
          { ...q, kind: "text", required: true },
          st.customText,
          i18n,
        );
        if (err) {
          this.notice = i18n.t("ask.enterCustomHint");
          this.repaint();
          return;
        }
        st.selectedIds.clear();
        st.touched = true;
        this.notice = null;
        this.advanceOrSubmit();
        return;
      }
      const chosen = q.options[st.cursorRow];
      if (chosen) {
        st.selectedIds.clear();
        st.selectedIds.add(chosen.id);
        st.customText = "";
        st.customCursor = 0;
        st.touched = true;
      }
      this.notice = null;
      this.advanceOrSubmit();
      return;
    }

    // Multi-select
    const onOtherRow = q.allowCustom && st.cursorRow === q.options.length;
    const hasCustom = st.customText.trim().length > 0;
    if (onOtherRow && !hasCustom && st.selectedIds.size === 0) {
      this.notice = i18n.t("ask.enterCustomHint");
      this.repaint();
      return;
    }
    if (st.selectedIds.size === 0 && !hasCustom && q.required) {
      this.notice = i18n.t("ask.selectAtLeastOne");
      this.repaint();
      return;
    }
    st.touched = true;
    this.notice = null;
    this.advanceOrSubmit();
  }

  private advanceOrSubmit(): void {
    if (!this.request) return;
    const count = this.request.questions.length;
    if (count > 1) {
      for (let offset = 1; offset < count; offset += 1) {
        const candidate = (this.questionIndex + offset) % count;
        if (!this.states[candidate]?.touched) {
          this.questionIndex = candidate;
          this.repaint();
          return;
        }
      }
    }
    const answers: AskUserAnswer[] = this.request.questions.map((q, idx) => {
      const st = this.states[idx]!;
      if (q.kind === "text") {
        const val = st.customText.trim();
        return {
          id: q.id,
          question: q.question,
          selectedOptionIds: [],
          selectedLabels: val ? [val] : [],
          customText: val || null,
          value: val,
          usedRecommended: false,
        };
      }
      if (!q.multiSelect) {
        const custom = st.customText.trim();
        if (st.selectedIds.size === 0 && (custom || (q.allowCustom && st.cursorRow === q.options.length))) {
          return {
            id: q.id,
            question: q.question,
            selectedOptionIds: [],
            selectedLabels: custom ? [custom] : [],
            customText: custom || null,
            value: custom,
            usedRecommended: false,
          };
        }
        const chosen =
          q.options.find((o) => st.selectedIds.has(o.id)) ??
          q.options[st.cursorRow];
        return {
          id: q.id,
          question: q.question,
          selectedOptionIds: chosen ? [chosen.id] : [],
          selectedLabels: chosen ? [chosen.label] : [],
          customText: null,
          value: chosen ? chosen.id : "",
          usedRecommended: chosen?.recommended === true,
        };
      }
      const chosen = q.options.filter((o) => st.selectedIds.has(o.id));
      const custom = st.customText.trim() || null;
      return {
        id: q.id,
        question: q.question,
        selectedOptionIds: chosen.map((o) => o.id),
        selectedLabels: [
          ...chosen.map((o) => o.label),
          ...(custom ? [custom] : []),
        ],
        customText: custom,
        value: [...chosen.map((o) => o.id), ...(custom ? [custom] : [])],
        usedRecommended: chosen.some((o) => o.recommended === true),
      };
    });

    this.settle({
      status: "answered",
      answers,
      durationMs: Math.round(performance.now() - this.startedAt),
    });
  }

  renderFrame(
    cols: number,
    rows: number,
    t: ColorTheme,
    i18n: I18n,
    renderBoxTop: (
      cols: number,
      title: string,
      hint: string,
      borderColor: string,
      titleColor: string,
    ) => string,
  ): QuestionModalFrame {
    const cur = this.current();
    if (!cur || !this.request) {
      return { lines: [], cursor: { row: rows, col: 1, visible: false } };
    }
    const { q, st } = cur;
    const req = this.request;
    const innerW = Math.max(12, cols - 4);
    this.rowHits.clear();

    const frameRow = (content: string): string =>
      `${t.borderActive}│${t.reset} ${padEndAnsi(truncateAnsi(content, innerW), innerW)} ${t.borderActive}│${t.reset}`;

    const headerTitle =
      req.title ||
      (req.source === "mcp_elicitation"
        ? i18n.t("ask.mcpBadge")
        : i18n.t("ask.title"));
    const shortHint =
      req.questions.length > 1
        ? `${this.questionIndex + 1}/${req.questions.length} · ${i18n.t("ask.shortcutsTabs")}`
        : `${this.questionIndex + 1}/${req.questions.length}`;

    const lines: string[] = [];
    lines.push(
      renderBoxTop(cols, headerTitle, shortHint, t.borderActive, t.neonCyan),
    );

    // Multi-question tab bar when more than 1 question
    if (req.questions.length > 1) {
      const tabParts: string[] = [];
      for (let i = 0; i < req.questions.length; i += 1) {
        const item = req.questions[i]!;
        const state = this.states[i]!;
        const active = i === this.questionIndex;
        const mark = state.touched ? "✓" : active ? "●" : "○";
        const label = item.header || `Q${i + 1}`;
        const styled = active
          ? `${t.pillCyanBg}${t.neonCyan}${t.bold} ${mark} ${i + 1}.${label} ${t.reset}`
          : `${t.muted}${mark} ${i + 1}.${label}${t.reset}`;
        tabParts.push(styled);
      }
      lines.push(frameRow(tabParts.join("  ")));
      lines.push(`${t.borderActive}├${hline(cols - 2)}┤${t.reset}`);
    }

    // Optional context + question prompt (word-wrapped cleanly)
    if (req.context) {
      for (const cLine of wrapPlain(sanitizeText(req.context), Math.max(8, innerW), true).slice(0, 3)) {
        lines.push(frameRow(`${t.subtle}${cLine}${t.reset}`));
      }
    }
    const qPrefix = q.header ? `${t.indigo}[${q.header}] ${t.reset}` : "";
    const wrappedQ = wrapPlain(sanitizeText(q.question), Math.max(8, innerW), true);
    wrappedQ.forEach((wl, wIdx) => {
      const textLine =
        wIdx === 0 && qPrefix
          ? `${qPrefix}${t.fgBright}${t.bold}${wl}${t.reset}`
          : `${t.fgBright}${t.bold}${wl}${t.reset}`;
      lines.push(frameRow(textLine));
    });
    lines.push(`${t.borderActive}├${hline(cols - 2)}┤${t.reset}`);

    let editCursor: QuestionModalCursor = {
      row: rows,
      col: 1,
      visible: false,
    };

    const noticeReserve = this.notice ? 1 : 0;
    const footerReserve = 2; // bottom border + shortcut line
    const bodyCap = Math.max(2, rows - lines.length - noticeReserve - footerReserve);

    if (q.kind === "text") {
      const promptPrefix = `${t.neonCyan}${t.bold}❯ ${t.reset}`;
      const avail = Math.max(6, innerW - 3);
      if (st.customText.length > 0) {
        const win = sliceVisibleWindow(st.customText, st.customCursor, avail);
        lines.push(frameRow(`${promptPrefix}${t.fgBright}${win.visible}${t.reset}`));
        editCursor = {
          row: lines.length,
          col: Math.min(cols - 2, 5 + win.cursorCol),
          visible: true,
        };
      } else {
        const ph = q.customPlaceholder || i18n.t("ask.textPlaceholder");
        lines.push(frameRow(`${promptPrefix}${t.muted}${ph}${t.reset}`));
        editCursor = {
          row: lines.length,
          col: Math.min(cols - 2, 5),
          visible: true,
        };
      }
      while (lines.length < rows - noticeReserve - footerReserve) {
        lines.push(frameRow(""));
      }
    } else {
      // Choice rows (+ optional "Other" box)
      interface RenderableRow {
        readonly line: string;
        readonly hit?: RowHit;
        readonly isEditLine?: boolean;
        readonly cursorCol?: number;
      }
      const renderedRows: RenderableRow[] = [];
      for (let i = 0; i < q.options.length; i += 1) {
        const opt = q.options[i]!;
        const isCursor = st.cursorRow === i;
        const isChecked = st.selectedIds.has(opt.id);
        const pointer = isCursor ? `${t.neonCyan}${t.bold}▸${t.reset}` : " ";
        const numBadge = `${t.muted}${i + 1}.${t.reset}`;
        const selector = q.multiSelect
          ? isChecked
            ? `${t.emerald}${t.bold}[✓]${t.reset}`
            : `${t.subtle}[ ]${t.reset}`
          : isCursor || isChecked
            ? `${t.neonCyan}(●)${t.reset}`
            : `${t.subtle}( )${t.reset}`;
        const recTag = opt.recommended
          ? ` ${t.emerald}${t.bold}★ ${i18n.t("ask.recommended")}${t.reset}`
          : "";
        const labelStyle = isCursor ? `${t.fgBright}${t.bold}` : t.fg;
        const rowLine = `${pointer} ${numBadge} ${selector} ${labelStyle}${sanitizeText(opt.label)}${t.reset}${recTag}`;
        const styledRow = isCursor
          ? `${t.pillCyanBg}${padEndAnsi(truncateAnsi(rowLine, innerW), innerW)}${t.reset}`
          : rowLine;
        renderedRows.push({
          line: styledRow,
          hit: { kind: "option", index: i },
        });
        if (opt.description) {
          for (const dLine of wrapPlain(
            sanitizeText(opt.description),
            Math.max(8, innerW - 8),
            true,
          ).slice(0, 2)) {
            renderedRows.push({
              line: `        ${t.muted}${dLine}${t.reset}`,
              hit: { kind: "option", index: i },
            });
          }
        }
      }

      if (q.allowCustom) {
        const otherIdx = q.options.length;
        const isCursor = st.cursorRow === otherIdx;
        const pointer = isCursor ? `${t.neonCyan}${t.bold}▸${t.reset}` : " ";
        const prefixPlain = `  0. ${i18n.t("ask.otherLabel")}: `;
        const prefixStyled = `${pointer} ${t.muted}0.${t.reset} ${isCursor ? `${t.neonCyan}${t.bold}` : t.fg}${i18n.t("ask.otherLabel")}:${t.reset} `;
        const prefixW = visibleWidth(prefixPlain);
        const avail = Math.max(6, innerW - prefixW);
        const ph = q.customPlaceholder || i18n.t("ask.otherPlaceholder");

        let body: string;
        let cCol = 3 + prefixW;
        if (st.customText.length > 0) {
          const win = sliceVisibleWindow(st.customText, st.customCursor, avail);
          body = `${t.fgBright}${win.visible}${t.reset}`;
          cCol = 3 + prefixW + win.cursorCol;
        } else {
          body = `${t.muted}${truncateAnsi(ph, avail)}${t.reset}`;
          cCol = 3 + prefixW;
        }
        const rawOther = `${prefixStyled}${body}`;
        const styledOther = isCursor
          ? `${t.pillCyanBg}${padEndAnsi(truncateAnsi(rawOther, innerW), innerW)}${t.reset}`
          : rawOther;
        renderedRows.push({
          line: styledOther,
          hit: { kind: "other", index: otherIdx },
          isEditLine: isCursor,
          cursorCol: Math.min(cols - 2, cCol),
        });
      }

      // Compute visible scroll window centered on cursorRow's first rendered row
      const focusIdx = Math.max(
        0,
        renderedRows.findIndex(
          (r) =>
            (r.hit?.kind === "option" && r.hit.index === st.cursorRow) ||
            (r.hit?.kind === "other" && r.hit.index === st.cursorRow),
        ),
      );
      const startIdx = Math.max(
        0,
        Math.min(
          Math.max(0, renderedRows.length - bodyCap),
          focusIdx - Math.floor(bodyCap / 2),
        ),
      );
      for (let r = 0; r < bodyCap; r += 1) {
        const entry = renderedRows[startIdx + r];
        if (!entry) {
          lines.push(frameRow(""));
          continue;
        }
        lines.push(frameRow(entry.line));
        const oneBasedRow = lines.length;
        if (entry.hit) this.rowHits.set(oneBasedRow, entry.hit);
        if (entry.isEditLine && entry.cursorCol !== undefined) {
          editCursor = { row: oneBasedRow, col: entry.cursorCol, visible: true };
        }
      }
    }

    if (this.notice) {
      lines.push(frameRow(`${t.amber}! ${sanitizeText(this.notice)}${t.reset}`));
    }

    lines.push(`${t.borderActive}╰${hline(cols - 2)}╯${t.reset}`);
    const footerKey =
      q.kind === "text"
        ? "ask.shortcutsText"
        : q.multiSelect
          ? "ask.shortcutsMulti"
          : "ask.shortcutsSingle";
    const footText =
      req.questions.length > 1
        ? `${i18n.t(footerKey)} · ${i18n.t("ask.shortcutsTabs")}`
        : i18n.t(footerKey);
    lines.push(truncateAnsi(`${t.muted} ${footText}${t.reset}`, Math.max(10, cols - 1)));

    while (lines.length < rows) lines.push("");
    return {
      lines: lines.slice(0, rows),
      cursor: editCursor,
    };
  }
}
