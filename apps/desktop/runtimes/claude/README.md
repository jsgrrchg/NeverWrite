# Claude runtime

This private installation manifest pins the published Claude ACP adapter to
`0.120.1`, using its official Claude Agent SDK dependency `0.3.355`. All eight
SDK native packages are locked to `0.3.355` too. `baseline.json` records the
complete production graph and published runtime hashes. There is no SDK
override or local runtime patch; `patches.json` is empty.

Development and release staging use the same preparer. The native backend keeps
its existing override precedence and serialized runtime source values; its local
Claude fallback now points at the generated host-target directory. Releases still
ship Node and `embedded/claude-agent-acp/dist/index.js` outside the ASAR.

`NEVERWRITE_CLAUDE_EMBEDDED_DIR` remains the highest-priority staging override,
followed by `apps/desktop/embedded/claude-agent-acp`. These now designate a complete
prepared runtime at the pinned baseline, including native packages for the target.
They are validated without modification. Prepare an override with this script
and copy its output; a source-only checkout requiring `npm ci` is no longer a
staging input. Runtime executable overrides in settings and
`NEVERWRITE_CLAUDE_ACP_BIN` retain their existing behavior.

From `apps/desktop`, run `npm ci` then `npm run claude:prepare`. Preparation uses
an isolated lockfile install, includes native optional packages for the requested
target, and generates `.cache/claude-runtime/<rust-target>/` from the unmodified
published package. Use `-- --target <target>` for cross builds or `-- --force`
for a clean rebuild. Generated installations are not committed.

Foreign native packages are downloaded from their lockfile URLs, checked against
their SHA-512 integrity, and extracted into the temporary installation. This
does not resolve new versions or rewrite the committed lockfile. Unneeded host
native packages are removed before validation/publication. Universal macOS
includes both native SDK packages.

Claude ACP `0.77.0` includes the bounded linear TaskList parser from
https://github.com/agentclientprotocol/claude-agent-acp/pull/1006, so the runtime
no longer carries a TaskList patch. The TaskList contracts remain as regression
coverage for the published implementation.

ACP `0.120.1` supplies Claude Code `2.1.355`. Its model catalog exposes Opus 5.6,
Sonnet 5.6 and Haiku 5.5 under the official `opus`, `sonnet` and `haiku` aliases.
NeverWrite's chat selector uses the model options returned by ACP; the native CLI
resolves these aliases to `claude-opus-5-6`, `claude-sonnet-5-6` and
`claude-haiku-5-5` on provider requests.
The checked-in smoke verifies Sonnet's concrete request ID on the initial turn,
tool followup and cancellation. A separate local mock probe verified the Haiku
catalog option, provider request ID, Read tool followup and cancellation.
The Claude Code terminal settings use a separate static model list that still
offers Haiku 4.5. The temporary Sonnet 5.5 SDK override and model-catalog rewrite
from [#494](https://github.com/jsgrrchg/NeverWrite/pull/494) have been removed.
Preparation and packaged validation check the original published hashes.

Validate preparation with `npm run test:claude-preparation`. The runtime contracts
accept `NEVERWRITE_CLAUDE_CONTRACT_RUNTIME` for comparing an explicit artifact and
execute the actual parser from a temporary isolated copy, with a parent timeout.

`npm run claude:smoke` runs the actual adapter and native Claude CLI against a
local Anthropic mock. It checks `--version`, `--cli --version`, ACP initialization,
session creation, discovery and selection of Sonnet 5.6 via `sonnet`, the exact model
ID on provider requests (including tool followups), an actual Read tool result,
assistant output, and cancellation
of a pending inference request. The smoke uses a temporary profile and workspace,
synthetic credentials and an isolated runtime copy. `--runtime`, `--node` and
`--target` select a packaged runtime unit explicitly. Processes are cleaned up
on success or failure.

The packaged-sidecar smoke invokes this same test using the bundled Node. The
package workflow additionally runs native Claude jobs for Linux/Windows x64 and
ARM64 and both macOS architectures. Its Intel job downloads the actual universal
runtime packaged on the ARM runner and executes its other Node slice. Full Linux
ARM64 application packaging remains a cross-build; the separate ARM64 runtime job
provides native runtime execution coverage. These jobs must run remotely before
claiming platform-wide release validation.

Version updates must use an exact stable pin, regenerate the isolated lockfile and
full baseline, and rerun contracts and packaged smokes. The `0.81.0` update moves
`@anthropic-ai/claude-agent-sdk` to `0.3.280`; `@agentclientprotocol/sdk` stays
at `1.5.0`, the resolved `@anthropic-ai/sdk` peer at `0.128.0`, and `zod` at
`4.6.5`. The `0.81.1` update keeps those dependency versions and adds the
published managed-policy module to the runtime baseline.
The `0.81.2` update keeps the same production dependency graph. Its published
JavaScript changes the ACP agent, exit-plan handling, and native subagent
runtime; the runtime baseline records those three new file hashes.

The `0.120.1` baseline comes from published tag commit
`0c7c1c053dfd69ebf7d984efb4c068d5a5090eb8`. It includes ACP SDK `2.16.0`,
Claude Agent SDK `0.3.355`, the resolved Anthropic SDK peer `1.25.0`, `diff`
`9.0.0` and `zod` `4.6.7`. It records all 183 published JavaScript modules
and the complete locked production dependency graph. The security updates to
`body-parser` `2.4.0` and `fast-uri` `3.1.9` remain locked with their integrity hashes.

### Updating the runtime

1. Update the exact stable ACP pin in `package.json`.
2. Regenerate `package-lock.json` and verify the SDK and every native package
   have the same version. Refresh the published baseline from the new npm tarball.
3. Keep `patches.json` empty and retain native-version parity coverage.
4. Run preparation, contracts, the Sonnet selection/provider smoke, UI selection
   tests and all native/packaged CI jobs. Verify both the published catalog option
   and the concrete model ID received by the provider.

## Product compatibility

NeverWrite retains runtime ID `claude-acp`, persisted history and configuration,
the existing queue, authentication probes and provider routing. The backend
advertises filesystem access and form/URL elicitation. It does not enable native
subagent sessions, AIR async tasks, legacy subagent transcripts or steering.
Claude native resume remains disabled; forks use NeverWrite's persisted history.

The client consumes session titles while preserving explicit manual renames,
generic model/effort/mode options, compaction tool activity and usage Markdown.
NeverWrite does not advertise `clientCapabilities.session.compaction`, so
`0.81.0` retains the existing compaction tool-call presentation. The experimental
compaction updates and summary chunks, including upstream's interrupted-compaction
cleanup, remain outside the client integration.
Claude ACP `0.79.0` uses the canonical Bash and PowerShell tool-call title for
permission requests, preserving the exact command instead of a model-authored
description. NeverWrite's backend already forwards that ACP title and the UI
already renders it in the permission card, so no product-side change is needed.
NeverWrite does not advertise the AIR `recommendedValue` capability, so the
upstream metadata addition does not alter the selected configuration. NeverWrite
does not pass the removed `claudeCode.options.agent` value, so that `0.77.0`
breaking change does not affect its session creation flow.
NeverWrite does not advertise the `terminal_output_delta` extension. Claude ACP
`0.81.0` therefore keeps its existing terminal output fallback for NeverWrite;
the upstream delta preference does not change the client metadata contract.
NeverWrite also does not advertise `clientCapabilities.session.notices`. The
new experimental session notices therefore retain their transcript-message
fallback, preserving the existing chat presentation.
In `0.81.1`, informational notices add metadata while retaining their rendered
text, so the transcript fallback remains unchanged. The release also fixes
permission mode updates after plan approval, Write tool input aliases, usage
metadata, and provider/session handling. NeverWrite continues consuming the
same ACP notifications and does not advertise new client capabilities.
In `0.81.2`, resumed native subagents are announced when their next generation
starts. NeverWrite does not advertise native subagent sessions, so this does not
change its current UI. The release also resumes a clear-context plan approved
while a background task followup holds the turn open. NeverWrite's existing
permission flow can deliver the plan approval; the adapter handles continuation
without changing the client protocol.
In `0.83.0`, permission presentation metadata is restricted to AIR clients.
NeverWrite still receives the exact shell command in standard `toolCall.title`;
the contract test checks that field and the absence of AIR-only metadata.
In `0.85.1`, the adapter replies to session close without waiting for an interrupt
reply, reports unfinished foreground tools as failed turns, and restores
background task stops during replay. It also incorporates the SDK replay and
ultracode compatibility fixes from `0.85.0`. Draft ACP v2 remains opt-in via
`CLAUDE_AGENT_ACP_EXPERIMENTAL_V2`; NeverWrite continues using ACP v1.
In `0.86.0`, `/mcp` reports server status and supports reconnection in chat.
Cancellation removes cancelled queued prompts, and cancellation and session close
settle pending turns. Context-window probes avoid excessive token-count requests,
shell results report exit codes only when explicitly provided, and the main-thread
agent configuration option is restored. Permission requests from subagents count
as waiting on user input. The experimental ACP v2 Write replay fix remains outside
NeverWrite's current integration.
In `0.87.0`, prompts absorbed into a background-task notification cycle settle
normally instead of leaving the client running. Streamed tool calls abandoned
before execution close without a false session failure; tools that actually ran
and lack results retain the failure behavior. AIR async task routing, Monitor
filtering, structured task IDs and output-path handling are also corrected, but
NeverWrite continues without the AIR async task capability or native subagent
sessions. The runtime remains unmodified, with no local patches or SDK overrides.
In `0.88.0`, the adapter updates Claude Agent SDK and all eight native packages
to `0.3.293`. ACP SDK stays at `1.7.0`; NeverWrite continues using ACP v1 and
the published Sonnet model alias without enabling additional client capabilities.
In `0.89.0`, ACP SDK moves to `1.8.0`, and logout recreates live sessions when
it clears provider or gateway routing. Message forwarding yields to the event
loop under load, and repeated file diffs reuse a bounded cache. AIR custom
instructions and the session index are opt-in; NeverWrite sends no AIR custom
instructions metadata, does not negotiate the index and continues using its own
history. The experimental ACP v2 error, cancelled-tool and setup-command changes
remain outside its ACP v1 integration.
The `0.89.1` fixes for renamed-session subscriptions and session-list pagination
apply to that opt-in AIR index. Claude Agent SDK and all native packages remain
at `0.3.293`, with no local patches or SDK overrides.
In `0.90.0`, cancellation closes pending tool calls before settling the turn,
discards streamed output from abandoned prompts, and delivers Claude Code's
post-cancellation followups. The adapter also accepts session hooks without
discarding deployment model settings. Claude Agent SDK and all eight native
packages move to `0.3.296`. NeverWrite continues using ACP v1 without advertising
`clientCapabilities.subagents` or AIR extensions; upstream's new subagent session,
resume, replay and request-state behavior remains outside this integration.
The upstream native-fork fix does not change NeverWrite's persisted-history forks,
and the background terminal lifecycle fix applies only to clients that advertise
terminal rendering support. No new client capabilities, local patches or SDK
overrides are introduced.

In `0.91.0`, cancellation suppresses late tool requests, settles abandoned tool
calls and pending questions, and preserves output from background work that was
not stopped. Claude Agent SDK and all eight native packages move to `0.3.300`.
For Anthropic and Bedrock gateways configured through `providers/set`, the adapter
now discovers models before accepting the provider and limits the picker to
listed models. A 4xx listing response preserves the existing unfiltered catalog;
network failures, 5xx responses, malformed listings and the 10-second timeout
reject the provider change. NeverWrite already configures its provider before
creating a session and consumes ACP's returned model options. Native routing,
Vertex and gateways configured through `authenticate` retain their existing
catalog behavior. Child-session cancellation, subagent restoration, AIR worktree
metadata and draft ACP v2 changes remain outside the current client capabilities.
The runtime remains unmodified, with no local patches or SDK overrides.

In `0.92.0`, the adapter publishes predicted follow-up prompts through
`session_info_update._meta.promptSuggestions`. NeverWrite currently consumes only
the title from session info updates, so suggestions do not change its composer.
MCP server/tool metadata, subagent file-change reports and restored subagent
sessions remain outside the advertised AIR and native-subagent capabilities.
ACP SDK `1.9.0` and the draft v2 clarifications retain the ACP v1 integration.
In `0.93.0`, `/remote-control` becomes available when the SDK supports it; the
existing available-command bridge can forward it without a new UI. Its native
fork/session-list fix does not change NeverWrite's persisted-history forks.
In `0.94.0`, ACP SDK moves to `2.0.0`. Upstream switches to its `/unstable`
entrypoints while preserving the ACP v1 wire surface; this does not require a
Rust client migration or enable draft ACP v2. Claude Agent SDK and all eight
native packages move to `0.3.303`. Gateway model matching now accepts OpenRouter's
`anthropic/` prefix, dotted versions and variant suffixes, and skill resolution
uses the declared skill name instead of its directory name. The AIR history-replay
end event remains outside the current capabilities. The runtime remains
unmodified, with no local patches or SDK overrides.

In `0.95.0`, Claude Agent SDK and all eight native packages move to `0.3.309`,
and ACP SDK moves to `2.0.1`. The adapter now serves both ACP versions by default:
`CLAUDE_AGENT_ACP_PROTOCOL` accepts `auto`, `v1` or `v2` and replaces the old
`CLAUDE_AGENT_ACP_EXPERIMENTAL_V2` switch. NeverWrite still initializes with
protocol version 1; the runtime smoke verifies negotiation through the new router.
Session titles can arrive during the first turn, and NeverWrite continues to
preserve manual renames. Messages typed in other Remote Control clients are
forwarded as user-message chunks, and `/usage` can include recommendations.
Subagent plan-mode changes no longer change the main session's mode.
AIR background-subagent turn completion, session-index background activity,
linked subagent delegations and read-only child configuration remain outside
NeverWrite's advertised capabilities. The runtime remains unmodified, with no
local patches or SDK overrides.

In `0.99.1`, Claude Agent SDK and all eight native packages move to `0.3.312`,
and ACP SDK moves to `2.1.0`. The accumulated `0.96.0`–`0.99.1` changes add
thinking-display and ultracode configuration options, report MCP startup failures,
preserve the current model in configuration options, and retain usage-limit
errors after compaction. Cancelled background permission requests are denied,
plan approvals include their approval ID, and expired-login messages requesting
`/login` are classified as authentication-required. NeverWrite continues using
ACP v1 and the runtime-provided configuration options. Native subagent reporting,
AIR skill/session metadata, native forks into another directory and ACP v2
changes remain outside the current integration. No client capabilities, local
patches or SDK overrides are added.

In `0.104.1`, Claude Agent SDK and all eight native packages move to `0.3.322`,
and ACP SDK moves to `2.5.0`. This supersedes the update notices in
[#555](https://github.com/jsgrrchg/NeverWrite/issues/555),
[#556](https://github.com/jsgrrchg/NeverWrite/issues/556) and
[#557](https://github.com/jsgrrchg/NeverWrite/issues/557).
The accumulated changes preserve live settings during provider refreshes,
validate ACP requests more strictly, report session startup failures and early
rate limits, and put transcript notices in separate blockquote paragraphs.
New sessions default to Auto mode, and idle sessions can compact before the
prompt cache expires. NeverWrite continues negotiating ACP v1 through the
published entry point; the direct v2 agent, background work reporting and new
`auth/status` surface do not add client capabilities here. The upstream package
now exports only its public library and package manifest; runtime contracts
inspect the installed modules by file path and exercise the actual parser and
v1 tool reporter rather than removed test wrappers. The Goal UX issues
[#377](https://github.com/jsgrrchg/NeverWrite/issues/377) and
[#387](https://github.com/jsgrrchg/NeverWrite/issues/387) remain separate work.

The `0.104.1` → `0.106.0` update covers both stable releases in the
[upstream changelog](https://github.com/agentclientprotocol/claude-agent-acp/blob/v0.106.0/CHANGELOG.md):

- `0.105.0` adds `session/set_title` and `session/status` on ACP v1 and v2.
  These are optional requests; NeverWrite keeps its existing title/history flow.
- `0.106.0` adds `session/options` and initial `configOptions`, reports auth
  detail as the account description, respects inline client settings during idle
  compaction, and replays messages preceding each compaction. Its model selection
  also respects inline allowlists/overrides and managed settings. NeverWrite's
  existing `session/new` followed by configuration selection remains supported;
  it does not need to call the new optional methods or enable new capabilities.
  Native resume/load remains disabled, so the expanded replay does not replace
  NeverWrite's stored history. The standalone Bun executable stops loading a
  project's `.env` and `bunfig.toml`; NeverWrite ships the npm runtime with Node.

ACP SDK moves from `2.5.0` to `2.6.0`; Claude Agent SDK and all eight native
packages stay at `0.3.322`. No incompatible change was found for the existing ACP
v1 integration, and no UI changes, SDK overrides or runtime patches are needed.
The exact pin, isolated lockfile, published hashes and watcher test expectation
are updated together. Both update notices remain open as of 2026-11-12:
[#560](https://github.com/jsgrrchg/NeverWrite/issues/560) was already covered by
the prior `0.104.1` pin; this update also covers
[#561](https://github.com/jsgrrchg/NeverWrite/issues/561), requesting `0.106.0`.

Local validation of `0.106.0` on Linux x64 (Node `22.23.1`): preparation
succeeded; preparation/watcher/smoke-harness tests passed (9), published-runtime
contracts passed (6), and the real adapter/native CLI mock-provider smoke passed
Sonnet selection, Read followup and cancellation. AI/settings tests passed
(1,233), staging tests passed (33), native-backend tests passed (372),
`cargo build -p neverwrite-native-backend --locked`, `npx tsc -b` and
`npm run electron:ai-runtime:smoke` passed. The sidecar integration smoke uses
fixture ACP processes; the separate Claude smoke executes the published runtime.
Real-account login and final packaged-app/platform CI smokes were not run locally.

The `0.106.0` → `0.109.0` update covers the stable releases `0.107.0`,
`0.107.3`, `0.108.0`, `0.108.1` and `0.109.0` in the
[upstream changelog](https://github.com/agentclientprotocol/claude-agent-acp/blob/v0.109.0/CHANGELOG.md)
(the `preview` tags are not used):

- `0.107.x` reports the turn's rate limit in rate-limit failures, reports unknown
  subagent state at a conversation reset, resolves a model preference without a
  version to the newest listed row, passes a model id the picker does not list to
  Claude Code, and keeps Fast mode on when it is enabled after a model switch.
- `0.108.0` streams foreground Bash output, adds optional MCP-over-ACP support,
  fixes steered turns ending early on an autonomous result, and sends MCP servers
  to Claude Code over stdin instead of its command line. `0.108.1` rejects session
  setup for an incompatible model provider and closes server tool calls whose
  reply Claude Code gave up on.
- `0.109.0` announces session cursors and forks at a cursor on v2, inserts one
  message per `idempotencyKey` on v2 `session/prompt`, orders config options as
  model, effort, fast, ultracode, mode, agent, reports Fast mode in the `speed`
  category, adds `prompt_suggestions_update`, and sends a session's settings over
  stdin. NeverWrite classifies the Claude `fast` option by id, so the new category
  does not change its handling; the other additions are optional and capability
  gated, and are not enabled by the current client integration.

ACP SDK moves from `2.6.0` to `2.8.0` and Claude Agent SDK and all eight native
packages from `0.3.322` to `0.3.328`. The isolated lockfile only changes those
packages; every other production dependency keeps its version. No incompatible
change was found for the existing ACP v1 integration, and no UI changes, SDK
overrides or runtime patches are needed. The exact pin, isolated lockfile,
published hashes and watcher test expectation are updated together. This covers
the update notices [#564](https://github.com/jsgrrchg/NeverWrite/issues/564) to
[#568](https://github.com/jsgrrchg/NeverWrite/issues/568).

Local validation of `0.109.0` on Linux x64 (Node `22.23.1`): preparation
succeeded against the new baseline; preparation/watcher/smoke-harness tests passed
(9), published-runtime contracts passed (6), and the real adapter/native CLI
mock-provider smoke passed Sonnet selection, Read and cancellation. Real-account
login and final packaged-app/platform CI smokes were not run locally.

The `0.109.0` → `0.118.1` update covers every stable release from `0.109.1` to
`0.118.1` in the
[upstream changelog](https://github.com/agentclientprotocol/claude-agent-acp/blob/v0.118.1/CHANGELOG.md)
(the `preview` tags are not used). Changes that reach NeverWrite's ACP v1
integration:

- `0.109.1` shows readable titles for MCP tool calls and reports unusable Claude
  subscriptions as unauthenticated. `0.111.0` starts a session without the MCP
  servers that Claude Code refuses and writes error messages as plain text.
- `0.113.0` serves `/plugin` and starts Remote Control with the session when
  Claude Code asks for it.
- `0.114.0` refuses to start a session when Claude Code skipped an invalid
  settings file. `session/new` fails with an error that names the file and the
  reason. It also respects remote managed settings for model, effort and
  permission modes, and follows the permission mode Claude Code reports.
- `0.115.1` hides the Claude Code commands that do nothing over ACP.
- `0.117.0` asks the user about an action that Auto mode cannot check, honors
  `ANTHROPIC_MODEL` from `settings.env`, and keeps command output that contains a
  code fence inside its console block.
- `0.117.1` refuses `/clear`, removes the plan approval's clear-context option,
  and reports a 403 as a refused request instead of a sign-out. NeverWrite has no
  code that depends on `/clear` or on that option.
- `0.118.0` launches an npm-installed Claude Code from `claude.cmd` on Windows.
- `0.118.1` leaves no orphaned Claude Code process when session requests overlap,
  and sends a file's old text in the approval of a Write to clients without
  `diffPatch`, such as NeverWrite. That text is normalized to LF. The backend
  keeps the snapshot it already read from disk, so rejecting a change to a CRLF
  file still restores its original line endings.

`session/rewind`, `_session/read`, `_providers/models`, session cursors, the AIR
session index and the ACP v2 changes are optional or capability gated, and are not
enabled by the current client integration.

ACP SDK moves from `2.8.0` to `2.15.0` and Claude Agent SDK and all eight native
packages from `0.3.328` to `0.3.347`. Regenerating the isolated lockfile also moves
the Anthropic SDK peer from `1.12.0` to `1.23.0`, `@modelcontextprotocol/sdk` to
`1.32.3`, and nine other transitive dependencies within their declared ranges. No
incompatible change was found for the existing ACP v1 integration, and no UI
changes, SDK overrides or runtime patches are needed. This covers the update
notices [#572](https://github.com/jsgrrchg/NeverWrite/issues/572) to
[#576](https://github.com/jsgrrchg/NeverWrite/issues/576) and
[#578](https://github.com/jsgrrchg/NeverWrite/issues/578) to
[#584](https://github.com/jsgrrchg/NeverWrite/issues/584).

Local validation of `0.118.1` on Linux x64 (Node `22.23.1`): preparation
succeeded against the new baseline; preparation/watcher/smoke-harness tests passed
(9), published-runtime contracts passed (6), and the real adapter/native CLI
mock-provider smoke passed Sonnet selection, Read and cancellation. AI/settings
tests passed (1,233), script tests passed (85), native-backend tests passed (372),
and `npx tsc -b`, `cargo build -p neverwrite-native-backend --locked` and
`npm run electron:ai-runtime:smoke` passed. A separate local probe ran the same
Read, Write, Edit and Bash turn on `0.109.0` and `0.118.1`: the tool calls,
permission requests and final files matched, except for the old text now sent in
Write approvals. Another probe confirmed the `session/new` error for invalid
settings files. Real-account login and final packaged-app/platform CI smokes were
not run locally.

The `0.118.1` → `0.119.0` update covers a single stable release
([upstream changelog](https://github.com/agentclientprotocol/claude-agent-acp/blob/v0.119.0/CHANGELOG.md)):

- Text that Claude writes between tool calls can reach the adapter as a thinking
  block ("narration"). It now arrives as `agent_message_chunk`, so NeverWrite shows
  it as part of the reply instead of as thinking.
- To tell the two apart, the adapter holds every thinking block until it ends.
  Thinking therefore appears as one chunk instead of streaming, and the deltas of
  a block that is cut short are not sent. Reply text still streams.
- The `session/list` fixes and the disabled folder helper commands in
  `session/options` do not reach NeverWrite, which uses neither request.
- The adapter's manifest declares `minimumClaudeCodeVersion` (`2.1.327`), which its
  error for an outdated `CLAUDE_CODE_EXECUTABLE` now quotes. The bundled CLI is newer.

ACP SDK stays at `2.15.0`. Claude Agent SDK and all eight native packages move from
`0.3.347` to `0.3.353`. Regenerating the lockfile also moves the Anthropic SDK peer
to `1.24.0` and `ip-address` to `10.7.8`. No app code changes, SDK overrides or
runtime patches are needed. This covers the update notice
[#589](https://github.com/jsgrrchg/NeverWrite/issues/589).

Local validation of `0.119.0` on Linux x64 (Node `22.23.1`): preparation succeeded
against the new baseline; preparation/watcher/smoke-harness tests (9),
published-runtime contracts (6), AI/settings/script tests (1,318) and native-backend
tests (372) passed, as did the mock-provider smoke, `npx tsc -b`, the native backend
build and `npm run electron:ai-runtime:smoke`. A local probe of both published stream
mappers confirmed the thinking and narration changes above. Real-account login and
final packaged-app/platform CI smokes were not run locally.

The `0.119.0` → `0.119.2` update covers two stable releases
([upstream changelog](https://github.com/agentclientprotocol/claude-agent-acp/blob/v0.119.2/CHANGELOG.md)).

`0.119.1`:

- Claude Agent SDK `0.3.355` makes `claude-opus-5-6` and `claude-sonnet-5-6`
  available. The `opus` and `sonnet` aliases now resolve to them, so a chat that
  selects an alias changes model without any user action.
- The default row of the model selector names the model's version in its description
  (`Opus 5.6`).
- Session IDs that traverse paths or name `Object.prototype` are rejected or
  isolated. The `session/resume` serialization fix is for ACP v2, which NeverWrite
  does not use.

`0.119.2`:

- Thinking streams live again. The adapter holds a thinking block only while it can
  still be narration (250 ms) and then streams the rest. Narration is still sent as
  `agent_message_chunk`. Narration that arrives more slowly than that appears first
  as thinking and then again in the reply.
- A reply that Claude Code rewrites after streaming it, for example with a
  `MessageDisplay` hook, is sent once. The chat keeps the streamed text.
- The internal line that lists the tools a subagent used no longer appears above its
  report.
- The model and context-usage fixes for loaded or resumed sessions, the rewind fix
  and the model passed in the session options do not reach NeverWrite, which uses
  none of them for Claude. The background-command output needs the `terminal_output`
  capability and the background-launch fix needs native subagent sessions;
  NeverWrite advertises neither.

ACP SDK stays at `2.15.0`. Claude Agent SDK and all eight native packages move from
`0.3.353` to `0.3.355`. Regenerating the lockfile also moves the Anthropic SDK peer
to `1.25.0` and `hono` to `4.13.28`. No app code changes, SDK overrides or
runtime patches are needed. This covers the update notice
[#593](https://github.com/jsgrrchg/NeverWrite/issues/593).

Local validation of `0.119.2` on Linux x64 (Node `22.23.1`): preparation succeeded
against the new baseline; preparation/watcher/smoke-harness tests (9),
published-runtime contracts (6), the mock-provider smoke and
`npm run electron:ai-runtime:smoke` passed. The smoke now expects `sonnet` to be
Sonnet 5.6 (`claude-sonnet-5-6`). Temporary copies of it for `claude-opus-5-6` and
`claude-haiku-5-5` also passed selection, provider model ID, Read and cancellation.
Real-account login and packaged-app/platform CI smokes were not run locally.

The `0.119.2` → `0.120.1` update covers two upstream releases
([upstream changelog](https://github.com/agentclientprotocol/claude-agent-acp/blob/v0.120.1/CHANGELOG.md)).
`0.120.0` never reached npm; `0.120.1` is the first published version with its
changes. Those that reach NeverWrite:

- In `bypassPermissions` mode, an `rm` or `rmdir` that Claude Code calls dangerous,
  such as `rm -rf $DIR/build`, is denied without a permission request. The tool call
  fails and Claude gets the reason. The user can no longer approve the command in
  that mode; other modes and the user's own ask rules still ask.
- A `Monitor` call is titled with the command it watches, and `ScheduleWakeup`,
  `CronCreate` and `CronDelete` calls say what they schedule or delete. The live
  Monitor output needs the `terminal_output` capability, which NeverWrite does not
  advertise.
- A provider gateway without any compatible Claude model fails `session/new` with
  the code `-32012` instead of `-32603`, and the message is no longer prefixed with
  `Internal error:`. NeverWrite does not depend on the code.
- After a cancellation, a background subagent that Claude had resumed can ask for
  permissions and use its tools again.
- `usage_update` also carries `cumulativeUsage`. The backend ignores that field and
  keeps reading the context size and cost. The `token_usage` updates need a client
  capability that NeverWrite does not advertise.

Bypass mode is no longer restored when a session is reopened, but NeverWrite does not
use native resume, load or fork for Claude. Stopping a Monitor and the "Claude is
working" fix belong to the AIR async tasks, and the remaining fixes to ACP v2.

ACP SDK moves from `2.15.0` to `2.16.0`. Claude Agent SDK and all eight native
packages stay at `0.3.355`, and no other locked dependency changes. No app code
changes, SDK overrides or runtime patches are needed. This covers the update notices
[#598](https://github.com/jsgrrchg/NeverWrite/issues/598) and
[#600](https://github.com/jsgrrchg/NeverWrite/issues/600).

Local validation of `0.120.1` on Linux x64 (Node `22.23.1`): a clean preparation
succeeded against the new baseline; preparation/watcher/smoke-harness tests (9),
published-runtime contracts (6), native-backend tests (397), the mock-provider smoke
and `npm run electron:ai-runtime:smoke` passed. A local probe of both published tool
renderers confirmed the new titles. Real-account login and packaged-app/platform CI
smokes were not run locally.

The push-only authStatus, goal, AIR session-failure and JetBrains file-audit
extensions remain outside the current client integration. NeverWrite's own
filesystem/diff tracking remains authoritative for inline review and accept/reject.
Provider routing is applied before session creation, preserving upstream's
settings-tier enforcement against competing project/user routing settings.

Relevant existing validation includes `cargo test -p neverwrite-native-backend`,
desktop chat/history/settings/review tests, `npm run electron:ai-runtime:smoke`,
and the runtime-specific contracts above. A real-account login/provider check
is separate from the deterministic, credential-free packaged smoke.

## Rollback

Revert the distribution migration as one unit: dependency manifest/lockfile,
baseline, preparer, resolver, packaging, CI and snapshot deletion. Rebuild the
app from that revision. Never mix an adapter with another revision's SDK/native
packages. This migration introduces no persisted-data schema changes.
