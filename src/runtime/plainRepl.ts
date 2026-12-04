import { createInterface } from "node:readline";
import type { OmrContext } from "./context.js";

/** readline handles raw Ctrl+C itself; cooked/host interrupts arrive on process instead. */
export const runPlainRepl = (ctx: OmrContext, resumeLine: string | null,
  submit: (line: string, after: () => void) => void, detach: () => void): Promise<number> => {
  const options = { input: process.stdin, output: process.stdout, prompt: "omr › " };
  let repl;
  try { repl = createInterface({ ...options, terminal: process.env["TERM"] !== "dumb" }); }
  catch (error) {
    if (!(error instanceof Error) || !/setRawMode/.test(error.message)) throw error;
    repl = createInterface({ ...options, terminal: false });
  }
  const prompt = (): void => repl.prompt();
  let interrupted = false;
  let pendingLine: { resolve: (line: string | null) => void; cleanup: () => void } | null = null;
  const settlePending = (line: string | null): boolean => {
    if (!pendingLine) return false;
    const active = pendingLine;
    pendingLine = null;
    active.cleanup();
    active.resolve(line);
    return true;
  };
  ctx.setPlainLineReader((promptText, signal) => {
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise<string | null>((resolve) => {
      const onAbort = (): void => {
        settlePending(null);
      };
      const cleanup = (): void => {
        signal?.removeEventListener("abort", onAbort);
      };
      pendingLine = { resolve, cleanup };
      signal?.addEventListener("abort", onAbort, { once: true });
      process.stdout.write(promptText);
    });
  });
  const onInterrupt = (): void => {
    if (settlePending(null)) return;
    if (ctx.activeAbort) { ctx.activeAbort.abort(); return; }
    interrupted = true;
    repl.close();
  };
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  process.on("SIGINT", onInterrupt);
  repl.on("SIGINT", onInterrupt);
  repl.on("line", (line) => {
    if (settlePending(line)) return;
    submit(line, prompt);
  });
  repl.once("close", () => {
    settlePending(null);
    ctx.setPlainLineReader(null);
    process.off("SIGINT", onInterrupt);
    detach();
    void ctx.shutdown(interrupted ? "cancelled" : "complete").then(() => resolve(interrupted ? 130 : 0), reject);
  });
  if (resumeLine) submit(resumeLine, prompt);
  else prompt();
  return promise;
};
