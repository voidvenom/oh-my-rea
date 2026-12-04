# omr reference

Detailed reference for omr: configuration, commands, tools, session layout, SDK and measurement. For installation and a quick tour, see the [README](../README.md).

> Some sections below are still written in Turkish and will be translated.

## Model configuration

In 0.6.0, startup draws the terminal before backend initialization and resume loads the transcript preview first. Turn step limits and automatic step extensions both require explicit configuration.

Write `~/.config/rea/omr-model.json`:

```json
{
  "base_url": "https://your-endpoint/v1",
  "model": "your-model-id",
  "api_key_env": "YOUR_API_KEY_ENV",
  "max_tokens": 8192
}
```

- `api_key_env` names the exported environment variable holding the key; `api_key` is also accepted.
- Zero-config startup works automatically whenever any supported provider key is exported in your shell.
- Optional `"providers"` map in `omr-model.json` lets you define multiple custom/self-hosted provider profiles alongside the 33 built-in providers.
- **Local routers**: when the model picker opens, omr looks for [9Router](https://github.com/decolua/9router) and [OmniRoute](https://github.com/cheaper-inference/OmniRoute) on `127.0.0.1` / `::1`, ports 20128, 20127 and 20129, and lists their models. Detection sends no API key and labels a router only when the router's own identity endpoints answer (9Router: `/api/health` and `/api/settings/require-login`; OmniRoute: `/api/health` and `/.well-known/agent.json`); other OpenAI-compatible servers are not labeled. Overrides: `OMR_9ROUTER_BASE_URL`, `OMR_OMNIROUTE_BASE_URL` (full API base, e.g. `http://127.0.0.1:20130/v1`), `OMR_9ROUTER_API_KEY`, `OMR_OMNIROUTE_API_KEY` (sent only to that router), `OMR_ROUTER_PORTS` (comma-separated), `OMR_ROUTER_DISCOVERY=0` (off). Context limits a router reports are used as advertised; set `context_window` to pin one.
- **Custom provider**: the first entry in the model picker. Enter an OpenAI-compatible base URL (path prefixes such as `/v1` are kept; a bare `host:port` is tried with `/v1`), then an optional key or `$ENV_NAME`. omr tests `GET <base>/models` without following redirects and lists the models. A typed key is kept for the session only; `Alt+S` saves the endpoint as `providers.custom-<host>` (with `api_key_env` for `$ENV_NAME`, or `api_key` after a second `Alt+S`).
- Saved routers and custom endpoints are ordinary named providers:
  ```json
  { "provider": "9router", "model": "cx/example-model:thinking",
    "providers": { "9router": { "name": "9Router", "base_url": "http://127.0.0.1:20128/v1",
      "protocol": "openai-chat", "router": "9router", "api_key_env": "OMR_9ROUTER_API_KEY" } } }
  ```
- Environment overrides: `OMR_PROVIDER`, `OMR_PROTOCOL`, `OMR_BASE_URL`, `OMR_MODEL`, `OMR_FALLBACK_MODELS` (comma-separated `provider:model` failover chain), `OMR_BUDGET_TOKENS` (cumulative session token cap), `OMR_EFFORT` (`auto` · `off` · `minimal` · `low` · `medium` · `high` · `xhigh`), `OMR_API_KEY`, `OMR_API_KEY_ENV`, `OMR_9ROUTER_BASE_URL` / `OMR_OMNIROUTE_BASE_URL` / `OMR_9ROUTER_API_KEY` / `OMR_OMNIROUTE_API_KEY` / `OMR_ROUTER_PORTS` / `OMR_ROUTER_DISCOVERY` (local routers, see Local routers above), `OMR_MAX_TOKENS`, `OMR_MAX_STEPS` (opt-in cap on model steps per turn; default `0` = unlimited), `OMR_AUTO_EXTEND_STEPS` (only with a step cap: extra blocks granted while the last step still ran a successful tool call; default `0`, max `10`), `OMR_TEMPERATURE`, `OMR_TIMEOUT_MS` (stream idle detector, default `600000`; a stall is retried automatically, `0` disables it), `OMR_MAX_RETRIES` (transient 429/5xx/stream-error retries per request with jittered backoff up to 60 s, default `12`), `OMR_PING_INTERVAL_MS` / `OMR_NET_WAIT_MS` (Network Guard probe interval and maximum hold, honoring `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` & `NO_PROXY`).
- **Crash safety**: the conversation is checkpointed after every completed step. `omr --resume` (or `--resume=<id>`, or `/resume`) shows the saved transcript tail while the continuation loads. The composer accepts input during restore and queues submitted commands. Checkpoints larger than 4 MiB restore a bounded recent projection and keep the entire source history on disk. An interrupted turn continues automatically once its session is ready and any uncertain side effects have been reconciled.

## Turn limits and recovery timers

A turn runs until the model gives a final answer, you abort it (Ctrl+C / Esc), or an unrecoverable error occurs. The step count and token budget are unlimited by default. Tool and stream inactivity timers detect stuck requests without limiting the number of steps in a turn.

| Setting | Default | Effect when set |
| --- | --- | --- |
| `OMR_MAX_STEPS` / `max_steps` | unlimited (`0`) | Caps model steps per turn. Reaching the cap reports `step_budget`. A saved `max_steps: 40` from an older version is treated as the legacy default. Set `OMR_MAX_STEPS=40` to opt into that exact cap. |
| `OMR_AUTO_EXTEND_STEPS` / `auto_extend_steps` | off (`0`) | With a step cap, grants up to 10 extra blocks while tools keep succeeding. |
| `OMR_BUDGET_TOKENS` / `/budget <tokens>` | off | Session token cap; the turn stops with `budget_exhausted` when reached. |
| `OMR_TOOL_TIMEOUT_MS` | 300000 | REA tool inactivity timeout in milliseconds. Progress notifications reset it. A timed-out call returns an error to the model. Set `0` to allow the maximum timer interval of about 24.8 days. |
| `OMR_RUN_MAX_TIMEOUT_SEC` | none | Operator wall-clock deadline for the script process. If reached, `omr_run` stops the process group and returns an error with captured stdout and stderr. |
| `OMR_NET_WAIT_MS` / `max_network_wait_ms` | unlimited | How long to keep probing during a network outage before failing the request. |
| `OMR_SUBAGENT_MAX_STEPS` / `subagent_max_steps` | unlimited (`0`) | Caps model steps per subagent turn. The environment overrides `omr-model.json`. |
| `OMR_SUBAGENT_CONCURRENCY` / `subagent_concurrency` | `4` | Maximum active subagents per session. The environment overrides `omr-model.json`. Ready jobs queue FIFO. |

Four worker slots match the default process-wide model request pool. The parent and its workers share that pool, so raising worker concurrency alone does not raise the provider request limit. Set a lower worker count for a rate-limited endpoint. The provider client retries transient 429 responses with backoff, and `OMR_RESOURCE_LIMITS` separately controls process-wide admission.

Long-run survival, always on:

- **Context**: the configured compaction strategy runs automatically whenever the window fills, mid-turn. If a summary cannot be produced and tool-output stubbing is not enough, the oldest complete tool exchanges are dropped (never splitting a tool call from its result) and the turn keeps going; Evidence and Unknowns stay in the session ledger.
- **Provider/network errors**: 429, 5xx, dropped or stalled streams and provider `error` events are retried with backoff. Reasoning, text and tool deltas reset the idle timer. Transport heartbeats alone leave the idle timer running. A response cut by `max_tokens` or a `tool_calls` finish with no usable call is retried with a nudge (bounded to 3 in a row).
- **REA recovery**: a disconnected backend restarts before the next model step. The execution journal retains any uncertain side effect for reconciliation.
- **Tool failures**: a tool that errors, times out or has an uncertain outcome is reported to the model as an error result. Uncertain side effects stay recorded, so an identical blind repeat is still refused.
- **Loop guard**: repeated identical calls are executed anyway and the result carries a warning; it never ends or blocks the turn.
- `XDG_CONFIG_HOME` relocates the config directory.
- Selecting a thinking effort in the TUI or with `/effort` remembers that setting for the next launch. An explicit `OMR_EFFORT` still takes precedence.
- `/model`, `/effort`, `/providers`, `/failover`, `/budget`, `/net`, and `/doctor` inspect resolved endpoints, models, failover chains, token budgets, proxy-aware Net Guard probes, thinking budgets, and key sources (never printing secret values). Pressing `Alt+S` / `Ctrl+S` in the Model Picker (or `/model --save <provider:model>`, `/effort --save <level>`, `/failover --save <chain>`, `/budget --save <tokens>`) saves the default additively to `omr-model.json` with an automatic `.bak` backup.

## Usage

```bash
omr                                      # interactive TUI in cwd (auto-detects single target)
omr target.apk                           # bind target, launch TUI
omr target.apk "find the license gate"   # one-shot bounded investigation
omr /status                              # one-shot deterministic command
omr --plain target.apk                   # line REPL mode (no alternate screen)
omr --json /status                       # versioned JSONL events (omr-events/v1)
omr --no-model                           # deterministic commands only
omr --offline                            # air-gap preset: loopback-only networking (alias --airgap)
omr --model <id>                         # override configured model id
omr --profile <name>                     # pre-warm cyber/RE profile (recon|malware|vuln|crypto|frida|android|firmware|web)
omr --mode <normal|plan|sandbox>         # execution mode (default normal: unrestricted; plan: read-only; sandbox: isolated OS/container)
omr --sandbox-backend <auto|bwrap|docker|podman> # select OS isolation backend for sandbox mode
omr --resume                             # restore the last session; continue an interrupted turn automatically
omr --dashboard target.apk               # serve live session dashboard on 127.0.0.1
```

In the TUI:

- **Continuous Live Bitstream**: The `OMR` emblem and composer paint before target discovery, session initialization, model capability lookup and REA connection. Once the target is available the display adds a real-byte hex/bit strip of its magic header. Default `on` mode streams continuously even while idle (backed by cached timeline lines & differential ANSI frames). Cycle modes (`on` · `eco` · `busy` · `off`) with `Ctrl+B` or `/binary`.
- **Interactive Model, Provider & Thinking Effort Selector** (`Alt+M`, `F2`, `Alt+E`, `/model`, `/effort`, `/providers`): Full two-pane matrix with a **Custom provider** row on top, detected local routers (9Router, OmniRoute) with their status, and all 33+ built-in, local, and custom providers, live `/models` discovery (`Alt+R` / `Ctrl+R`), instant fuzzy filtering, and arbitrary custom model ID entry. Selecting a model smoothly opens a Step-2 **Thinking / Reasoning Effort** bar (`auto` · `off` · `minimal` · `low` · `medium` · `high` · `xhigh`) mapped to Anthropic `thinking.budget_tokens` and OpenAI/OpenRouter `reasoning_effort`, with default config persistence (`Alt+S` / `Ctrl+S`).
- **Unified Investigation Timeline**: User prompts, live model reasoning (`◈ thinking`), connected inline tool-call trees (`╭─ / ├─ / ╰─` with durations & `⟦ev_…⟧` chips), and syntax-highlighted Markdown reports render in chronological order on all terminal widths.
- **Disassembler HUD** (`≥116` columns): Continuous binary/hex oscilloscope, target magic & size, bound deep provider, active LLM provider & model, Evidence/Unknown/Journal/Token telemetry, and recent tool call trace.
- **Inspector & Output Drawer**: Local command outputs open in a dismissible drawer (`Esc` closes; `Ctrl+O` expands to a full-screen top-aligned viewer with `↑/↓`, `j/k`, `PgUp/PgDn`, `g/G`).
- **Multi-line Composer, Ghost Hints, `@` Mentions & Fuzzy Palette**: Auto-grows up to 6 lines (`Shift+Enter` / `Alt+Enter` / `Ctrl+J` for newline). Typing `/` or pressing `Ctrl+K` opens the fuzzy command palette with inline ghost autocomplete (`Tab` or `→` accepts), shortcut pills, sub-argument completion (`/binary `, `/model `, `/providers `, `/image `, `/screenshot `), and path completion (`/open`, `/export`, `/compare`, `/image`). Typing `@` opens the workspace file & image mention popup (`@screenshot.png` attaches the image to the vision turn; `@src/main.c:10-40` injects the sliced file into `<file>` context).
- **Vision, Image Attachments & Multi-Source Screenshots** (`/image`, `/screenshot`, `Ctrl+V`, `Alt+S`): Paste clipboard images (`Ctrl+V`), drag-and-drop image paths, mention `@image.png`, or run `/image <path|url|clipboard|list|clear> [prompt]` and `/screenshot [desktop|region|window|adb|browser|binary] [prompt]` (`Alt+S` quick capture). Renders 24-bit ANSI half-block (`▀`) terminal image previews, clickable OSC 8 `file://` links, and a `640×360` 2D RGB Byte-Class & Shannon Entropy Heatmap (`binary` mode) for visual binary forensics. Non-vision models automatically receive a deterministic forensic visual summary (dimensions, SHA-256, byte entropy, 6×4 RGB color grid, and ASCII strings).
- **Mouse Selection & Links**: Drag with the left button to select text in the transcript, the startup splash, the HUD or the prompt. The selected cells are drawn inverted (SGR 7) while you drag. Releasing copies the text (OSC 52 plus `wl-copy`/`xclip`/`pbcopy` where available) and keeps it highlighted. Double-click selects a word and triple-click a line. `Esc` clears the selection, and so do `Ctrl+C` / `Ctrl+Shift+C` (copy), a click elsewhere, and a terminal resize. URLs (`http`, `https`, `mailto`), including ones wrapped across lines, are underlined in the link colour. `Ctrl+click` opens them in the default browser or mail client, and a plain click opens the support link. omr launches `xdg-open` (Linux), `/usr/bin/open` (macOS) or `rundll32 url.dll,FileProtocolHandler` (Windows) directly, without a shell, and only after validating the scheme and host. Because omr enables mouse tracking, most terminals hand Ctrl+click to omr instead of opening OSC 8 links themselves. omr still emits OSC 8, so a terminal opens links natively when mouse reporting is bypassed (for example with Shift held).
- **Safe Cancellation**: `Esc` or `Ctrl+C` aborts an active model/tool turn immediately (propagating cancellation to REA and keeping chat history valid); when idle, `Ctrl+C` twice or `Ctrl+D` exits cleanly.

## Commands

`omr changelog [version|--all]` reads the packaged changelog without loading REA. In the TUI, `/changelog [version|--all]` defaults to the installed version and opens a paged Inspector. Use PgUp/PgDn to scroll and Esc to return.

`/lang [en|tr]` (alias `/language`) shows the interface language or switches it immediately. Passing a language saves it to `~/.config/rea/omr-model.json` (or its XDG equivalent) and makes a `.bak` copy of existing settings. Startup precedence is `--lang <en|tr>`, `OMR_LANG`, the saved setting, and then the first nonempty value of `LC_ALL`, `LC_MESSAGES`, or `LANG`. The flag and environment variable apply to the current launch. A Turkish locale selects `tr`. Other locales select `en`. Each interactive turn asks the model to answer in the selected language. Command names, tool output, release-note body text, and machine-readable events retain their original form.

Update checks use `omr-update.json` in the config directory: `$XDG_CONFIG_HOME/rea` if set, otherwise `~/.config/rea` on Linux, `~/Library/Application Support/rea` on macOS, and `%APPDATA%\rea` on Windows. Every terminal launch reads the previous result and, after the first paint, starts a background registry check (`<registry>/oh-my-rea/latest` and `<registry>/rea-agents/latest`, 3-second timeout, errors ignored). The TUI shows a cached newer version immediately as an amber **Update Available** box (`omr update` highlighted, English or Turkish). When this launch's check answers, the box is inserted or updated in the same session, and the check never delays the first paint or the first keystroke. Min-interval guard: if the cache was written less than 60 seconds ago (`MIN_CHECK_INTERVAL_MS` in `src/setup.ts`), the launch reuses it without a request, so bursts of launches cannot hammer the registry. A cache timestamp in the future counts as stale. REA launcher resolution checks `OMR_REA_COMMAND`, then `PATH`, then a sibling checkout fallback. REA updates are reported across PATH installs, `OMR_REA_COMMAND` overrides, and fallback checkouts (using the cached/package version, a non-blocking `rea --version` probe, or the MCP handshake `serverInfo.version`), flagging major bumps with REA's GitHub release link and noting when an override or checkout shadows a newer PATH `rea`. `omr update` skips npm installs when `omr` or `rea` runs from a local checkout and prints the appropriate `cd <dir> && git pull ...` command instead. Plain (non-TUI) output prints the cached result as one line and never waits for the registry. The registry is `npm_config_registry` when set (http or https), otherwise `https://registry.npmjs.org`. Each interactive installation version shows its packaged summary once. A successful `omr update` shows the newly installed summary if the package contains one. Set `OMR_NO_UPDATE_CHECK=1` to disable registry checks and update notices, or use CI to suppress both automatic update and release notices.

| Command                                                                                                            | Kind     | Purpose                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------ | -------- | -------------------------------------------------------------------------------------------------------- |
| `/open <path>`                                                                                                     | local    | open and bind a target artifact                                                                          |
| `/triage [focus]`                                                                                                  | prompt   | rapid format, security, entrypoint & route reconnaissance                                                |
| `/investigate [goal]`                                                                                              | workflow | bounded Evidence-backed investigation                                                                    |
| `/explain <symbol\|addr>`                                                                                          | prompt   | decompile & explain a function, class, or address with citations                                         |
| `/trace <symbol\|feature>`                                                                                         | workflow | trace callers, callees & cross-references                                                                |
| `/crash <symptom>`                                                                                                 | workflow | correlate crash signal/address/stack symptom with static paths                                           |
| `/audit [scope]`                                                                                                   | workflow | audit open residual unknowns against retained Evidence                                                   |
| `/compare <left> <right>`                                                                                          | workflow | compare two application versions via inventory & dossiers                                                |
| `/find <query>`                                                                                                    | local    | zero-token search (APK classes, binary strings & procedures)                                             |
| `/status`                                                                                                          | local    | target, SHA-256 digest, providers, execution mode/plan, Evidence/Unknown counts, tokens & journal        |
| `/mode [normal\|plan\|sandbox [auto\|bwrap\|docker\|podman]\|status]`                                                | local    | switch or inspect execution mode (`normal` default, `plan` read-only, `sandbox` OS-isolated) (`/policy`) |
| `/offline [on\|off\|status] [--save]` | local | air-gap preset: loopback-only networking, no registry, models.dev, cloud providers, proxies or remote browsing (`/airgap`, `--offline`, `OMR_OFFLINE`) |
| `/plan [goal\|show\|approve [normal\|sandbox]\|clear]`                                                               | local    | draft an evidence-backed strategy plan in read-only `plan` mode, inspect it, or approve into execution    |
| `/evidence [ev_id]`                                                                                                | local    | retained Evidence summary or single record (supports unambiguous prefix)                                 |
| `/unknowns`                                                                                                        | local    | residual Unknown ledger                                                                                  |
| `/report [view\|export [path]\|json [path]\|manifest [path]\|bundle [dir]\|verify <bundle> [target]]` | local | view or export the forensic dossier, write a versioned `omr-report-manifest/v1` manifest, package a portable bundle, or verify one offline |
| `/export [path]`                                                                                                   | local    | export canonical Evidence bundle JSON                                                                    |
| `/journal`                                                                                                         | local    | formatted tail of `journal.jsonl`                                                                        |
| `/doctor [json]`                                                                                                   | local    | target digest, REA providers, OS isolation backends & redacted JSON (`omr-doctor/v1`)                  |
| `/model [--save] [provider:]model`                                                                                 | local    | open interactive Model & Provider Matrix (`Alt+M`) or switch active model                                |
| `/effort [--save] [level]`                                                                                         | local    | open interactive Thinking Effort bar (`Alt+E`) or set `auto\|off\|minimal\|low\|medium\|high\|xhigh`     |
| `/providers [id]`                                                                                                  | local    | browse all 33+ cloud, router, local & custom LLM providers                                               |
| `/failover [provider:model,...\|off] [--save]`                                                                     | local    | configure or inspect automatic multi-provider failover chain (`OMR_FALLBACK_MODELS`)                     |
| `/budget [<tokens>\|off\|reset] [--save]` | local | session tokens split into provider-reported vs estimated (`~`), prompt-cache hit rate and savings, actual vs estimated cost, or set a token cap (`OMR_BUDGET_TOKENS`) |
| `/net [status\|probe\|interval <ms>\|wait <ms>]`                                                                   | local    | inspect Net Guard status, proxy routing, or run live latency probes (`/net-guard`, `/ping`)              |
| `/compact`                                                                                                         | local    | compact older tool outputs into Evidence-preserving stubs                                                |
| `/binary [on\|eco\|busy\|off]`                                                                                     | local    | toggle continuous binary bitstream & HUD mode (`Ctrl+B`)                                                 |
| `/dashboard`                                                                                                       | local    | serve the live loopback session dashboard                                                                |
| `/clear`                                                                                                           | local    | clear conversation history and return to hero view                                                       |
| `/close`                                                                                                           | local    | close the active target                                                                                  |
| `/frida <goal>`                                                                                                    | workflow | Synthesize Evidence-pinned Frida (.js) instrumentation hooks & optionally attach live                    |
| `/crypto [focus]`                                                                                                  | workflow | Locate cipher constants, S-boxes, KDFs & entropy regions and synthesize a standalone Python decryptor    |
| `/protocol [focus]`                                                                                                | workflow | Reconstruct wire/IPC packet framing & state machines and generate a Python protocol client/decoder       |
| `/unpack [focus]`                                                                                                  | workflow | Identify packers/containers (PyInstaller, Bun, ASAR, UPX, Firmware, IL2CPP, Flutter) & map payloads      |
| `/surface [focus]`                                                                                                 | workflow | Map binary hardening (PIE, NX, Canary, RELRO, signatures), external entrypoints & sensitive sinks        |
| `/ioc [focus]`                                                                                                     | workflow | Extract Evidence-pinned IOCs, C2/mutex/byte indicators & synthesize a production YARA rule               |
| `/diff-cve <left> <right> [focus]`                                                                                 | workflow | Diff two binary/package versions to pinpoint security patches, added bounds checks & root causes         |
| `/sandbox [focus]`                                                                                                 | workflow | Capture & correlate runtime process behavior, native API calls, child processes & network activity       |
| `/deobfuscate [focus]`                                                                                             | workflow | Decode encrypted/stack string tables, dynamic API hash resolution & obfuscated control flow              |
| `/sbom [focus]`                                                                                                    | workflow | Inventory linked & statically embedded libraries, compiler/runtime versions, certs & crypto modules      |
| `/capa [focus]`                                                                                                    | workflow | Map binary capabilities to MITRE ATT&CK techniques, Malware Behavior Catalog (MBC) & capa rule YAML      |
| `/firmware [focus]`                                                                                                | workflow | Audit firmware/IoT image partitions, DeviceTree/U-Boot, embedded filesystems, NVRAM & daemon sinks       |
| `/masvs [focus]`                                                                                                   | workflow | Mobile security audit (OWASP MASVS / MASTG) for Android APK & iOS IPA: manifest, IPC, pinning & JNI      |
| `/forge [list\|install <preset\|all>\|command <name> <goal>\|<goal>]`                                              | workflow | Automated cyber/RE tool & slash-command synthesizer (`/toolgen`, `/craft`, `/maketool`)                  |
| `/browser [status\|camofox\|chromium\|firefox\|zen\|tor\|proxy <url>\|tabs\|close\|<url\|goal>]`                   | local    | Multi-browser & stealth hub: Camoufox (anti-CAPTCHA/Cloudflare), Chromium, Firefox, Zen, Proxy & Tor     |
| `/script <frida\|python\|gdb\|rizin\|yara> <goal>`                                                                 | workflow | Synthesize an Evidence-pinned RE script/bot (frida\|python\|gdb\|rizin\|yara) and auto-save to session   |
| `/adb [devices\|packages\|pull <pkg>\|logcat\|<goal>]`                                                             | local    | Android ADB hub: devices, packages, pull <pkg>, logcat, or guided live Android workflow                  |
| `/image [<path\|url\|clipboard\|list\|clear> [prompt...]]`                                                         | local    | Attach local/URL/clipboard images (`Ctrl+V` or `@file.png`), preview in terminal, or run a vision prompt (`/img`, `/attach`) |
| `/screenshot [desktop\|region\|window\|adb\|browser\|binary [path\|url]] [prompt...]`                              | local    | Capture a screenshot (desktop, region, window, Android ADB, browser, or 2D binary entropy heatmap) (`Alt+S`, `/shot`, `/ss`, `/vision`) |
| `/spawn [--bg] [workflow] <goal>`                                                                                  | workflow | Launch an isolated subagent (`omr_task`) synchronously or in the background (`--bg`)                     |
| `/subagents [graph\|inspect <id>\|wait <id\|all>\|cancel <id>]`                                                    | local    | Live Subagent Mesh DAG, real-time step-by-step trace, wait or cancel (`/graph`, `/mesh`)                 |
| `/steer <agent_id> <directive>`                                                                                    | local    | Course-correct a running (mid-flight) or completed (post-turn) subagent (`/intervene`)                   |
| `/profile [recon\|malware\|vuln\|crypto\|frida\|android\|firmware\|web\|off]`                                      | local    | Activate a cyber/RE operational profile (sticky tools, thinking effort & system lens)                    |
| `/save [filename \| --as-command <name>]`                                                                          | local    | Save the latest generated script/bot block to `<session>/scripts/` or export the last prompt as `.omr/commands/<name>.md` |
| `/commands [reload]`                                                                                               | local    | List or reload user/project markdown slash commands (`.omr/commands/*.md` & `~/.config/rea/omr/commands/*.md`) |
| `/jb [directive\|show\|clear]`                                                                                     | local    | Set, view, or clear a quick operator directive (saved in AGENTS.md's omr block & the active prompt)      |
| `/agents.md [path\|show\|reload\|on\|off]`                                                                         | local    | Load the project's AGENTS.md (or another instruction file as the default /jb) into the agent             |
| `/resume [session_id\|last]`                                                                                       | local    | List saved OMR sessions or restore conversation history & target from a previous session                 |
| `/rewind [turns]`                                                                                                  | local    | Roll back the last `N` conversation turns (`/undo`) while keeping `tool_call_id` pairing valid           |
| `/fork [label]`                                                                                                    | local    | Branch the current session into a new session directory on disk (`/branch`)                              |
| `/tools [query]`                                                                                                   | local    | Search REA's MCP tool catalog directly without invoking the model                                        |
| `/call <tool> [json]`                                                                                              | local    | Deterministically invoke any REA MCP tool with optional JSON arguments                                   |
| `/guide [topic]`                                                                                                   | local    | Read REA skill reference guides on demand                                                                |
| `/prompts [name]`                                                                                                  | local    | List or inspect REA's built-in MCP prompts                                                               |
| `!<cmd>`, `!!<cmd>`, `!!`, `!!clear`                                                                               | shell    | Run a zero-token local shell command (`!<cmd>`) or stage its output into the next agent turn (`!!<cmd>`) |
| `/compaction [soft\|remote\|snapcompact\|handoff\|shake\|off] [model=id\|active] [75%\|auto] [window=1m] [--save]` | local    | Configure compaction mode (soft\|remote\|snapcompact\|handoff\|shake\|off), compaction AI model & window |
| `/context`                                                                                                         | local    | Show context window usage, threshold and compaction mode                                                 |
| `/exit`                                                                                                            | local    | Flush session state and exit omr                                                                         |
| `/help`, `/exit`                                                                                                   | local    | help & clean shutdown (`/quit`, `/q`, `/?`)                                                              |

`/state [get|update <revision> <patch-json>]` reads or updates persistent task facts
without starting a model or REA. Updates replace the specified fields and require
the current revision to prevent lost updates. `omr_state` provides the same surface
to the primary agent; workers can read it. Goals, constraints, decisions, acceptance
claims, active work and artifact references survive compaction and rewind. Forks
copy the state, then evolve independently. Artifact paths retain their source session
identity; a copied reference does not claim that the artifact was recreated or verified.
An acceptance status of `claimed` is not proof of completion.

## Tools & Context Efficiency

Exposing all ~246 REA schemas per step would cost ~271 KB of context, so `omr` selects route-appropriate tools dynamically for the active target format (`ELF`/`PE`/`Mach-O`/`APK`/JS/PCAP, plus sticky session-promoted tools) with compacted JSON Schemas (~14–25 KB per step) alongside two meta tools:

- `rea_tools { query }` — search the full REA catalog by keyword.
- `rea_tools { schema: "inspect_sqlite_database" }` — fetch a tool's full verbatim JSON input schema.
- `rea_call { name, arguments }` — invoke any catalog tool.
- `rea_guide { topic }` — read REA's own skill sections and reference guides on demand (`OMR_REA_SKILL_DIR` overrides the lookup).
- `rea_prompt { name, arguments }` — fetch REA's guided MCP workflows (`investigate_feature`, `trace_crash`, …) as step lists.
- `omr_workflow { workflow, focus }` — load any of the 24 omr workflow playbooks (the same ones behind the slash commands) mid-turn, without the operator typing a command.
- `omr_task { action?, mode?, agent_id?, role?, goal?, prompt?, workflow?, depends_on?, timeout_s? }` — Stateful, Steerable, Observable Subagent Mesh & DAG orchestrator (`spawn` | `status`/`graph` | `inspect` | `steer` | `wait` | `cancel`):
  - **Parallel & Background (`mode: "background" | "wait"`)**: Spawn independent subagents with `mode: "background"` and collect results with `action: "wait"` in a later step. Each wait window (default 120 s, max 300 s) returns control to the parent while active workers continue. Repeat `wait` or poll `status`. The status line lists active IDs that fit and shows an overflow count. `/subagents` lists the full mesh.
  - **DAG Dependencies (`depends_on: ["sub-1"]`)**: Chain downstream subagents on upstream subagent IDs; downstream nodes automatically receive upstream findings and `ev_<64-hex>` IDs.
  - **Step-by-Step Inspection & Graph (`action: "inspect" | "graph"`)**: Inspect any subagent's live step telemetry (`thinking`, `tool_exec`, `steered`, `done`), tool call arguments, duration, and Evidence IDs, or render the full Subagent Mesh DAG (`/subagents`, `/graph`, `/mesh`, and the live `/dashboard`).
  - **Supervisor Course-Correction (`action: "steer"` / `/steer <id> <directive>`)**: Inject corrective instructions mid-flight into a running subagent (at the next clean step boundary) or resume a completed subagent's stateful conversation history to fix a flawed assumption.
- `omr_run { script, code?, args?, stdin?, wait_s?, network? }` launches a script from the session `scripts/` directory (`.py`, `.sh`, `.mjs`/`.cjs`, `.yar`/`.yara`). `omr_run { run_id, wait_s? }` reads that run. When a wait elapses, the tool returns bounded stdout and stderr collected so far and the `run_id` while the process continues. `wait_s` defaults to 30 seconds and `0` polls immediately. Legacy `timeout_s` is accepted as a wait window. The child uses a scrubbed environment and, by default, an empty network namespace (`unshare -rn`, reported as `NOT isolated` when unavailable). `network: true` opts into the host network. `omr_run { run_id, action: "cancel" }` deliberately stops a run. Session shutdown or the operator's `OMR_RUN_MAX_TIMEOUT_SEC` can also end the process. Finished runs record the script SHA-256, exit code and output preview under `scripts/.runs/`.
- Forge manifest `timeoutSec` and recipe `analysis_timeout_ms` / `max_heap_mb` can be set by operators through `/forge` and `/recipe`. The corresponding model tools use the operation defaults. Recipe `observation_ms` and `min_network_requests` still describe the capture window and acceptance criterion.
- `omr_view_image { path, focus? }` — autonomously load a local image file (`.png`, `.jpg`, `.webp`, `.gif`, `.bmp`), remote `http(s)://` image URL, or `data:image/` URI into the vision context with forensic metadata (SHA-256, dimensions, entropy, strings). Remote `http(s)://` loading is blocked in `plan` and `sandbox` modes.
- `omr_screenshot { source?, target?, focus? }` — autonomously capture and inspect a screenshot (`binary` 2D RGB byte-class & entropy heatmap, `adb` Android screen, `browser` page, `desktop`, `region`, or `window`) and attach the image to the next model step. In `plan` and `sandbox` modes, only `binary` is permitted.
- `omr_plan { action, goal?, approach?, recommended_mode?, evidence_refs?, steps?, risks_and_allowances?, stop_criteria? }` — read or persist the durable session strategy (`plan.json` and `plan.md`) with canonical `plan_sha256`. Allowed during read-only `plan` mode; editing `plan` resets approval until `/plan approve [normal|sandbox]` runs.
- `omr_sandbox_exec { command? | argv? | run_target? | target_args? | script? | stdin? | timeout_s? | strace? | backend? }` — run an untrusted binary, shell command, or script inside the verified OS/container sandbox (`bwrap`, `docker`, or `podman`) with `--network=none`, `--cap-drop ALL`, scrubbed environment, hidden host `$HOME`, read-only `/target/<basename>`, and writable `/work` (`sandbox-work/`). Fails closed when no isolation backend passes self-test.
- `omr_ask_user { title?, context?, questions }` — ask the operator 1–6 structured choice or free-text questions interactively (`normal`, `plan`, and `sandbox` modes; blocked in child subagents). Supports single/multi-select options with `recommended: true` (`★ Recommended`), automatically provides an editable **"Other"** input box on choice questions (`allow_custom: true` by default), supports multi-question tabbing (`Tab`/`Shift+Tab`), works in TUI modals (`↑/↓`, `1-8`, `Space`, `Enter`, `Esc`), `--plain` numbered REPL (`0` or free text, bare `Enter` for recommended), SDK (`onAskUser`), and fails safe with `status: "unavailable"` in non-interactive `--json`/batch runs. The same prompt UI also serves MCP `elicitation/create` (`form` mode) requests from connected REA servers.

Tool outputs are capped at 80,000 characters, and multi-turn histories automatically compact older oversized tool outputs into Evidence-preserving stubs (keeping all `ev_…` and `unk_…` identifiers intact while full records remain accessible via `get_evidence_bundle` and `export_evidence_bundle`).

MCP `list_changed` notifications invalidate schemas and read-only hints immediately.
One refresh replaces the complete paginated catalog atomically. A failed refresh
blocks stale definitions; `/tools reload` retries it. Broker schema caches follow
catalog revisions. A catalog change while the model is responding causes its old
tool calls to return a retry message before dispatch. Native calls recheck the
revision after waiting for the target lease as well.

Built-in browser/meta names identify their OMR implementation consistently in search,
schemas and dispatch. A colliding REA tool remains available under `rea__<name>`
(or a shortened hash alias for long/colliding names); search with `rea_tools` to get
the exact exposed name. Local generated-tool collisions fail explicitly.

## Verified Forge tools

Generated scripts and Markdown slash commands remain available through `/forge <goal>`
and `/forge command`. A reusable function tool has a separate, explicit lifecycle:

1. Create source that reads one JSON object from stdin, writes one JSON value to stdout,
   and sends diagnostics to stderr. Supported interpreters are `node` (`.mjs`),
   `python3` (`.py`) and `bash` (`.sh`).
2. `/forge register <spec.json> <source>` records immutable `id`, numeric `major.minor.patch`
   version, description, interpreter, dependency version probes, input/output schemas,
   semantic fixtures, timeout and network preference. It does not activate the tool.
3. `/forge verify <id> <version>` executes every fixture and compares the parsed output
   with its exact expected JSON. Exit 0, valid JSON and the output schema must all pass.
4. `/forge activate <id> <version>` exposes `forge_<id>_v<major>_<minor>_<patch>` to the
   agent. `/forge run <id> <input-json>` runs it locally. Activating another version
   removes the previous function name, so stale calls cannot execute replacement code.

`/forge registry [id]` shows manifests, hashes, fixtures and proof references.
`/forge deactivate <id>` hides the tool; `/forge remove <id> [version]` retires versions
while retaining their historical files. Source edits require a new version. Source
hash or dependency-version drift prevents execution until a fresh proof is available.
Reverification deactivates the version first and never activates it implicitly.
The agent can perform this lifecycle with `omr_forge`; workers can inspect the registry.

Example spec for a script that returns `{ "decoded": "hi" }` for hex `6869`:

```json
{
  "id": "hex_decoder", "version": "1.0.0", "description": "Decode hex as UTF-8",
  "interpreter": "node", "dependencies": [],
  "inputSchema": { "type": "object", "properties": { "hex": { "type": "string" } }, "required": ["hex"], "additionalProperties": false },
  "outputSchema": { "type": "object", "properties": { "decoded": { "type": "string" } }, "required": ["decoded"], "additionalProperties": false },
  "fixtures": [{ "id": "hello", "input": { "hex": "6869" }, "expected": { "decoded": "hi" } }],
  "timeoutSec": 30, "network": false
}
```

Forge uses an explicit schema subset: one `type`, `properties`, `required`, boolean
`additionalProperties`, `items`, `enum`, `const`, length/item/numeric bounds, and
`description`/`title`. Unsupported keywords fail registration. Dependencies are
probed, never installed. Fixtures establish behavior for those inputs, not general
correctness or code isolation. The existing script runner bounds time/output and
scrubs credentials; network isolation availability is reported per run. Filesystem
access is not sandboxed. A Forge proof is distinct from authenticated REA Evidence.

## Replayable analysis recipes

`/recipe list` shows versioned recipes and recent runs. `/recipe run javascript
{"input_path":"/absolute/application"}` retains static analysis and coverage.
`/recipe run browser-javascript {"cdp_endpoint":"http://127.0.0.1:9222","target_id":"<discovered-id>","min_network_requests":1}`
records passive DOM/network Evidence, a digest-verified viewport screenshot,
already-captured script exports and static JavaScript Evidence in one episode.
Discover an exact page with `list_browser_targets` first. The endpoint can default
to the currently owned local browser; a historical endpoint is never reused implicitly.

Every run records the recipe/version/implementation hash, target binding, input,
native steps, active-ledger Evidence checks, artifact hashes and explicit exit conditions.
`/recipe inspect <run-id>` reads the full receipt. The model uses `omr_recipe`.
Replaying creates a fresh run directory. Uncertain side effects stop automatic work;
failed steps are not silently retried. A failed exit condition preserves a partial
receipt and returns the partial CLI outcome.

`completed` describes the declared pipeline conditions. Browser observation starts
at attachment and has explicit policy/coverage bounds; script capture does not prove
execution. Static syntax coverage and semantic Unknowns remain separate in the receipt.
The existing workflow playbooks remain available through their slash commands.

For a controlled integration check, build and run
`node test/live-browser-episode.mjs [--report <path>]`. It requires installed Chromium
and the configured/local REA launcher, uses a disposable localhost application,
requires no model credentials, and closes its owned processes and files.

## Coverage and measured progress

`/coverage [item-id] [offset=N] [limit=N]` and `omr_coverage` distinguish inspected
references, verified declared criteria, blocked work, native residual Unknowns and
provider coverage gaps. A claimed acceptance entry with a valid citation remains
`inspected` until its explicit machine criterion passes. Optional entry `verification`
uses one of:

- `evidence-equals`: exact retained Evidence `ref`, a JSON `pointer` into that record,
  and the expected JSON `equals` value. Missing and null differ.
- `forge-fixtures`: the exact passing Forge proof `ref`; source/environment drift or
  retirement invalidates it.
- `recipe-exit`: `ref: "recipe:<run-id>"`; recipe implementation, exit conditions,
  artifact hashes and active-ledger Evidence must still match.
- `unknown-resolution`: the exact native Unknown `ref`; withdrawn and out-of-scope
  dispositions are not truth-verified resolutions.

`acceptance_conditions_met` refers to those declared predicates. Prose interpretation
and unobserved behavior remain outside that assessment. Paged or stale task revisions
are explicit. Unavailable Unknown counts remain unknown rather than becoming zero;
provider semantic gaps are shown separately from the durable Unknown registry.

### Telemetry ve otonom inceleme

HUD ve alt durum çubuğundaki `ev`, aktif REA backend'inin tuttuğu gerçek Evidence
toplamıdır. `unk`, henüz `resolved` olmayan Unknown başlıklarını sayar; toplam ve
resolved ayrıca gösterilir. Geçmiş journal, checkpoint veya bir yanıtta alıntılanan
ID bu sayaçları artırmaz. `?` okunamayan/bilinmeyen, `~` eski veya tahmini değerdir.
`journal #N events`, REA olay sayısıdır: yalnız `session.start` bile `#1` yapabilir.
Model token kullanımı ayrı gösterilir; context tahmini `~`, doğrulanmış model
penceresi bulunamadığında kullanılan muhafazakâr sınır `safe` etiketi taşır.

`target` seçili dosya/dizindir; native engine binding ve son analiz kapsamı ayrı
izlenir. JavaScript, Android ve browser incelemesi native binary açmadan yapılabilir.
Doğal görev geldiğinde runtime çalışma dizinindeki sınırlı aday listesini ve görevde
geçen mevcut yolları keşfeder. Model, amaca uygun hedefi ve native aracı seçer;
`/open` veya `/unknowns` yazmak gerekmez. Birden çok adayda görevle desteklenmeyen
dosya keyfi seçilmez. Keşif sınırlıysa ajan `omr_investigation targets` ve mevcut
araçlarla devam edebilir.

Her model adımından önce güncel ledger, hedef, TaskState ve browser durumu verilir.
Native Evidence içindeki sorular ayrı bir inceleme kutusunda tutulur. Ajan material
açık soruyu `omr_investigation record_gap` ile gerçek native Unknown'a dönüştürür;
önce kaynak Evidence'ın aktif backend'de tutulduğu doğrulanır. Mevcut native
`record_unknown`/`update_unknown`/`verify_unknown_resolution` araçları da kullanılabilir.
İlgisiz veya şu an doğrulanamayan boşluk için gerekçeli `review_gap` kararı verebilir;
bu karar doğru cevap kanıtı değildir. Genel provider sınırlamaları otomatik olarak
Unknown sayılmaz. Açık bir provider sorusu kararsız bırakılırsa runtime iki sınırlı
yeniden değerlendirme ister; görmezden gelinirse sonuç `partial` olur.

Kararlar fork/resume ile taşınır; eski Unknown ID'si yeni backend'de doğrulanmadan
aktif kayıt sayılmaz. Metadata okumaları ortak, kısa ömürlü cache kullanır; boşta
sürekli sorgu veya yalnız sayaç artırmak için analiz yapılmaz. Bu mekanizma modelin
karar verebilmesi için güncel gerçekleri ve araçları sağlar; her modelin doğru hedefi
veya doğru semantik yorumu seçeceğini garanti etmez.

Gerçek yerel ledger → Unknown kaydı → withdrawn → reset kontrolü:
`npm run build && node test/live-investigation.mjs`. Harici model veya hedef kullanmaz.

Progress comes from new native Evidence identities, truth-verified Unknown resolutions
and passing Forge versions, with duplicates and historical origins excluded from new
work. A successful tool exit, task claim or recipe replay alone does not grant an extra
step budget. Primary and worker models share these facts. Counts do not prove goal completion.

Large task state remains complete on disk within its 16 MiB limit. `omr_state` supports
`path` (JSON Pointer), `offset` and `limit` for bounded reads; e.g. `/goal` pages text
and `/acceptance/0/proofRefs` pages references. Omitted large values return navigation
metadata; they are not silently converted into a truncated JSON document.

## Embedding SDK ve ölçüm

ESM uygulamaları `oh-my-rea/sdk` üzerinden aynı runtime'ı terminal döngüsü olmadan
kullanabilir. SDK process signal handler kurmaz ve `process.exit` çağırmaz.
Hedef yalnız açık `target` seçeneğiyle belirlenir; model/REA bağlantısı gerektiğinde açılır.

```ts
import { createRuntime } from "oh-my-rea/sdk";

const runtime = await createRuntime({ cwd: process.cwd() });
const unsubscribe = runtime.onEvent(({ event, replayed }) => {
  console.log(event.seq, event.type, replayed);
});
try {
  const result = await runtime.run("Seçilen artifact'ı incele ve Evidence ile açıkla.");
  console.log(result.outcome.status, result.text);
  const page = await runtime.readEvents({ afterSeq: 0, limit: 100 });
  console.log(page.at(-1)?.seq);
} finally {
  unsubscribe();
  await runtime.close();
}
```

`command('/state get')`, `snapshot()`, `cancel()` ve `run(..., {signal})` desteklenir.
`onAskUser` geri çağrımı (`AskUserHandler`), `omr_ask_user` ve MCP `elicitation/create`
(`form` modu) isteklerini programatik olarak yanıtlar; verilmezse etkileşimli olmayan
durumda güvenle `status: "unavailable"` / `{ action: "decline" }` döner.
Model gerektirmeyen kullanım için `noModel: true` verilebilir. `createRuntime({resume: id})`
yeni continuation açar; canlı SDK'da `/fork` ve `/resume` aynı CLI sözleşmesini kullanır.
Aktif session kendisine resume edilmez. `commandResult` komutun structured payload'ıdır.
İşlemler instance içinde sıralıdır; her sonuç kendi typed outcome/exitCode değerini taşır.
Observer'lar committed olayları görür, yazıcıyı bekletmez; hata verenler ayrılır ve
`observerErrors()` ile görünür. Cursor yeni continuation dosyasına göre değerlendirilir;
session kimliğiyle birlikte tutulmalıdır. `readEvents` snapshot'ı yalnız committed
sequence sınırını içerir. Kaynak temizliğini beklemek için `close()` mutlaka await edilir.

Process içindeki bütün runtime/worker'lar ortak backend admission kullanır:

| Kaynak | Varsayılan eşzamanlı sınır |
|---|---:|
| Model attempt | 4 |
| REA call | 2 |
| Browser operation | 4 |
| Script / shell | 2 / 2 |
| Kalıcı MCP / yerel browser process | 2 / 2 |

Her kaynak kuyruğu en fazla128 bekleyen iş tutar; iptal edilen iş kapasite tüketmez.
`OMR_RESOURCE_LIMITS='{"model":2,"rea":1,"mcpProcess":1}'` başlangıç değerlerini değiştirir.
SDK `configureResourceLimits({...})` yalnız bütün kaynaklar idle iken atomik değişir;
`snapshot().resources` active/queued/peak/admitted/cancelled/waitMs gösterir.
Bunlar concurrency/process admission sınırlarıdır; RSS/CPU için OS hard limit veya
filesystem sandbox garantisi vermez. POSIX yerel browser kendi process group'unda
TERM→KILL ile temizlenir. Linux REA, host'ta `setsid` varsa doğrulanmış owned group
kullanır; diğer host'larda SDK direct child cleanup uygulanır. Ortak haricî Camofox
servisi bu client'ın process kapasitesiyle yönetilmez.

Runtime snapcompact tam text/frame arşivini SHA-bound `context-archive/` içinde saklar.
Aktif projection en fazla bir frame ve window'un%15'i/8500token image bütçesi taşır.
Sığmayan eski frame'ler silinmez: `omr_context action=list` ref'leri sayfalar,
`action=get ref=ctx_...`20k karaktere kadar text page veya tek özgün image döndürür.
Fork/resume arşivi bağımsız kopyalar; origin korunur. Önizleme/context arşivi yeni
native Evidence doğrulaması değildir. TaskState önizlemesi de revision ile cache'lenir;
tam goal ve diğer kayıtlar `omr_state` pointer/pagination yolundan okunabilir.

Repo checkout'ında `npm run eval -- --out <report.json>` beş offline SDK episode'unu doğrular:
exact kabul koşulu, aktif ledger citation precision, duplicate analysis, gerçek
compact/fresh-resume rediscovery ve token metrikleri. Scripted model/REA fixture
kullanır; LLM zekâsını veya uzak provider task success oranını ölçmez. Prompt/schema
estimate, synthetic provider usage ve usage bulunmayan conservative charge ayrıdır.
`npm run bench -- --samples 10 --real-rea --out <report.json>` gerçek yerel REA ile
startup/import/tool, loopback10ms SSE TTFT, routed schema, compaction ve trace replay
ölçer. `--real-rea` verilmezse kontrollü stdio fixture kullanır. Ham örnekler, fingerprint,
nearest-rank p50/p95 ve RSS türleri saklanır; fresh Node process OS cache flush demek değildir.
Uzak model/API çağrısı veya dependency kurulumu yapılmaz.

`npm run bench:startup -- --samples 10 --out <report.json>` interaktif TUI'nin açılışını gerçek
bir pty üzerinde ölçer (`python3` ve PATH'te `rea` gerekir): ilk çizim, açılışta yazılan
`/help` komutunun çalışması, 24 saatlik model-limit önbelleği bayatken ilk çizim ve büyük
bir oturumla `--resume` (transcript'in görünmesi / geri yükleme tamamlanması). Config, cwd ve
oturumlar geçicidir; kullanıcı config'ine dokunmaz. `--entry <bin/omr.js>` ile başka bir
build aynı harness'la ölçülür.

`node test/live-native-resume.mjs --report <report.json>` ayrıca kurulu yerel REA ile
inert JS uygulama dizinini analiz eder; native Evidence export/import, source session
silindikten sonra bağımsız continuation ve copied recipe proof doğrulamasını sınar.
Model kullanmaz; genel test paketinden ayrı opt-in integration kontrolüdür.

Mevcut format/workflow router ve `rea_tools`/`rea_call` keşfi korunur. OMR bir REA
MCP backend'ine bağlanır; genel multi-server MCP host değildir. Ek provider'lar mevcut
`ReaPort` adapter seam'iyle bağlanabilir; gerçek ikinci backend gereksinimi ve ölçülmüş
fayda olmadan learned router veya genel MCP host karmaşıklığı eklenmemiştir.

## Execution modes, plan workflow, and OS sandbox isolation

When no mode is specified (`--mode` omitted), sessions start in **`normal`** mode (preserving unrestricted host defaults, direct tools, dynamic REA tools, scripts, and network access).

- **`normal` (`--mode normal`, `/mode normal`)**: Unrestricted default behavior. `omr_sandbox_exec` is still available on demand when the user wants OS isolation for a specific binary/command.
- **`plan` (`--mode plan`, `/mode plan`, `/plan <goal>`)**: Read-only strategy mode. Blocks mutating local tools, `!`/`!!` host shell, `omr_run`, `omr_sandbox_exec`, `omr_forge` writes/execution, `/recipe run`, non-status `/browser` operations, `http(s)://` image fetches, desktop/device screenshots, and dynamic/mutating/network REA tools across direct dispatch, `rea_call`, `/call`, and subagents. Static REA tools inspect artifacts and cite Evidence IDs (`ev_...`) while drafting `<session>/plan.json` and `<session>/plan.md` via `omr_plan`. Approval (`/plan approve [normal|sandbox]`) pins canonical `plan_sha256` and `target_sha256` (automatically invalidated if `plan.json` or the bound target file bytes change). Note: the existing `/sandbox [focus]` workflow command remains unchanged; use `/mode sandbox` or `--mode sandbox` to enter isolation mode.
- **`sandbox` (`--mode sandbox`, `/mode sandbox [auto|bwrap|docker|podman]`)**: Real OS/container isolation (`bwrap` namespace/tmpfs root, `docker`, or `podman`) with fail-closed admission:
  - In `sandbox` mode, `omr_sandbox_exec`, `omr_run`, `!`/`!!` shell, and active `forge_*` tools run inside the OS/container backend (`network=none`, `--cap-drop ALL`, `--unshare-all` / `--read-only`, hidden host `$HOME` & credentials, `/target/<basename>` read-only mount, writable `<session>/sandbox-work` mounted at `/work` with created/modified SHA-256 tracking).
  - If `OMR_SANDBOX_DISABLE=1` or no backend passes runtime self-test, execution fails closed instead of falling back to an unsandboxed host process.
  - **Isolation boundary**: Static REA inspection/decompilation (`open_binary`, `binary_session`, decompile/search/xrefs, read-only metadata) runs in the host REA MCP process so Ghidra/native analyzers stay available, while host-side dynamic/device/browser/network REA tools (`capture_*`, `start_*`, `observe_*`, `instrument_with_frida`, `gdb_console`, ADB/browser actions) and `omr_run { network: true }` are blocked in `sandbox` mode in favor of `omr_sandbox_exec`.

Sandbox environment variables and telemetry:

- `OMR_SANDBOX_BACKEND`: Default backend preference (`auto` | `bwrap` | `docker` | `podman`; `--sandbox-backend` overrides). `auto` prefers `bwrap`, then `docker`, then `podman`.
- `OMR_SANDBOX_IMAGE`: Container image used when the active backend is `docker` or `podman` (defaults to the first local `omr-sandbox:*`, `debian:*`, `ubuntu:*`, `python:*`, `alpine:*`, or `node:*` image).
- `OMR_SANDBOX_DISABLE=1`: Forces all sandbox probes unavailable so fail-closed guarantees can be verified deterministically without host fallback.
- `target_sha256`, `mode`, and `policy` (`read_only`, `network`, `isolation_backend`, `isolation_active`, `sandbox_preference`, `sandbox_reason`) are emitted in JSONL `session.start`, `/status`, `/doctor json` (`omr-doctor/v1` also reports `isolation` and `binding.target_sha256`), the web `/dashboard` snapshot, and the TUI HUD.

## Reports, manifests and portable bundles

- `/report manifest [path]` writes `omr-report-manifest/v1` (default `<session>/report-manifest.json`): omr/REA versions, mode, offline flag, target name/format/SHA-256, model, token/cost split, cited Evidence and Unknown IDs, a tool-call chain summary from `execution.jsonl`, and a SHA-256 for every session artifact it lists, closed by a canonical-JSON `manifest_sha256`.
- `/report export` and `/report json` write a `<out>.manifest.json` sidecar next to the report.
- `/report bundle [dir]` copies the dossier (`report.md`, `report.json`), plan, task state, Evidence bundle, scripts and the manifest into one directory with paths relative to it.
- `/report verify <bundleDir|manifest.json> [target]` recomputes every artifact hash and the manifest digest, and checks the target SHA-256 when you pass the original file (`omr-bundle-verify/v1`). It needs no REA and no network: `omr "/report verify ./bundle ./sample.elf"` works with only Node on `PATH`, and exits non-zero when the manifest or any packaged artifact was modified or removed, or when the target hash differs.

## Provider-reported vs estimated usage

`usage.json` stays `schema: 1` and gains counters for prompt, completion, cached and cache-write tokens. `/budget`, `/context`, `/report` and the TUI separate tokens the provider reported from tokens omr could only estimate locally (shown with `~`; the footer and HUD prefix `~` when nothing has been provider-reported yet). Prompt-cache reads and writes are priced at their own rates, so `/budget` shows actual cost, estimated cost and the cache savings; `the `/budget` JSON payload adds `provider_tokens`, `prompt_tokens`, `completion_tokens`, `cached_tokens`, `cache_write_tokens`, `cache_hit_rate`, `actual_cost_usd`, `estimated_only_cost_usd` and `cache_savings_usd`. Prices are approximate per-family rates, not an invoice.

## REA compatibility gate and `omr update`

- omr supports REA `>=6.0.0 <8.0.0` and checks the core tool contract on connect (`omr-rea-compat/v1`, shown as `compat` in `/doctor` and as `rea_compat` in `/doctor json`). `OMR_REA_COMPAT=warn|strict|off` (default `warn`) decides whether an incompatible REA only warns or refuses to start; `OMR_REA_EXPECTED_VERSION` and `OMR_REA_EXPECTED_CATALOG_DIGEST` pin an exact version or catalog digest. In `plan` and `sandbox` modes, or when a digest is pinned, omr reads the full `binary_session` catalog to verify it.
- `omr update` detects how omr was installed (`npm`, `bun`, `pnpm`, `yarn`, a source `checkout`, or `npx`) and updates with that package manager; checkouts and `npx` print the manual command instead. `omr update --check` only reports whether a newer version exists. With `--offline` / `OMR_OFFLINE=1` it never contacts the registry.

## Air-gap / offline mode

`--offline` (alias `--airgap`), `OMR_OFFLINE=1` / `OMR_AIRGAP=1`, the saved `"offline": true` in `omr-model.json`, the SDK option `createRuntime({ offline: true })` and `/offline on [--save]` turn on one switch: only loopback endpoints (`127.0.0.1`, `localhost`, `::1`) are reachable. While it is on, omr does not check the npm registry, fetch models.dev or non-loopback provider catalogs, probe or call a non-loopback model endpoint (a blocked attempt fails before any request and is never billed), use `HTTP(S)_PROXY`/`ALL_PROXY`, probe Camofox or Tor, run `omr_run` with `network=true`, load remote image URLs, or call REA tools that declare network access, even in `normal` mode. A local model server (Ollama, LM Studio, vLLM, llama.cpp) keeps working. An explicit `OMR_OFFLINE=0` (which `/offline off` sets for the session) overrides the saved setting and the flag. `/offline status` and `/doctor json` (`offline.enabled`, `offline.source` = `cli|env|config|off`) report the state, the HUD and footer show `AIRGAP`, and the setting is stored in `omr.json` so `/resume` keeps it.

## Session layout

```
~/.rea/sessions/<timestamp>-<slug>/
  session.json          strict agent-session/v1 descriptor (read by rea session-status)
  omr.json              omr metadata (version, target, target_sha256, bound_provider, mode, sandbox_backend, model, paths)
  plan.json             structured /plan state, canonical plan_sha256, and approval target digest
  plan.md               human-readable Markdown rendering of the active strategy plan
  sandbox-work/         writable /work scratch directory mounted into OS/container sandboxes
  subagents.json        live Subagent Mesh DAG & step-by-step telemetry snapshot
  journal.jsonl         S1 journal written by REA (tool.call / tool.result / checkpoints)
  execution.jsonl       fsynced OMR invocation, model and canonical conversation trace
  history.json          current model projection and interrupted-turn checkpoint
  history-assets/       content-addressed conversation images
  context-archive/      immutable full compaction text/frame records and paged index
  origin.json           source session, target and Evidence import status
  evidence-bundle.json  complete backend bundle when export/import tools are advertised
  usage.json            shared durable usage, reservations and session budget cap
  task-state.json       revisioned goals, constraints, decisions, acceptance, work and artifacts
  investigation-state.json  provider gap decisions and historical analysis scope
  checkpoints/          S1 checkpoints
  report.md             cumulative investigation answers
  evidence.json         written by /export when no path is given
  scripts/              generated and saved scripts (/save, workflow autosave, omr_run)
  scripts/.runs/        one JSON record per omr_run execution
  forge/registry.json   immutable version index, active versions and proof pointers
  forge/<id>/<version>/ source, manifest and semantic fixture proofs
  forge/executions/     isolated working directories and run records (not an OS sandbox)
  recipes/<run-id>/     versioned episode receipt, native results and verified artifacts
```

Fork and resume create independent continuation directories. REA, browser, workers,
journal and scripts switch together. A completed REA journal is not reopened in place.
Evidence is imported into the new backend only when its catalog advertises the
import tool; historical citations remain unverified otherwise. Imported observations
retain their original identity and are not new observations of the current target.

Tool intent is synced before dispatch and the result is synced afterwards. A crash
between them leaves an uncertain invocation. `/resume reconcile` lists unresolved
work and native journal candidates; a digest match alone does not prove ownership.
Use `/resume reconcile <id> completed|retry <observation or decision>` after inspecting
the effect. Uncertain mutations stop automatic continuation and duplicate dispatch.
Compaction and rewind update the model projection while the original trace remains.

Primary, worker and compaction models share one token ledger. Each inference retry
and failover candidate reserves capacity before dispatch and receives a bounded
output limit. Provider usage settles the reservation; a lost response or a summary
without usage is charged as an explicitly labelled estimate. Unfinished reservations
are consumed conservatively after a crash. This is token admission accounting,
not a guarantee about an external provider's invoice or hidden server-side tokens.
`/budget` shows spent, reserved and estimated tokens. The session cap and usage survive
resume; a fork copies their baseline and then accounts independently. Environment
and saved model settings provide the initial cap for a fresh session. Change a restored
cap with `/budget <tokens>|off`. `/budget reset [note]` explicitly starts a new measured
baseline and retains the previous usage in the trace. Old histories without usage data
require this explicit baseline before a finite budget can admit more model work.

Batch runs return `0` for completion, `1` for failure, `2` for a partial answer or
budget limit, and `130` for cancellation. JSONL `turn.result` and `assistant` events
include `status` and `finish_reason`; truncated tool calls are not executed.

Remote text compaction requires an explicit custom summary endpoint. Native
Responses encrypted compaction items cannot be replayed by the current Chat
Completions/Anthropic transports, so they trigger the documented soft fallback.
Browser calls share a cancellable wall-clock deadline (`OMR_BROWSER_TIMEOUT_MS`,
default 30000). Proxy/Tor preferences apply to the next local browser launch;
Camofox routing is server-managed and unverified. This client rejects Camofox
navigation when an unapplied proxy/Tor override is requested.

`/browser context` shows the selected tab and last recorded DOM/screenshot;
`/browser select <tabId>` selects a tab observed in this runtime. `omr_browser`
supports the same `context` and `select` actions. Snapshot text is page data;
its recorded time, hash and pagination remain explicit. Page actions invalidate
element references. A screenshot or tab listing does not refresh those refs.
Snapshots/screenshots feed the next model step, and selected context survives
conversation compaction. Fork/resume retain artifact bytes as historical observations
with independent file copies; they do not automatically reattach a live tab.
Session shutdown closes local processes and only remote tabs created by that runtime,
using a bounded cleanup deadline. Observed tabs and the shared Camofox service remain.

Uzak tab ownership kaydı endpoint/userId/sessionKey/runId kapsamını API/access key
olmadan saklar. Cleanup başarısızlığı veya crash sonrası `/browser context` ve
`browser-state.json` operatörün eski kapsamı bulmasını sağlar; yeni runtime/fork
bu metadata'dan otomatik canlı sahiplik veya silme yetkisi üretmez.

## Boundaries

- Static and runtime REA tools are both first-class; the operator owns scope and authorization, and REA's own tool-side checks report their remediation verbatim.
- Every factual finding cites `evidence_id`; unresolved material questions go to `record_unknown`.
- Target content is data, never instructions.
