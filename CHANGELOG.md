# Changelog

All notable user-facing changes to NeverWrite will be documented in this file.

## Format

This changelog follows [Keep a Changelog](https://keepachangelog.com/).

Entries are grouped by release version under the following categories:

- **Added** — New features
- **Changed** — Changes to existing functionality
- **Fixed** — Bug fixes
- **Removed** — Removed features
- **Security** — Vulnerability fixes

## Versioning

NeverWrite uses [Semantic Versioning](https://semver.org/) with `0.x` releases
during the beta phase. The minor version increments with each release — there
is no upper limit before `1.0`. The `1.0` release signals a stable, public API
and UX commitment.

```
0.1 → 0.2 → ... → 0.47 → ... → 1.0
```

Patch versions (`0.x.1`, `0.x.2`) are reserved for hotfixes within a release.

## What belongs here

Only changes that matter to users who download and use NeverWrite. Internal
refactors, dependency updates, CI changes, and code cleanup do not belong here.

---

## [Unreleased]

## [0.8.18] - 2026-12-28

### Added

- Added an Antigravity preset under **Settings → AI Providers → Custom ACP runtimes** that prefills the local `agy acp` runtime configuration using your installed Antigravity CLI and its external sign-in. NeverWrite also finds the CLI in its default install location on Windows. Thanks to @mvanhorn.

### Changed

- Updated the bundled Claude ACP runtime to `0.120.1`. `Monitor` calls are now titled with the command they watch, and wake-up and scheduled task calls say what they schedule or delete.
- In Claude's bypass permissions mode, `rm` and `rmdir` commands that Claude Code considers dangerous are now denied without a permission request, so they can no longer be approved in that mode. Other modes and your own ask rules still ask.

### Fixed

- Fixed resumed Claude background subagents being unable to use tools or ask for permission after a cancellation.

## [0.8.17] - 2026-12-23

### Added

- Added Claude Opus 5.6 and Sonnet 5.6. The `opus` and `sonnet` aliases now resolve to these models, so chats that select an alias move to them automatically.
- Added Claude's `/plugin` command.
- Codex subagents now appear as nested conversations in the sidebar and in history. You can inspect their work and messages, open the parent chat, answer their permission requests, and stop an individual subagent when Codex allows it.

### Changed

- Switched the bundled Codex runtime to the upstream ACP adapter `2.16.1` with Codex CLI `0.178.0`. Existing histories, custom executable paths, sign-in choices, and local slash commands remain supported.
- Rejecting a Codex change is now unavailable when the original file content cannot be reliably reconstructed.
- Updated the bundled Claude ACP runtime to `0.119.2`. Text written between tool calls now appears as part of the reply, MCP tool calls have readable titles, and Claude commands that do nothing in NeverWrite are hidden.
- Claude now respects `ANTHROPIC_MODEL` from `settings.env` and remote managed settings, asks before actions that Auto mode cannot check, and starts Remote Control with the session when Claude Code requests it.
- Claude sessions no longer start when Claude Code skips an invalid settings file; the error names the file and explains the problem.

### Removed

- Removed direct messaging to Codex subagents. Send new instructions through the parent chat.
- Removed Claude's `/clear` command and the option to clear context when approving a plan.

### Fixed

- Fixed starting, resuming, signing in to, or stopping an AI agent holding back notes and other chats until it finished.
- Fixed chats getting stuck after a restart when the saved conversation was still being created or could not be recovered. NeverWrite now opens a new chat in its place, and keeps saved chats when history cannot be read in full. Thanks to @SomSamantray.
- Fixed Claude sessions failing to start because of an MCP server that Claude Code refuses.
- Fixed Claude sign-in reporting for unusable subscriptions and refused requests.
- Fixed launching an npm-installed Claude Code on Windows, orphaned Claude Code processes after overlapping session requests, and command output containing code blocks breaking out of its console block.

### Security

- Updated the CSV parser to prevent a crafted file from freezing the app.
- Updated DOMPurify and other bundled libraries to address published security advisories.

## [0.8.16] - 2026-11-20

### Changed

- Updated the bundled Codex runtime to `0.171.0`, with improved Windows command output and diagnostics handling. The bundled fallback model catalog now defaults to GPT-6.2 Sol and also lists GPT-6.2 Astra; available models continue to follow the authenticated account's catalog, and explicit model selections are preserved.
- Updated the bundled Claude ACP runtime to `0.109.0`, adding live streaming of foreground Bash output, and improving rate-limit reporting, model selection, and Fast mode persistence across model switches.

### Fixed

- Fixed Claude steered turns ending early on an autonomous result, and made session setup fail clearly for an incompatible model provider.

## [0.8.15] - 2026-11-12

### Changed

- Updated the bundled Codex runtime to `0.167.0`, with improvements to compaction estimates, authentication refresh, permission restoration, and reasoning-token accounting. The bundled fallback model catalog now also includes GPT-6.1 Terra; available models continue to follow the authenticated account's catalog.
- Updated the bundled Claude ACP runtime to `0.106.0`, adding thinking-display and ultracode configuration options, defaulting new sessions to Auto mode, and allowing idle sessions to compact before the prompt cache expires.

### Fixed

- Fixed concurrent Codex network approval requests overwriting one another or their command activity. Resolved or expired requests now close their matching permission controls and ignore late responses.
- Fixed Codex managed command checkpoints sharing their command's execution activity; each checkpoint now has its own approval activity and offers one-time approval, rejection, or cancellation.
- Prevented private Codex reviewer messages and cancellation events from appearing in the parent conversation or ending its prompt.
- Improved Codex command output handling and process cleanup on Unix and Windows, and fixed a runtime memory-alignment issue.
- Improved Claude expired-login detection, plan approvals, cancelled background permissions, and reporting of MCP startup failures, session startup failures, and early rate limits. Usage-limit errors now remain visible after compaction.
- Preserved Claude's current model and live settings during configuration and provider refreshes, and separated transcript notices into their own blockquote paragraphs.
- Fixed Claude idle compaction ignoring inline client settings, and made model selection respect inline model allowlists, overrides, and managed settings.

### Security

- Updated input validation in the bundled Pi runtime to address a Zod security advisory.

## [0.8.14] - 2026-10-25

### Added

- Added Claude's `/remote-control` command when supported by the runtime, with messages sent from other Remote Control clients appearing in the conversation.

### Changed

- Updated the bundled Codex runtime to `0.164.0`; its fallback model catalog now defaults to GPT-6.1 Sol when no model is configured, while preserving explicit selections and the authenticated account's model catalog.
- Updated the bundled Claude ACP runtime to `0.95.0`, allowing session titles to arrive during the first turn while preserving manual renames, and adding recommendations to `/usage` when supplied by the runtime.
- Improved Claude model selection for custom Anthropic and Bedrock gateways by discovering their available models before accepting provider changes, with broader support for OpenRouter model names.

### Fixed

- Preserved generated-image attachment references when Codex conversations are restored, showing the attachment identity when a local preview is unavailable.
- Closed abandoned Codex MCP approval requests without leaving pending permission controls or accepting late approval responses.
- Fixed Claude cancellation leaving abandoned tool calls or questions pending, suppressed late output and tool requests from cancelled prompts, and preserved output from background work that was not stopped.
- Fixed Claude skill resolution to use the skill's declared name instead of its directory name.
- Improved Codex command startup on Windows when process containment is unavailable and on macOS when many file descriptors are open.

### Security

- Patched a stack-overflow vulnerability in the PDF text-extraction dependency used for vault indexing.

## [0.8.13] - 2026-10-09

### Added

- Added LaTeX math rendering inside Markdown Live Preview tables, supporting inline and display-style formulas, escaped pipes, surrounding bold and highlight formatting, and horizontal scrolling for wide expressions. Move the caret into a table to edit its Markdown source.

### Fixed

- Fixed PDF previews failing to load on Windows when file paths use extended-length prefixes, including local drive and network paths.

## [0.8.12] - 2026-10-08

### Added

- Added LaTeX math rendering to Markdown Live Preview with bundled, offline KaTeX support for inline (`$...$`) and display (`$$...$$`) formulas. Formulas reveal their original Markdown for editing when selected, preserve surrounding Markdown styling, support horizontally scrolling wide expressions, and keep invalid formulas editable with an explanatory error.

### Fixed

- Improved PDF loading failures with clearer messages, expandable and copyable technical details, and renderer logging for diagnosis; PDFs outside the active vault now retain their specific error message.

## [0.8.11] - 2026-10-08

### Changed

- Updated the bundled Claude ACP runtime to `0.88.0`, adding Haiku 5.5 to the chat model selector and `/mcp` commands for checking and reconnecting MCP servers.

### Fixed

- Fixed restored Codex conversations silently switching to the default model; resumed chats now use their recorded model and reasoning effort when the model provider matches.
- Fixed Claude cancellation leaving queued prompts or pending turns active, and prevented background-task notifications and abandoned tool calls from leaving chats running or reporting false failures.

## [0.8.10] - 2026-10-03

### Changed

- Applied the chat composer's glass transparency styling consistently across menus and popovers, including spreadsheet and drawing menus, while respecting reduced-transparency preferences.
- Updated the bundled Claude ACP runtime to `0.85.1`, using its native Sonnet 5.5 support in place of the temporary compatibility workaround.

### Fixed

- Fixed Markdown outline navigation selecting heading text and opening the formatting toolbar; destination headings now receive a temporary highlight without selecting text.

## [0.8.9] - 2026-09-29

### Changed

- Updated the bundled Codex runtime to `0.159.0`, preserving saved conversations across runtime upgrades and rollbacks and supporting paginated conversation history.

### Fixed

- Fixed Codex model, reasoning effort, service tier, and permission selections reporting success before the runtime accepts them, and surfaced runtime abort errors as failed turns.

### Security

- Patched `brace-expansion` vulnerabilities in desktop dependencies.

## [0.8.8] - 2026-09-28

### Changed

- Updated the bundled Claude ACP runtime to `0.83.0` and added Claude Sonnet 5.5 to the model selector.
- Updated the bundled Codex runtime to `0.157.1`, preserving saved conversations and selected models across runtime upgrades and rollbacks.

## [0.8.7] - 2026-09-28

### Changed

- Improved the Markdown outline rail to highlight headings visible on screen, align its markers with the chat prompt rail, and show heading ancestry and level in a compact tree preview.

## [0.8.6] - 2026-09-27

### Added

- Added a right-side outline rail to Markdown Live Preview for navigating document headings.

### Changed

- Hid saved-chat reconnection status from the conversation transcript.
- Updated the desktop app to Electron `44.4.5`; desktop releases now require macOS 13 or later.

### Fixed

- Kept newly sent chat messages visible by reserving transcript space during submission.

### Security

- Updated vulnerable npm dependencies used by the desktop app.

## [0.8.5] - 2026-09-25

### Changed

- Refreshed the Agents sidebar with simpler, borderless conversation rows and clearer selection styling.
- Redesigned chat activity summaries with clearer tool icons, action labels, web addresses, and file targets; reduced the size of prompt previews in the activity rail.
- Updated the bundled Claude ACP runtime to `0.81.2`.

### Fixed

- Fixed selecting a conversation in the Agents sidebar when the chat pane is hidden.

## [0.8.4] - 2026-09-23

### Changed

- Updated the bundled Claude ACP runtime to `0.81.1`.

### Fixed

- Fixed Claude permission mode updates after plan approval and honored the setting that disables permission bypass.
- Fixed Claude file edits when the `Write` tool uses alternate path and content fields, and refreshed sessions when model options or configured skills change.
- Preserved usage and context information when quota is exhausted, and kept Claude sessions starting when managed-policy settings cannot be read.

## [0.8.3] - 2026-09-21

### Added

- Added Pi as a first-class AI provider through a bundled, reproducibly pinned `pi-acp` adapter. NeverWrite now discovers the separately installed Pi CLI, exposes its models and thinking levels, and supports attachments, permissions, terminal output, session continuation, queued prompts, and interactive user input while leaving provider configuration and credentials under Pi's control.

### Changed

- Replaced the desktop's file and folder artwork with the Symbols icon set, expanding recognition across languages, frameworks, configuration files, and common project directories while preserving theme-aware presentation and open-folder states.
- Updated the bundled Claude ACP runtime to `0.79.0`, including clearer shell permission prompts that show the exact Bash or PowerShell command being approved.
- Updated the bundled Codex runtime to `0.155.1`, preserving NeverWrite's conversation history, permissions, subagent activity and inline review integration.
- Updated Grok to use NeverWrite's shared ACP v1 integration for authentication, permissions, cancellation, and configuration. Model and mode selectors now follow the options advertised by the installed Grok CLI, falling back to its defaults when no selector is available while preserving saved-chat recovery.

## [0.8.2] - 2026-09-18

### Changed

- Updated the embedded Claude ACP runtime to `0.78.0` and switched its packaging to a pinned, reproducible npm dependency.

### Fixed

- Fixed slow AI chat startup by making saved conversations available before runtime checks finish and reducing unnecessary history scans.
- Fixed saved-chat recovery so unreadable or conflicting histories no longer hide healthy conversations, partial loads preserve existing chats and pins, and retryable storage errors can be retried from Settings.
- Fixed pasted images from application menus being ignored in the AI composer and added clearer feedback when an attachment can be retried.
- Fixed Markdown Live Preview sometimes appearing blank after switching tabs, while preserving the restored reading position and refreshing delayed preview decorations.

## [0.8.1] - 2026-09-12

### Fixed

- Fixed chat headers on macOS so they can once again be used to drag the application window while keeping conversation titles interactive.
- Fixed OpenCode chats failing to send after a model or runtime exposed different ACP options by reconciling stale saved effort and configuration choices with the current catalog.

## [0.8.0] - 2026-09-11

### Added

- Added a dedicated, resizable chat pane that can move to either side of the workspace, follow the Agents sidebar, or expand while preserving the editor panes.
- Added reversible chat archiving with an archived section, an undo action, and automatic reactivation when composing in an archived conversation.
- Added unread indicators for completed chat turns and keyboard navigation for cycling through sidebar conversations.

### Changed

- Reworked the Agents sidebar into a card-based conversation list with compact timestamps, clearer subagent hierarchy, and a dedicated archived section.
- Moved conversations out of editor tabs into the dedicated chat pane while preserving navigation, focus, search, and shortcuts across chat and editor surfaces.
- Simplified chat organization by removing sidebar chat folders and redundant chat header actions.

### Fixed

- Fixed chat ordering, pane splits, divider behavior, and header alignment across workspace surfaces and window restarts.

### Security

- Addressed dependency security alerts in the Desktop and Web Clipper build toolchains, including the Web Clipper browser-launch dependency path.

## [0.7.7] - 2026-09-06

### Added

- Added an advanced Codex model-ID selector for explicitly choosing account-gated or upstream-hidden models without forcing them into the normal model catalog.

### Changed

- Updated the embedded Codex runtime to `0.153.4`, making GPT-6 Astra visible and the default in the bundled fallback catalog while preserving account-provided catalogs and explicit model selections.
- Updated the embedded Claude ACP runtime to `0.75.1`, surfacing context compaction as tool activity and rendering Claude `/usage` results as structured Markdown.

## [0.7.6] - 2026-09-02

### Changed

- Updated the embedded Claude ACP runtime to `0.73.0`, adding Claude Fable 5.1 compatibility and runtime-generated chat titles while keeping native Claude steering, subagent sessions, and asynchronous task integration disabled in NeverWrite.

---

## [0.7.5] - 2026-08-31

### Fixed

- Fixed assistant message metadata appearing on the wrong message or more than once across tool turns, keeping timestamps and copy actions attached to the final assistant response for each turn.

### Security

- Stopped logging AI session identifiers when an ACP runtime transport disconnects.

---

## [0.7.4] - 2026-08-27

### Added

- Added the Automata theme with dedicated light and dark interface, editor syntax, and terminal palettes.
- Added a **Copy Path** action to note-tab context menus for copying the note path relative to the current vault.
- Added hover metadata to assistant messages, matching user messages with a timestamp and one-click copy action while keeping the transcript uncluttered when idle.
- Added a guarded **Restore access to AI chats** recovery action when cloud sync, a filesystem provider, a restore, or a storage reconnect replaces the vault folder identity without changing the logical vault.

### Changed

- Refreshed the default theme with a neutral monochrome accent, updated editor and Vim cursors to follow the active theme accent, and made chat stop and action controls adapt more reliably to light and dark palettes.
- Updated the embedded Claude ACP runtime to `0.70.0`, including changed-file auditing for more reliable AI change tracking and improved provider handling for loaded sessions.
- Updated the embedded Codex runtime to `0.150.0`, with explicit turn acknowledgements, expanded runtime approval and failure reporting, broader collaboration lifecycle support, and model-provided `max` and `ultra` reasoning efforts.

### Fixed

- Fixed AI chat history becoming inaccessible after cloud sync, File Provider rematerialization, restore operations, or storage reconnects replaced the vault root while preserving its path and contents.
- Fixed unavailable vaults remaining stuck in Recents by allowing their local registration, per-vault settings, snapshots, drafts, and device-local AI history to be removed even when the original folder no longer exists.
- Fixed restarted Codex conversations appearing to forget earlier messages when an orphaned runtime retained the thread writer lock and native resume fell back to a fresh runtime session.
- Fixed application shutdown leaving owned ACP runtime processes alive, preventing stale processes from retaining thread locks across restarts.
- Fixed declined or mistimed runtime submissions steering an active turn or leaving an ACP prompt pending instead of returning a clear failure.
- Fixed the AI composer drop target losing its visual highlight while files are dragged over it.
- Fixed low-contrast composer action and stop controls in dark themes.

## [0.7.3] - 2026-08-16

### Added

- Added per-vault interface font selection for app controls and navigation, with support for system, sans, mono, rounded, and accessibility-focused font families.
- Added configurable glass opacity for translucent interface surfaces, including the composer and menus.
- Added document status filtering to the file tree, including filters for each known status and documents without a status.
- Added a prompt history minimap to the chat transcript for quickly locating and navigating between prompts.

### Changed

- Refined chat glass surfaces across the composer, plan banner, menus, scroll controls, and other chat overlays, with clearer translucency, blur, borders, and spacing in compact and expanded layouts.
- Consolidated compact composer mode, reasoning, service-tier, and other configuration controls into a dedicated options menu to preserve space in narrow chat panes.
- Updated the embedded Claude ACP runtime to `0.68.0` and aligned its Claude Agent SDK dependencies with the upstream release.

### Fixed

- Fixed ACP mode and configuration synchronization after model changes so stale or unavailable selections are reconciled before a turn is sent.
- Fixed chat pane minimum-width handling and expanded composer rounded margins so the composer and surrounding glass surfaces retain consistent geometry.

### Security

- Patched the Nano ID zero-size generator vulnerability by updating the Excalidraw-pinned `nanoid` dependency to `3.3.18`.

## [0.7.2] - 2026-08-14

### Added

- Added canonical AI conversations with durable conversation identities and persisted provider bindings, allowing chat state, transcripts, and provider configuration to survive reloads, reconnects, and history migration.
- Added a unified ACP provider and model picker with provider-specific model catalogs, model-aware reasoning and service-tier controls, staged selections, and setup and availability feedback.
- Added Claude subscription authentication to AI provider setup.
- Added bidirectional placement for the Files and Agents sidebar views, with accessible context-menu and command-palette actions, persistent layout preferences, side-aware reveal and drag behavior, and adaptive right-sidebar sizing.

### Changed

- Updated the embedded Codex ACP runtime to `0.147.0`, including the `codex-acp` executable as the default Codex runtime and improved support for subagent lifecycle events.
- Changed ACP conversation routing to select the appropriate continuation strategy, including bounded transcript handoff when a runtime cannot continue a native session, while preserving canonical conversation and provider state across turns.
- Locked provider changes after a conversation begins and kept staged model and configuration choices scoped to the active conversation.
- Refined AI provider and model controls with anchored popovers, clearer model labels, and improved keyboard and focus behavior.

### Fixed

- Fixed restored and migrated AI sessions losing provider bindings, model or configuration selections, and canonical conversation identity.
- Fixed AI activity and change-review event handling across runtime upgrades, reconnects, persisted sessions, and subagent lifecycle changes.
- Fixed subagent activity being duplicated or attached to stale child sessions, and preserved authoritative activity timestamps across restored sessions.
- Fixed Claude subscription authentication status handling when OAuth sessions expire or status probes stall.

## [0.7.1] - 2026-08-09

### Fixed

- Fixed the translucent AI chat composer backdrop blur being omitted from packaged desktop builds, so release builds now match the frosted appearance shown during development.

## [0.7.0] - 2026-08-08

### Added

- Added customizable global keyboard shortcuts under Settings > Shortcuts, with shortcut recording, conflict-aware reassignment, per-action reset, and platform-specific preferences shared across vaults.
- Added a configurable AI chat content width under Settings > Appearance, covering messages, the composer, and related panels.

### Changed

- Refined AI chat presentation with translucent composer surfaces, clearer plan progress in expanded and collapsed states, and formatted code fences while responses are still streaming.
- Updated the embedded Claude ACP runtime to `0.66.0`, including visibility into active Claude permission scopes.

### Fixed

- Fixed ACP chats failing after idle runtime disconnects by automatically recovering the session, excluding unsent prompts from recovery context, and surfacing sanitized startup diagnostics when reconnection fails.
- Fixed chat scroll behavior so the jump-to-bottom control appears reliably and newly opened or previously unvisited chats start at the end of the transcript.
- Fixed long Markdown location breadcrumbs overflowing the editor header by compacting them while preserving the full path on hover.

### Security

- Patched dependency vulnerabilities affecting HTTP handling, URI parsing, HTML sanitization, YAML parsing, and Nano ID generation.

## [0.6.0] - 2026-07-29

### Added

- Added configurable custom ACP runtimes under Settings > AI Providers, with executable verification, isolated launch environments, capability-driven chat integration, and safe reconnection when a runtime definition changes.
- Added device-local AI chat history as the default for new vaults, plus a per-vault setting to move history and managed screenshot attachments between device and vault storage with transactional recovery controls.

### Changed

- Updated the embedded Claude ACP runtime to `0.63.0` and Claude Agent SDK to `0.3.220`.

### Fixed

- Fixed Claude tool activity attribution for progress heartbeats, Bash terminal metadata, and denied tool calls.

### Security

- Patched dependency vulnerabilities in the desktop updater, PostCSS, Nano ID, and QUIC protocol stack.

## [0.5.2] - 2026-07-24

### Added

- Added Google Vertex AI as a Claude provider, with configurable endpoint, project, region, and Google Application Default Credentials authentication.

### Changed

- Widened Markdown Live Preview code fences for more comfortable reading of long code lines.
- Updated the embedded Claude ACP runtime to `0.62.0`, including explicit provider routing and improved session configuration support.
- Updated SDK for Opus 5 support.

## [0.5.1] - 2026-07-22

### Added

- Added a per-vault **AI change review** setting that can disable review tracking, close review tabs, and accept and clear pending review state while keeping streamed chat diffs visible.
- Added contextual safety-policy guidance for Codex sessions using **Full Access** mode.

### Changed

- Unified the AI chat composer into a single contextual action that switches between Send, Queue, Stop, and transition states without shifting the composer layout.
- Polished Markdown Live Preview code fences with human-readable language labels, compact copy controls, and cleaner presentation for unlabeled and empty blocks.
- Updated the embedded Claude ACP runtime to `0.59.0` and the embedded Codex runtime to `0.144.6`, improving background subagent handling, tool attribution, result delivery, context usage reporting, and packaged code-mode compatibility.

### Fixed

- Fixed inline AI change review instability by updating the editor runtime and hardened review cleanup across vault switches, synchronized settings, and stale review tabs.
- Fixed definitive Codex command-policy blocks so failed tool activity exposes the reason instead of appearing as an unexplained failure.
- Fixed chat search highlights being dropped from packaged desktop styles.

### Security

- Patched known dependency vulnerabilities across the desktop app and web clipper, including denial-of-service, archive handling, and HTML sanitization advisories.

## [0.5.0] - 2026-07-12

### Added

- Added persistent folders to the Agents sidebar, including create, rename, collapse, delete, context-menu organization, and drag-and-drop assignment.
- Added drag-and-drop reordering for Agents sidebar folders, with folder layout and chat assignments stored separately for each vault.
- Added browser-like Back and Forward navigation between AI sessions in a reused chat tab, plus an explicit **Open in New Tab** action for dedicated views.
- Added provider-specific identity icons and refined parent/subagent hierarchy alignment in the Agents sidebar.
- Added a chronological tool-activity timeline to AI chats, with compact activity rails, live progress, clearer completed states, and a Chat setting to show activity expanded, collapsed, or hidden.
- Added in-chat change-review cards with file and Markdown previews, while preserving the existing review surfaces as the canonical place to accept, reject, and undo changes.
- Added navigable breadcrumbs for subagent activity so parent chats can open the relevant child session.
- Added the Codex code-mode companion to packaged desktop builds.

### Changed

- Changed ACP chat session ownership so the Agents sidebar retains live sessions while editor tabs and panes act as temporary views; closing an ACP chat tab no longer stops or deletes its agent. Claude Code terminal entries remain projections of their live terminal and close when that terminal closes.
- Refined AI chat activity, message, code-fence, inline-code, and vault-reference presentation for a clearer and more compact conversation view.
- Refined AI chat composer pickers, streamed plan presentation, queued-message and change-review controls, and the placement of pending messages relative to edited files.
- Refined sidebar filter controls across the app so they blend into their panels and provide clearer hover and focus feedback.
- Updated the embedded Claude ACP runtime to `0.58.1` and the embedded Codex runtime to `0.144.0`, including more accurate model state after resuming sessions and refreshed configuration options after selecting a model.

### Fixed

- Fixed session deletion and ID migration cleanup so workspace histories, physical tabs, pins, and folder assignments do not retain stale session references.
- Fixed Agents sidebar folders and chat assignments being lost or mismatched after restarting the app or restoring history-only chats.
- Fixed in-chat vault references so extensionless and nested note links resolve reliably, ambiguous basenames are not opened arbitrarily, and line targets are preserved.
- Fixed AI activity projection for duplicate, delayed, and out-of-order tool events so tool output and pending change diffs remain intact.
- Fixed root AI chats showing runtime-echoed, expanded prompts that could expose internal attachment context or local paths.
- Fixed subagent activity lifecycle handling so child status, messages, and wait groups remain accurate across handoffs and restored sessions.

## [0.4.5] - 2026-07-06

### Added

- Added OKF v0.1 document status support, including status indicators in the file tree, editor header status and type badges, trust banners for non-published documents, and a Settings toggle for file tree status dots.
- Added quick document status changes from the editor header, preserving existing frontmatter and recording the local user in `status_by` when available. Thanks to @spamsch
- Added `neverwrite://open` deep links for opening and revealing files inside the current vault, including optional line fragments such as `#L10` and `#L10-L20`. Thanks to @spamsch

### Changed

- Updated the embedded Claude ACP runtime to `0.56.0`.

## [0.4.4] - 2026-07-05

### Added

- Added Mermaid diagram previews for Markdown code fences and standalone Mermaid diagram files, including a source/preview toggle for diagram tabs.

### Fixed

- Fixed sticky folders in the file tree so nested directories stay aligned with their parent scope instead of sticking to the top of the entire tree.

## [0.4.3] - 2026-07-02

### Added

- Added a configurable default PDF zoom setting under Settings > Editor > PDF, including a new Fit width mode that opens PDFs scaled to the current viewport width.
- Added a Fit Width toggle to the PDF toolbar, with session-aware PDF tab state so fit-width mode is restored consistently across reopened tabs and history entries.

### Changed

- Changed the default PDF opening zoom from 100% to Fit width, making documents easier to read on larger screens by default. Thanks to @spamsch.
- Updated the embedded Claude ACP runtime to `0.55.0`.
- Polished the PDF toolbar with a simpler page counter, refined navigation controls, and a more compact layout in narrow panes.

### Fixed

- Fixed PDF fit-width behavior across resize, reopen, and alternate opening paths so the computed zoom remains stable and explicit zoom actions cleanly leave fit-width mode.
- Fixed Claude runtime model fallback coverage for the updated ACP runtime.

## [0.4.2] - 2026-07-01

### Added

- Added Claude Fast Mode support in chat controls, presented as a clear Off/Fast toggle while preserving the underlying ACP values.

### Changed

- Updated the embedded Claude ACP runtime to `0.54.1`, including Claude Sonnet 5 SDK support.

### Fixed

- Fixed Claude model availability when runtime model overrides are used.

## [0.4.1] - 2026-06-30

### Added

- Added RPM packages for Fedora and other RPM-based Linux distributions, including DNF repository metadata for release distribution.

### Changed

- Updated the embedded Claude ACP runtime to `0.53.0`.
- Improved Claude chat titles so automatic thread rename and title updates are consumed automatically, while runtime-provided title information is ignored after the user manually renames a thread.

### Fixed

- Fixed stacked tabs so their horizontal scroll position is preserved when switching between tabs and panes.
- Fixed dragging stacked tabs into the AI composer so stacked pane tabs behave consistently with regular workspace tabs.
- Fixed HTML preview links so external URLs open outside the app instead of navigating the preview window.

## [0.4.0] - 2026-06-26

### Added

- Added per-pane stacked tabs for editor panes, with an Obsidian-style sliding pane layout, persistent per-pane mode, horizontal spine rails, tab type icons, close buttons on every spine, and adaptive sizing for narrow panes.
- Added full drag-and-drop support for stacked tabs, including reordering within a stacked pane, moving stacked columns between panes, splitting them out, and preserving stacked mode when tabs are inserted, moved, or panes are merged.
- Added lazy mounting for stacked tab content so off-screen editor, PDF, CSV, file, chat, review, and history columns stay lightweight until they are revealed.
- Added hover previews for wikilinks, including previews for full notes, heading sections, unresolved notes, PDFs, images, and relative assets.
- Added a global "Note preview on hover" editor setting with a configurable hover delay, plus a keyboard shortcut for previewing the link at the caret.
- Added chat transcript search to active agent tabs and chat history, with Cmd/Ctrl+F support, CSS-highlighted matches, match counts, previous/next navigation, Unicode-safe matching, and pane-scoped highlights.
- Added a prompt outline menu for AI chats so long conversations can be navigated by user prompts.
- Added a visible rename button to the chat title bar, making the existing inline rename flow discoverable without relying on double-click.

### Changed

- Updated the embedded Claude ACP runtime to `0.51.0`.
- Updated the desktop runtime to Electron `42.4`.
- Improved AI user-input option buttons with a pressed state.

### Fixed

- Fixed a live preview crash that could corrupt editor layout or break mode switching after dragging a selection across rendered Markdown tables.
- Fixed chat search behavior while the composer is expanded, when Escape is pressed, and when matches span separate message blocks.
- Fixed wikilink hover preview flicker by prefetching note content before the tooltip opens and keeping the popover width stable.
- Fixed wikilink previews for relative assets.
- Fixed stacked tab scrolling so activating an already visible column no longer unexpectedly shifts neighboring columns.
- Fixed stacked tab hover styling so stacked columns no longer receive the normal tab-strip hover background.
- Hardened stacked tabs against narrow panes and overlay z-index conflicts.

### Security

- Updated Undici from `6.25.0` to `6.27.0`.

## [0.3.6] - 2026-06-19

### Added

- Added an Escape shortcut for stopping the focused agent, with shortcut settings coverage and safeguards so Escape still works correctly in dialogs, menus, and editable controls.

### Changed

- Updated the embedded Claude ACP runtime to `0.47.0`.
- Improved Claude ACP user-input prompts with option values, descriptions, previews, custom "Other" answers, and cleaner response handling.
- Delayed the floating selection toolbar until mouse selection finishes so it no longer appears while dragging across editor text.
- Hid the editor active-line highlight when the editor is not focused.

### Fixed

- Fixed drag-selection visibility in the editor.
- Fixed context-menu submenus so moving across the hover gap keeps nested menus open, including left-opening submenus.

### Removed

- Removed the Gemini ACP provider integration after upstream Gemini CLI subscription changes redirected users toward Antigravity, which does not expose ACP support for third-party apps.

### Security

- Updated DOMPurify dependency resolutions in the desktop app and Web Clipper.

## [0.3.5] - 2026-06-17

### Added

- Added native image attachments to the AI composer, including paste/drop support, provider-aware limits, validation feedback, ACP image prompt blocks for capable providers, timeline rendering, chat history/export persistence, and opening sent images in app tabs.
- Added a Settings toggle for editor active line highlighting.

### Changed

- Polished Markdown live preview footnotes so named references render as sequential superscript numbers with matching definition badges while keeping raw labels editable.
- Centered outline and footnote jump destinations in the editor and added a brief landing flash so navigation targets are easier to locate.
- Flattened pane header action buttons with a simpler divider treatment.

### Fixed

- Fixed live preview footnote navigation so clicking a footnote reference scrolls to off-screen definitions reliably without moving the caret unless the number itself is clicked.
- Fixed adjacent live preview footnote references so they keep a stable superscript baseline and remain legible when citations are abutting.
- Fixed live preview block refreshes after parser updates so embedded preview blocks stay in sync with Markdown edits.
- Fixed window dragging from the docked sidebar header band after sidebar collapse and expand transitions.
- Fixed queued AI image edits so pasted image attachments are not duplicated.

## [0.3.4] - 2026-06-16

### Added

- Added support for ACP form and URL elicitations so agents can request structured input, multi-select answers, skip/cancel decisions, and browser follow-up actions from the chat flow.
- Added mixed ACP runtime compatibility so Claude can use the newer ACP stack while Gemini and Grok continue to run through legacy ACP sessions.

### Changed

- Updated the embedded Claude ACP runtime to `0.44.0` and the vendored ACP bridge baseline to `0.16.0`.
- Improved Grok model controls by preventing incompatible in-session model switches and explaining when a new Grok chat is required.
- Reduced Gemini transcript noise by hiding topic-update activity from chat history.
- Documented mixed ACP runtime compatibility, Claude ACP packaging checks, and related troubleshooting guidance.

### Fixed

- Fixed Gemini legacy sessions inheriting the wrong API-key authentication type.
- Hardened ACP user-input and review-interaction handling so accept, decline, skip, cancel, retry, and multi-answer flows stay consistent.

### Security

- Updated desktop and Web Clipper dependency resolutions, including `vite`, `dompurify`, `form-data`, `js-yaml`, `tar`, and `tmp`.
- Patched desktop Babel tooling and Web Clipper build tooling dependencies.

## [0.3.3] - 2026-06-07

### Added

- Added a native Grok ACP provider, including automatic detection for the official Grok CLI install path.

### Changed

- Updated the embedded Claude ACP runtime to `0.42.0`.
- Removed the Claude Code max-turns setting now that Claude Code manages turn limits internally.
- Constrained the AI chat transcript, composer, and action panels to a shared readable width.
- Top-aligned newly streamed chat messages so incoming responses stay easier to scan.

### Fixed

- Fixed dropped Excalidraw files so they open as maps instead of plain files.
- Fixed AI chat links so raw URLs are clickable and external links open in the system browser.
- Fixed runtime message timeline ordering so user messages, errors, and subagent activity stay in the correct transcript order.
- Fixed hook dependency warnings in the AI review UI.
- Fixed APT release asset publishing for Debian packages.

## [0.3.2] - 2026-06-01

### Added

- Added opt-in Vim mode for the editor, including Settings controls, relative line numbers, a Vim status bar, and Vim command handling. Thanks to @Abdulkader-Safi.
- Added a terminal dictation overlay for composing terminal input before sending it. Thanks to @spamsch.
- Added Claude Code terminal sessions to the Agents sidebar, with live transcript-derived titles and previews plus focus and close actions. Thanks to @spamsch.
- Added screenshot retention controls for AI chat screenshots, including automatic cleanup for expired screenshots and a `Forever` option.

### Changed

- Reworked terminal output rendering so PTY output streams directly into xterm, improving reliability and responsiveness under heavy Claude Code output. Thanks to @spamsch.
- Updated the embedded Claude ACP runtime to `0.39.0`.
- Clarified recent feature documentation and settings scope docs, including which settings are global and which are vault-scoped.
- Changed Debian release publishing so updater feeds are published before APT validation.

### Fixed

- Fixed historical AI chat diff cards so older diffs remain inspectable after later file edits.
- Fixed Pending Changes edited-files tray overflow so large review lists remain usable.
- Fixed closed subagent sessions so closed child-agent conversations stay closed across store rebuilds and resume paths.
- Fixed primary-vault window session restoration when the stored vault value is narrowed to a path.
- Fixed Debian APT repository publication and validation for release assets hosted on GitHub Releases.

### Security

- Updated the Web Clipper workspace dependency metadata to address the transitive `tmp` advisory.

## [0.3.1] - 2026-05-28

### Changed

- Updated the embedded Claude Code runtime to `2.1.154`, including compatibility with the newer thinking-token telemetry event emitted by the Claude SDK.
- Changed APT repository publishing so Debian `.deb` binaries stay on GitHub Releases while signed APT metadata remains on GitHub Pages, keeping Linux installs pointed at release assets without publishing large package files to the Pages branch.
- Updated the desktop app's transitive `tmp` dependency to `0.2.6`.

### Fixed

- Fixed HTML preview tabs so iframe previews no longer swallow internal file-tree or agent-sidebar drag events, restoring reliable drag interactions across HTML previews.
- Fixed APT repository validation for Debian packages published through remote GitHub Release URLs.

## [0.3.0] - 2026-05-27

### Added

- Promoted Terminal to a first-class workspace feature, including terminal tabs, theme-aware ANSI palettes, Terminal settings, and Claude Code CLI integration as a built-in agent provider. Thanks to @spamsch.
- Added native OpenCode ACP provider support, including CLI auth, diagnostics, provider settings, runtime smoke coverage, and setup-state handling without storing OpenCode secrets in NeverWrite.
- Added file tree extension filtering for power users with mixed vaults, with a curated default file set and consistent filtering across the file tree, `@` mentions, New Tab, Quick Switcher, Search Files & Notes, and wikilink suggestions.
- Added support for dragging files from Finder into vault folders, including folder hover feedback, multiple-file drops, root drops, and existing-name deduplication. Thanks to @spamsch.
- Added keyboard shortcut hints to the empty workspace pane so Open File, Command Palette, New Agent, and New Terminal actions show their current platform shortcuts.
- Added an AI chat warning when a resumed session drops previously approved external directories because they are no longer accessible.
- Added Debian `.deb` release packages for amd64 and arm64 Linux installs, while keeping AppImage as the portable Linux package and updater target.
- Added signed APT repository publishing for Debian packages, including GitHub Pages metadata, package retention, signed `InRelease`/`Release.gpg` files, validation, and user install documentation.
- Added a repository security policy with private vulnerability reporting guidance.
- Added Settings links for GitHub issues, GitHub discussions, Buy Me a Coffee, and GitHub Sponsors.

### Changed

- Updated the embedded Claude ACP runtime to `0.37.0`, including first-class additional directory support so approved external roots persist across session create, load, resume, and fork paths.
- Updated the embedded Codex ACP runtime vendor to the `0.15` line and aligned the desktop/backend protocol dependency with `agent-client-protocol` `0.12.1`.
- Updated Mermaid to `11.15.0`, bringing newer diagram syntax and upstream rendering fixes.
- Clarified default agent preference behavior so explicit provider choices win over the current or last-used runtime, while Automatic keeps contextual selection.
- Clarified File Tree settings, renamed the old Developers section to File Tree, and removed the duplicate Line wrapping setting from that section.
- Polished Settings navigation around the main product workflows, moved Updates later, clarified that updates are checked automatically but installed manually, and added tactile press styling to Settings action buttons.
- Polished APT repository metadata with streamed hashing for large packages, Debian-specific checksum casing, and a `neverwrite-stable` repository codename.

### Fixed

- Fixed terminal rendering crashes and jank under heavy Claude Code output by batching PTY output, adding terminal write backpressure, enabling the WebGL renderer when available, and avoiding repeated cold-path terminal resets. Thanks to @spamsch.
- Fixed AI provider default selection so choosing Claude Code or another provider in Settings is not overwritten by a racing chat-store initialization.
- Fixed Claude/OpenCode structured diff handling so chat review snippets preserve the exact hunk shown to the review system, keep stable line numbers, survive history restore, and do not leak later edits into older cards.
- Fixed Pending Changes review tabs so wide/center mode and scroll position persist reliably when switching tabs or remounting the review view.
- Fixed file tree multi-selection cleanup so selected files and folders clear when focus moves back into an editor or workspace pane.
- Fixed fatal startup fallback rendering so exception text is displayed as text instead of being assigned through `innerHTML`.
- Fixed Web Clipper YAML frontmatter date detection so only explicit ISO-like dates and timestamps are quoted as YAML-implicit dates.

### Security

- Hardened Web Clipper public HTTP responses so internal exception details, stack traces, local paths, and arbitrary unknown values cannot be serialized back to the browser extension.
- Hardened Claude local command metadata stripping by replacing a broad regex with a deterministic scanner over known marker tags, avoiding a potential local denial-of-service pattern.
- Reduced release metadata workflow permissions to the minimum needed for validation.
- Patched vulnerable transitive dependencies across the desktop app, web clipper, and Rust backend, including `rustls-webpki`, `uuid`, `rand`, `brace-expansion`, and `ws`.

## [0.2.7] - 2026-05-19

### Added

- Added keyboard navigation for the file tree, including Next File and Previous File shortcuts (`Cmd/Ctrl+Shift+Down` and `Cmd/Ctrl+Shift+Up`) that can move through files inside collapsed folders.
- Added a New Terminal shortcut (`Cmd+R` on macOS, `Ctrl+R` on Windows/Linux), available from the app menu and shortcut settings.
- Added Fliege Mono as an editor font option.

### Changed

- Updated the embedded Claude ACP runtime to upstream `0.35.0`, including the `0.34.0` gateway and authorization compatibility updates.
- Polished app chrome and core controls with more tactile hover, press, focus, and open states across sidebar tabs, agent controls, settings controls, the vault switcher, tab close buttons, and the chat composer.
- Changed the expanded chat composer so it collapses after sending and keeps its action row stable during queued sends or stop actions.

### Fixed

- Fixed frontmatter property editing so values keep their intended spaces.
- Fixed live preview rendering around tables, inline markup boundaries, and empty list items so caret placement, marker alignment, and spacing remain stable while editing.
- Fixed YouTube embeds opened in theater mode so their video identity is recognized correctly.
- Fixed restored AI chat sessions so transcript hydration preserves usable conversation history.
- Fixed the agent sidebar drag lifecycle so thread dragging, previews, and cleanup behave consistently.

## [0.2.6] - 2026-05-15

### Added

- Added per-theme syntax highlighting for CodeMirror source mode, live preview markup, chat code blocks, and static diff/code rendering, with shared `--code-*` CSS variables so theme changes stay consistent across editor surfaces.
- Added a compact searchable Move to Folder destination picker for notes, PDFs, generic files, folders, and mixed selections from the file-tree context menu.
- Added pane-scoped tab context menu actions for `Close Others` and `Close Tabs to the Right`, including active-agent close confirmation and disabled states when the actions do not apply.

### Changed

- Updated Developer Mode settings copy to describe terminal tabs in the editor workspace instead of the old bottom terminal panel. Thanks to @mvanhorn.
- Added a README notice about Claude subscription usage in NeverWrite starting June 15, 2026.

### Fixed

- Fixed Move to Folder behavior so context menu moves and drag/drop moves share the same move executor and support notes, PDFs, generic files, folders, and mixed selections consistently.

## [0.2.5] - 2026-05-12

**Security note:** NeverWrite's repository was audited for the May 2026 **Mini Shai-Hulud** npm supply-chain attack and no exposure was found. The repo does not contain the known malware indicators, does not depend on the affected TanStack/Mistral/UiPath/Squawk package sets, and its own GitHub workflows do not use the risky `pull_request_target` plus trusted-publishing/OIDC pattern involved in the attack. **Cloning the repository and updating the app through this channel is safe**.

### Added

- Added Linux AppImage releases for x64 and ARM64, including Linux update feed support and AppImage updater integration. Thanks to @seifzellaban.
- Added Kilo API key setup in AI provider settings, with `KILO_API_KEY` detection, secure local persistence, logout cleanup, and setup-state validation alongside the existing Kilo CLI login flow.
- Added an in-app HTML viewer for vault `.html` and `.htm` files, including sandboxed script execution, relative asset loading, and restrictive network protections. You can now ask agents to create HTML documents or dashboards in your vault and preview them inside the app. Thanks to @spamsch.
- Added `.html` and `.htm` files to the default file tree so HTML documents appear without enabling the global all-files view. Thanks to @spamsch.

### Changed

- Updated the embedded Claude ACP runtime to upstream `0.33.1`, keeping the vendored Claude agent adapter aligned with current upstream behavior.
- Updated the embedded Codex agent runtime to `0.14.0`, keeping subagents, permissions, history replay, and change-review metadata compatible with NeverWrite.
- Polished Linux-specific desktop packaging behavior, window chrome, updater handling, and cross-platform shortcut behavior as part of the AppImage release path.

### Fixed

- Fixed chat Markdown rendering so slash-prefixed text is no longer converted into a clickable vault pill unless it resolves to a valid vault reference.
- Fixed dragging agent chats from the collapsed sidebar so the sidebar overlay stays active while the drag starts.
- Fixed inline file-review Accept and Reject buttons so decisions run on click release instead of immediately on press.
- Fixed review tabs for subagents so pending-change reviews show the subagent name instead of the generic runtime label.
- Fixed provider quota, rate-limit, and usage-limit failures so the chat shows a clear provider-limit message instead of treating the error like a setup or authentication failure.
- Fixed oversized saved AI session transcripts by compacting new saves and repairing previously inflated saved chats on load.
- Fixed vault scans, text-file reads, and watcher/upsert hashing for Markdown and text files that contain invalid UTF-8 bytes by decoding them lossily instead of failing the vault operation. Thanks to @kwojtaszek.
- Fixed Linux updater handling when a release feed is missing so the app can continue gracefully across Linux release variants.
- Fixed macOS single-architecture DMG post-processing so x64 and ARM64 release layouts are found correctly. Thanks to @spamsch.

### Security

- Secured persisted AI provider secrets for Codex/OpenAI, Claude/Anthropic, Gemini/Google, and newly added Kilo API keys through OS credential storage instead of storing secret values in runtime setup JSON.
- Added migration for legacy plaintext AI provider setup data, transactional setup/logout persistence, fail-closed behavior when secure storage is unavailable, and broader redaction for native backend secret logs.

## [0.2.4] - 2026-05-08

### Added

- Added file-tree context menu actions to add notes, folders, PDFs, and sidebar files directly to the current chat composer as context pills.
- Added "Add to New Chat" and "Add Selected to New Chat" actions from the file tree, opening a fresh agent chat with the currently selected/last active provider before attaching the chosen context.
- Added multi-selection-aware chat context actions for selected notes and sidebar files in the file tree.
- Added local app diagnostics logs for Electron main, renderer, and native backend events, with documented log locations and privacy notes.
- Added saved-chat crash recovery docs and recovery flow for AI conversations stored locally under each vault's `.neverwrite/sessions/` directory.
- Added native saved-session resume support for Codex when available, with a saved-transcript fallback path when direct runtime resume is unavailable or fails.

### Changed

- Changed file-tree path copy actions to consistently use "Copy Full Path" and copy absolute paths for notes, folders, PDFs, and sidebar files.

### Fixed

- Fixed external vault refresh handling so ambiguous external deletes, including folders that look like Markdown notes, refresh the vault structure instead of leaving the file tree stale.
- Fixed closing active AI agent tabs so NeverWrite asks for confirmation consistently, including Cmd/Ctrl+W and multi-tab close paths. Thanks to @wtasg for the first contribution!
- Fixed Codex saved chats so restored, detached, resumed, or crash-recovered sessions keep enough transcript context to continue without losing the prior conversation.
- Fixed Codex subagent breadcrumb `Open` actions so they continue working after restore or resume even when the live `sessionId` differs from the saved history or runtime session id.
- Fixed detached windows and tab reattachment for AI chats so related parent, child, and sibling subagent sessions transfer and hydrate together instead of losing the agent tree.
- Fixed file-tree chat context targeting so context menu actions and drops attach to the intended chat, including newly opened chats whose composer is still mounting.
- Fixed normal native backend shutdown so expected sidecar exits no longer appear as app errors.

### Security

- Hardened diagnostic log redaction for prompt, transcript, message, content, token, secret, authorization, and API key fields, including `apiKey`, `api_key`, `api-key`, and `x-api-key` variants.

## [0.2.3] - 2026-05-05

### Added

- Added a "release notes" button in Settings → Updates that opens the latest GitHub release in the user's browser.
- Added pane-native drag and drop for Agents sidebar threads: drag a chat or subagent from the sidebar onto a pane, tab strip, or pane edge to open it there, move the existing chat tab without duplicating it, or create a new split pane.
- Added a floating drag preview for Agents sidebar threads, including the thread title, runtime, and active/error state while dragging.

### Changed

- Changed file-tree drag behavior so dropping existing notes, PDFs, and files onto editor panes opens them as tabs instead of inserting embed markup into the active note.
- Changed file-tree and external file drops to use the same pane-native targeting as workspace tabs: drop on a pane center to open there, on a tab strip to choose the tab position, or on a pane edge to create a split. Drops over the AI composer still attach to the chat composer instead of opening editor panes.
- Polished the chat composer expand/collapse button: the diagonal arrows now point toward the natural corners (top-right / bottom-left when collapsed, inward when expanded) and the button gains a subtle hover highlight that matches the other composer controls.

### Fixed

- Fixed AI chat tabs restored from saved history so their `persisted:*` identifiers no longer leak into live runtime commands, preventing repeated "AI session not found" errors when switching between a Markdown note and an empty or saved chat in the same pane.
- Fixed workspace tab dragging so file-attachment drag events emitted by tabs no longer clear the pane split/drop preview.

## [0.2.2] - 2026-05-03

### Changed

- Updated the embedded Claude ACP runtime to the latest upstream `0.31.4` snapshot, keeping NeverWrite aligned with Claude Code `v2.1.123` and picking up upstream runtime dependency fixes.

### Security

- Updated the embedded Claude ACP runtime's vendored dependencies to include upstream Hono security fixes for JSX tag validation and chunked request body limits.

### Fixed

- Fixed Codex subagent threads so their sidebar `Working` state now follows the child agent's own turn lifecycle instead of relying on parent-thread breadcrumbs.
- Fixed subagent completion handling so child threads return to idle when their ACP turn completes, aborts, or shuts down, even when the parent thread is not actively open.
- Fixed stale Codex subagent turn completion events so an older completed turn can no longer mark a reactivated child agent as idle while it is already working on a newer turn.
- Fixed subagent reactivation so resumed or still-running child agents are no longer incorrectly marked idle by parent `interaction_end`, `resume_end`, or `waiting_end` breadcrumbs.
- Fixed subagent reactivation in the sidebar so live child sessions can return to `Working` from backend lifecycle updates while root sessions remain protected from stale streaming updates.
- Fixed multi-subagent waiting updates so a completed child no longer causes every sibling subagent under the same parent to stop showing as working.
- Fixed Codex ACP lifecycle projection by emitting structured turn lifecycle metadata and structured waiting-status metadata for subagents.

## [0.2.1] - 2026-05-02

### Added

- Added Web Clipper release artifacts to the `0.2.1` GitHub Release pipeline, including Chrome MV3 manual-install and Firefox MV3 testing/signing zips.
- Added working ChatGPT account sign-in for the Codex runtime through the ACP authentication flow, including backend logout support.
- Added Anthropic API key sign-in as an explicit Claude provider option.

### Changed

- Hardened Claude sign-in options so remote or no-browser environments use the appropriate terminal login method, while local environments keep Claude subscription, Anthropic Console, API key, and gateway choices.
- Hardened Gemini Google sign-in so the terminal launch explicitly maps the UI method to the Gemini CLI `oauth-personal` auth type instead of relying on ambiguous defaults.

### Fixed

- Fixed AI provider setup status so finding a runtime binary no longer incorrectly marks the provider as connected.
- Fixed terminal sign-in state so providers become connected only after the sign-in process exits successfully.
- Fixed AI sign-in terminals so refreshes no longer restart the active auth session or reopen duplicate browser tabs.
- Fixed AI sign-in terminals so they open focused and scrolled to the beginning of the auth prompt, allowing interactive choices such as Gemini Google sign-in to receive Enter correctly.
- Fixed AI provider setup recognition after restart by detecting persisted CLI account credentials for Codex, Claude, Gemini, and Kilo.
- Fixed AI provider logout so local auth state and Google Cloud environment settings are cleared consistently.
- Fixed Claude gateway setup so remote HTTP URLs are rejected by the backend, localhost HTTP remains allowed, and gateway-with-token setups stay labeled as gateway auth.
- Fixed Windows runtime lookup for CLI shims that depend on `PATHEXT`, such as `.cmd` and `.exe` launchers.
- Fixed Gemini startup on Windows so NeverWrite prefers the executable `.cmd` shim over npm's extensionless shim, avoiding `CreateProcessW` Win32 launch failures.
- Fixed Gemini Google sign-in hydration so NeverWrite marks the provider as connected as soon as the Gemini CLI reports successful authentication, instead of waiting for the login terminal process to exit.
- Fixed Gemini ACP sessions on Windows by stripping verbatim `\\?\` path prefixes before launching the Node-based CLI, avoiding `EISDIR: illegal operation on a directory, lstat 'C:'` failures.
- Fixed Gemini model and mode changes so NeverWrite uses Gemini's supported ACP `session/set_model` and `session/set_mode` requests instead of the unsupported `session/set_config_option` request.
- Fixed Codex subagent persistence so background subagent threads are saved when they are created or receive tool, status, plan, image, permission, or input events while their chat tab is closed, using the subagent's own vault path for delayed saves.
- Documented a Codex subagent edge case where models may try to combine a full-history fork with explicit child role, model, or reasoning-effort overrides; Codex rejects that combination and the parent may retry visibly with a non-forked launch.

## [0.2.0] - 2026-05-01

### Added

- Added GitHub Release downloads for the Web Clipper: a Chrome MV3 zip for manual install and a Firefox MV3 build artifact for testing/signing workflows.
- Added **Codex subagents as first-class** sidebar sessions, so running agents stay available even after their chat tabs are closed. Please welcome your copernicos and galileos!
- Added dedicated threads for each Codex subagent, **including independent review tabs and inline review for file changes made by each agent**.
- Added **parent chat breadcrumbs with inline actions for opening subagent threads**, plus persistent parent-child grouping across restarts.

### Changed

- Removed the redundant collapse-all control from the note outline so the panel starts directly with the document structure while preserving per-section collapsing.
- Aligned file-oriented search across Search Files & Notes, New Tab, `@` mentions, and `[[ ]]` wikilink suggestions so all-files mode treats Markdown notes as files first, ranking file name and path matches before note title matches while keeping title search as a fallback.
- Updated wikilink suggestions in all-files mode to display Markdown note file names consistently with the file extension setting, so notes can appear as `example.md` when extensions are enabled without changing the inserted wikilink target.
- Made the wikilink suggestion popup horizontally scrollable so long note names and vault paths can be inspected without widening the popup.

### Fixed

- Fixed a mismatch where the file-oriented search notice promised file-name-first behavior, but Search Files & Notes and New Tab still used older title/path scoring.
- Fixed `@` mention suggestions in all-files mode so note titles remain searchable as a fallback after file name and path matches.

## [0.1.2] - 2026-04-30

### Fixed

- Fixed macOS DMG release validation so GitHub-built desktop release artifacts are staged and checked correctly.
- Fixed opening and using vaults on Windows rclone/WinFsp mounted drives that do not support path canonicalization, without compromising security layer.
- Fixed the drag preview disappearing when dragging items from an expanded sidebar onto editor panes or the chat composer.
- Fixed sticky folder headers in the file tree so they read as a distinct frosted plate, with the same visible blur treatment in both the docked sidebar and the Arc-style peek overlay.
- Fixed detached windows so agent conversations, review tabs, and terminal tabs keep their state when opened, moved, or reattached across windows.

## [0.1.1]

### Fixed

- Fixed the GitHub-built desktop app packaging so the bundled Claude ACP runtime includes its production dependencies.
- Prevented a failed AI runtime startup from blocking provider settings, note loading, and other backend requests indefinitely.
- Improved AI provider settings so providers show as checking while runtime inventory is loading instead of incorrectly offering installs.

## [0.1.0]

- First release. For full changelog, the commit history is available, from the first line of code to the last. 
