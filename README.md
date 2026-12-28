# About this fork

This is a fork of T3 Code that integrates a few additional features, including:

- **Shell commands:** In full-access sessions on supported Linux hosts, Codex, Claude Code, and Antigravity can use T3’s `bash` tool. It waits up to 30 seconds for a result, then returns a job ID and log path if the command is still running. Set `wait: 0` to start in the background. The default time and memory limits apply to the whole command, including time in the background.
- **Antigravity setup:** Merge the `t3_shell` group from [hooks.json](fork/antigravity/hooks.json) into the top level of `~/.gemini/config/hooks.json` in your home folder. This covers instances that run your own `agy`, from **Binary path** or `PATH`; the `agy` that T3 Code downloads has a private profile without your hooks. Keep other groups. Start a new session. The hook blocks native `run_command` and `schedule` only while T3 Bash is active. Without it, native commands can bypass the host check and resource limits. For instances that need the terminal to reach MCP, set `T3CODE_BASH_EXCLUDED_INSTANCES` on the server to their comma-separated instance IDs.
- **Background jobs:** T3 keeps background commands running when you stop a turn. Agents can list and stop them with `t3_background_job_list` and `t3_background_job_stop`. Jobs survive server restarts on Linux with systemd user scopes. When a job finishes, T3 wakes the thread with its exit status and the last part of its output. A delegated task reports its result once, after the jobs it waits for finish.
- **Whiteboard:** A tldraw whiteboard that sits side-by-side with T3 Code, allowing users to interact with agents (or other users) by editing and pointing to the whiteboard. Both the user and the agents can conveniently write links that point to a rectangular region on the whiteboard. Agents can also draw Mermaid diagrams on it, such as flowcharts and statecharts.
  - When the whiteboard's config maps T3 Code's hostname to `"app"`, that hostname opens T3 Code itself, and the machine's shared whiteboard opens as a Whiteboard tab in its right panel (+ → Whiteboard), where you switch pages manually in the board's page menu. There and in the desktop app, the + menu hides Diff, Pull request, Linked items, and Device by default, the sidebar hides its Pull requests and Issues buttons by default, and the top-right bar hides its terminal drawer button by default. In Settings → Right panel, each device can show or hide + menu items and change their letters; the whiteboard's config sets a machine's defaults. Each device can choose its sidebar buttons, System monitor included, in Settings → General → Navigation entries, and show the terminal drawer button from Settings → General → Top bar.
- **Taskboard:** A read-only, machine-wide **Taskboard** tab in the right panel (+ → Taskboard, shortcut `A`) backed by [`anytask`](https://github.com/orbitingflea/anytask). The server reads the host CLI while the app is on screen and sends changes; the tab groups tasks by state (`Blocked`, `In progress`, `Todo`, and up to 10 recent `Done` items), previews status/ask on hover, expands task bodies on demand with clickable host file links, and supports selecting text inside expanded tasks to cite into chat. Sidebar thread rows also prefix bound threads with their rolled-up task status emoji (`🔔` blocked, `⏩` in progress, `✅` all done; omitted for todo or unbound threads).
- **Tree Chat (opt-in):** Set `T3CODE_TREE_CHAT_PANEL=1` on the server to enable a per-thread **Tree** tab in the right panel (+ → Tree, shortcut `G`) that renders branching discussions as a top-down auto-laid-out infinite 2D canvas sharing the thread's context window. Agents can add, edit, delete, react to, or inspect any card with `tree_chat_reply`, `tree_chat_edit`, `tree_chat_delete`, `tree_chat_react`, and `tree_chat_read` while keeping normal replies in the linear chat; users can reply to whole cards or quoted selections, edit cards in place, react with basic emoji (your 👀 reaction pins any card as unread and keeps it undimmed until removed), dim resolved cards, zoom smoothly with 100% reset controls, expand clamped cards in place on click, and track unseen agent replies with a read-only unread dot without moving the camera.
- **[Voice messages](docs/user/voice-input.md#send-a-recording):** Raw audio recording is on by default. Models that support audio receive the recording itself. With a server transcription provider, other models get the recording as text, and sent recordings show a transcript in the thread. On web and desktop, pressing `Esc` while recording keeps the unfinished recording in your draft, and **Undo** puts back a recording you removed.
- **[Server-model dictation](docs/user/voice-input.md#choose-where-audio-goes):** Dictation on web, desktop, and mobile can use the environment's **Voice transcription model**, which reads recent conversation context to get names and terms right.
- **[Hands-free live voice mode](docs/user/voice-input.md#talk-hands-free):** On web and desktop, use the voice mode menu beside the composer microphone (arrow button or right-click) to switch between **Voice input**, **Live voice** (text replies), and **Voice call** (spoken replies), with your last choice remembered. Starting a call opens a hands-free discussion bound to the current thread. The sliders button on a voice call's bar, also on the Nitro mobile app, changes the speech engine, voice, and speed mid-call. Speech detection runs locally in the browser (Silero VAD v5) with server-side pause detection (Smart Turn v3) and a 10-second silence fallback, sending turns automatically (using `steer` while the agent is busy) and keeping the call alive in a floating top bar when you switch threads or tabs. While you talk at length, the agent gets the first part early only when you pause briefly and keep going, and answers after you finish. Muting or hanging up sends buffered speech, pressing `Esc` mid-utterance moves unfinished speech into a composer draft attachment, and any non-editable text selected on the bound thread is attached as optional context.
- **Thread details quick open:** The top-right Thread Details card is visible inline by default, hides **Project scripts** by default (toggleable from the card menu and Settings), and includes a **Quick open** block (Whiteboard when available, Taskboard, Terminal) that opens or focuses those tabs in the right sidebar.
- **Quota pool source and Forecast tab:** Add a bearer-authenticated **Quota pool** usage source in Settings → Providers → Usage providers to display pooled Claude, Codex, and Antigravity account quotas, plans, reset countdowns, and optional reset-credit redemptions in the default **Limits** view, and switch to the separate **Forecast** tab on the Usage page, or to **Forecast** on the Nitro mobile app's Usage screen, to inspect recorded pool history, measured drain rates, projected sawtooth refill curves, and estimated depletion times across 5-hour and 7-day windows.
- **System monitor:** Open a read-only live host resource and process list modal from the sidebar footer on Linux hosts (requires environment maintain permission), with CPU, memory, and disk gauges, processes grouped by program or cgroup, a process tree from each row's menu, and Live / 30s / 5m decaying average modes. The Nitro mobile client shows the same monitor as a **System** tab. Its bottom bar starts with Chats, Usage, and System next to Settings; Settings → Navigation tabs brings back PRs and Issues or changes the order.
- **Better support for manually switching accounts mid-session:**
  - After hitting the usage limit of an account, the thread now retries after 2 minutes and 30 minutes in addition to the default retry behavior of T3 Code. This allows the thread to recover earlier if the user manually switches the account.
  - New Codex/Antigravity logins are picked up mid-session without a full restart.
- **Split the right panel in two:** drag a right-panel tab onto the left or right part of the panel's content and drop it to get two panes side by side, each with its own tabs, as with Windows Snap. Drag tabs between the panes, drag the line between them to resize (double-click resets it), and close or move away a pane's last tab to go back to one pane. The tab menu has Split right, Split left, Move to the other pane and Unsplit. New tabs open in the pane you last used. A narrow window shows all tabs in one strip and keeps the split for when there is room. A press anywhere on a tab now switches to it at once.
- **Drag the split divider to either edge:** in the side-by-side chat and right-panel view, drag the center divider past its left limit to collapse the chat column and show the right panel full width, or past its right limit to close the right panel. The panel previews the change before you release, keeps its width from before the drag, and restores from the top-right buttons or keyboard shortcuts.
- **Drag links into the right panel:** drag a file from the Files tree, or a link from a chat message, onto a right-panel pane to open it there. Supported chat links are file, pull request, issue, thread, `board://`, and web links. Drop the item on a tab strip to open it at that spot. Drop the item on the left or right third of a single pane to split the panel on that side when there is room. If the item is already open in the other pane, the drop moves its tab to where you dropped it. A dropped file keeps a standalone Files tab open beside it. A plain click on a file still replaces the Files tab. A full pull request or issue URL opens as a pull request or issue tab when a click opens that kind of tab. Other web links, and pull request or issue links that do not, drag whenever the preview browser is available. Dropping one opens it in the preview browser, even when a plain click opens it in your system browser. Without a preview browser, those links do not drag to the panel. Folder rows in the Files tree, short references like `#42`, commit links, and web image and video URLs do not drag to the panel. A chat file link drags whenever a click opens it in the panel. A dropped file link opens what its click opens, in the pane you chose. It can open a workspace folder or a workspace image or video file. Dragging a Files row to a message box still adds an `@mention`. In the desktop app on Mac and Windows, file links in chat still drag out as files instead of dropping on the panel.
- **Compact when idle for Claude threads:** a choice in Settings → Providers → Advanced → Compact idle threads. Besides compacting before the prompt cache expires, it compacts a large idle Claude thread (default 400K tokens or more) a set time (default 15 minutes) after the last message or answer from a user or a bot, so the compaction runs while no one waits for a reply. The token counts and the wait are set right under the choice.
- **Auto-compact for Antigravity threads:** listed Antigravity threads automatically compact right after a completed turn once context usage reaches 256,000 tokens (configurable from 100,000 to 1,000,000 tokens, or `0` to disable, under each Antigravity provider instance's **Auto-compact after** setting). Subagent, side-chat, and workflow-step threads are excluded.
- **Prune idle worker threads:** `t3 prune-worker-threads` deletes the messages, turn items, nodes, plans and runtime requests of idle worker threads. A worker thread is idle when it has no open run and, in the last 7 days, was not created, had no run requested or ended, and had no turn item or message updated. A worker thread is a subagent thread that an agent started. Subagent threads that a bot starts are workers too. Threads a person opens, bot threads themselves and a person's forks are never workers. An idle worker keeps its rows while recovery still needs the worker, or while a thread that keeps its own rows names the worker as parent or fork source. Pruned threads keep their thread row, runs, parent link and pull request links, so they still show up and open with no messages. The command runs only when you call it, so run it daily to keep worker transcripts from piling up. Other threads still grow the database. With `--dry-run`, the command only prints how many threads it would empty and how many rows it would delete. You can run the command while the server runs.
- **Prune idle top-level threads:** `t3 prune-threads` removes top-level threads (including archived threads and human-created forks) that have been idle for `--idle-days` (default 7), hiding them from the T3 UI, clearing their content tables, and reclaiming freed SQLite pages when incremental auto-vacuum is enabled. Threads with active runs, recovery work, guest shares, pending handoffs, active schedules (including paused bound schedules), active pull request watches, future snoozes, pending settle scripts, pins (unless `--include-pinned`), or active children or forks are preserved. When a T3 server is running, the command routes through the server so live UI clients update immediately; pass `--dry-run` to preview or `--require-live-server` to require a running server.
- **One way to start subagents in Claude and Codex threads:** T3 Code starts Claude and Codex sessions without the provider's own subagent tools: Claude's `Agent`, `Workflow`, `SendMessage` and `ListAgents`, and Codex's `spawn_agent` with its other collaboration tools. The agent starts every subagent, same provider and model included, with T3 Code's `delegate_task` tool, so each child is a T3 Code thread that you can open and follow.
- **Reflink worktrees on Linux:** Settings → Worktrees → Reflink worktrees (on by default) shares disk blocks across Linux worktrees on reflink-capable drives. When `git-worktree-add` is on `PATH`, T3 Code disables the built-in checkout cache, runs Git's normal checkout (including sparse worktrees), and schedules `git-worktree-add --dedupe-only` in the background after the worktree is claimed. When `git-worktree-add` is not installed, T3 Code falls back to cloning copy-on-write from a cache of recent full checkouts on the worktree location's drive, and drives that cannot clone (such as ext4) use Git's normal checkout.
- **Open server files by their path:** in a browser signed in to T3 Code at its own address, open `<T3 address>/<absolute path>` (such as `https://t3.example.com/home/ana/work/report.html`) to see that file read-only, for files under the server user's home folder and temp folder. A session needs the `filesystem:read` permission, and a signed-out browser gets a sign-in page. Text and code of any type show as plain text, and images, PDFs, audio and video show as themselves. A folder shows its `index.html`, or else a list of its files. Links ending in `:line` or `:line:col` open the file. Names that start with `.`, and T3 Code's own data folder, are not served. An HTML page runs in a sandboxed frame at the same address: its scripts run but cannot act as you in T3, and it loads files from its own folder and below for an hour, though its scripts cannot fetch them. A page directly in the home or temp folder loads no other files. An HTML page linked from another site, or any HTML page over plain HTTP, first shows an Open link.
- **HTML pages from disk block their own network calls:** an HTML file that the file viewer, "Open in browser" or a server file path shows from disk runs its own scripts and loads scripts, styles, fonts and images over HTTPS. It cannot use fetch, XHR, WebSocket, EventSource, beacons or form posts, its frames cannot load other addresses, and audio and video play only from its own files or inline data. A page that fetches its data while it runs needs that data inline. An allowed load can still carry data in its URL, so these limits do not make an untrusted page safe.
- **Folders on file links:** By default, file links in messages and Markdown previews show one folder before the file name, such as `docs/guide.md`. Settings → Appearance → File link folders lets you pick the file name alone or up to four folders. When you show folders, the prefix stops at the thread machine's home folder with `~/` or at filesystem root with `/`, as in `~/notes.md` and `/etc/hosts`. On Windows, when the prefix reaches a drive root, it shows the drive, such as `C:/`. A link to a file, written relative to the project without a leading `./`, shows only the folders it names, because it may open a matching file in another folder. Each browser and the desktop app keeps its own choice. If a browser or the desktop app already saved its settings, it keeps the saved value. The setting's reset button gives the new default. Different files with the same name in one message keep their folder hint after the name.
- **Verify file links before showing chips:** Before turning a detected file path in Markdown messages or Taskboard items into an openable file link chip, T3 Code checks whether the target exists on the connected environment (with workspace search fallback for relative paths). While checking or when missing, paths stay as plain text or inline code instead of flashing a broken link, and upgrade automatically when later workspace changes create the file. Disconnected or read-restricted environments keep standard link rendering.
- **Persisted file preview reading positions:** File previews (rendered Markdown, code, large logs, CSV/TSV tables, notebooks, `.ods` spreadsheets, and PDF.js previews) remember their reading position in browser storage across page reloads for 30 days.
- **Open in VS Code over SSH without Tailscale or LAN mDNS:** Servers can advertise an explicit SSH target with `T3CODE_REMOTE_OPEN_SSH_HOST` (`alias`, `host`, `host:port`, or `user@host:port`, plus optional `T3CODE_REMOTE_OPEN_SSH_USER` and `T3CODE_REMOTE_OPEN_SSH_PORT`), and each browser can set its own override in Settings → General → Open in editor (SSH) (or from the Open in editor menu). Non-default ports work without a local `~/.ssh/config` entry for VS Code, Cursor, VSCodium, Zed, and JetBrains Gateway. Run `fork/scripts/setup-vscode-remote-ssh.sh` on your local computer when you also want a managed `~/.ssh/config` alias (for keys or jump hosts) and the VS Code Remote - SSH extension.
- **Agents can use your own browser (early copy of upstream #53665):** Install the T3 Code extension in Chrome, Edge, Firefox, or another supported browser and pair it with an environment in Settings → Browser. While your browser is online, agents on that environment, including a remote server, can open tabs in it, take screenshots, and operate them with your signed-in sessions. Agents reach only the tabs they open or the tabs you hand to them, and you can take a tab back at any time. This copy yields to upstream's final version. See [the guide](docs/user/external-browser.md).
- **Fork client releases and in-app auto-update:** The `Fork Clients` workflow publishes Windows and Linux desktop (`nightly` channel), CLI archives for Linux x64 and Windows x64, and privately signed Android APK releases to your repository's GitHub Releases and updates `update-feed` pointers (`nightly.json` and `android.json`). Packaged Windows and Linux builds point their built-in updater at your fork repository, and both Android apps (`apps/mobile` and `apps/mobile-nitro`) check for updates in Settings → About and on launch, verify APK SHA-256 checksums, and install in place via Android's `PackageInstaller` (supporting silent updates on Android 12+ once the app is its own installer of record, with system confirmation fallback).
- Enabling math rendering by default.
- Other small fixes.

The following is the README from upstream.

<p align="center">
  <a href="https://t3.codes">
    <img src="./assets/prod/t3-black-web-icon-192x192.png" width="80" height="80" alt="T3 Code logo" />
  </a>
</p>

<h1 align="center">T3 Code</h1>

<p align="center">The open-source control plane for coding agents.</p>

<p align="center">
  <a href="https://t3.codes/download"><strong>Download</strong></a> ·
  <a href="https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824">iOS</a> ·
  <a href="https://play.google.com/store/apps/details?id=com.t3tools.t3code">Android</a> ·
  <a href="https://app.t3.codes">Web</a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="https://discord.gg/jn4EGJjrvv">Discord</a>
</p>

<p align="center">
  <a href="https://t3.codes">
    <img src="./.github/readme/hero.webp" width="100%" alt="T3 Code on desktop with a finished Claude thread, next to the phone app asking to approve a command from Codex" />
  </a>
</p>

T3 Code runs the coding agents on your machine and gives them one fast interface. Start a thread at your desk, then approve the next step from your phone.

It works with Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, GitHub Copilot, and any [ACP](./docs/user/providers-acp.md) agent. If an agent is set up on your computer, T3 Code can control it.

## What you get

- **Your subscriptions.** T3 Code does not resell tokens. It drives the agents you are already signed in to.
- **Every agent in one place.** Change models in the middle of a thread. Let Claude hand a task to Codex.
- **Desktop, web, and phone.** One server, and every client shows the same threads. There are apps for iOS and Android.
- **Remote ready.** Run agents on any machine. Connect over your local network, Tailscale, or [T3 Connect](./docs/user/remote-access.md).
- **Git built in.** Each thread can work in its own worktree. Review the diff, then commit, push, and open a pull request with one button.
- **Fast.** Performance is a feature here. We measure it, and we treat a dropped frame as a bug.
- **Open.** Source code is MIT licensed. If you don't like something, fork it under your own branding (see [Trademarks and forks](#trademarks-and-forks)).

## Install

### Desktop app

[Download T3 Code](https://t3.codes/download) for macOS, Windows, or Linux. You can also use a package manager:

| Platform       | Command                                                              |
| -------------- | -------------------------------------------------------------------- |
| macOS          | `brew install --cask t3-code`                                        |
| Windows        | `winget install T3Tools.T3Code` or `scoop install extras/t3code`     |
| Arch Linux     | `yay -S t3code-bin`                                                  |
| Nix            | `nix profile add github:NixOS/nixpkgs/nixos-unstable#t3code`         |
| Debian, Ubuntu | `.deb` from [Releases](https://github.com/pingdotgg/t3code/releases) |

If you haven't added the Extras bucket, run `scoop bucket add extras` before installing with Scoop.

### Command line

This installs the `t3` command. Run `t3` to start the server and open the web app.

```bash
curl -fsSL https://t3.codes/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://t3.codes/install.ps1 | iex
```

To try it once without an install, run `npx t3@latest`.

### Phone

Get the app from the [App Store](https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824) or [Google Play](https://play.google.com/store/apps/details?id=com.t3tools.t3code). Then follow [remote access](./docs/user/remote-access.md) to connect it to your computer.

### Sign in to an agent

T3 Code needs one agent that is installed and signed in. For example, install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`.

[Provider setup](./docs/user/install.md#providers) has the steps for each agent. [Install T3 Code](./docs/user/install.md) covers nightly builds, AppImage, WSL, and NixOS.

## "Wait, what are you selling me?"

Nothing. We built T3 Code because we wanted the best possible development experience with agents. We were inspired by existing solutions like the Codex desktop app, Conductor, Claude Desktop and Cursor Glass, but none met our bar.

We wanted something performant, remote-ready, and truly open. If we ever go the wrong direction, we want you to have everything you need to fork the source code and build the tool that you want, under your own name and branding.

## Documentation

- [Install and first run](./docs/user/install.md)
- [Remote access from a phone or another machine](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [FAQ](./docs/user/faq.md)

[All docs](./docs/README.md) has the full list.

## Contributing

We have limited review capacity. Small, focused fixes are the most likely to be merged. Features need an approved discussion first.

- Read [CONTRIBUTING.md](./CONTRIBUTING.md) before you report a bug or open a pull request.
- Put feature requests in [Ideas](https://github.com/pingdotgg/t3code/discussions/categories/ideas).
- Build from source with the [development runbook](./docs/operations/00_development.md#first-checkout). The [architecture overview](./docs/internals/01_architecture.md) explains how it works.
- Get help in [Discord](https://discord.gg/jn4EGJjrvv).

## License

The source code in this repository is licensed under the [MIT License](./LICENSE).

## Trademarks and forks

The MIT license applies **only to the source code**. It does not grant any rights to T3 Tools, Inc.'s trademarks, branding, or trade dress, including the **T3 Code** name, wordmark, logos, and application icons.

If you fork, redistribute, or build on T3 Code's source code:

- **Use your own branding.** Replace the T3 Code name, wordmark, logos, and application icons in any public fork, redistributed build, website, package, or app store listing.
- **Be explicitly clear that your project is unofficial.** Do not use the T3 Code name, wordmark, logo, or branding in your own projects without making it unmistakably clear that your project is unofficial and not affiliated with or endorsed by T3 Tools, Inc.

Using our name, wordmark, logo, or branding in a way that suggests official status or affiliation is trademark infringement and unlawful. **Any project indicating or implying that it is an official version of T3 Code when it is not will be pursued to the full extent of the law.**

See [TRADEMARK.md](./TRADEMARK.md) for the full trademark and branding policy.
