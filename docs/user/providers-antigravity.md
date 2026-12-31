# Antigravity

<<<<<<< origin/main
T3 Code runs Google's official Antigravity ACP agent on your selected environment, with a T3-managed CLI installation and sign-in separate from your terminal or IDE, unless you [use your own Antigravity CLI](#manual-binary).
=======
Choose **Set up** on Welcome or enable **Settings → Providers → Antigravity**. Use `agy` 1.5.1+ on the host or install the managed runtime (allow 1.25 GiB free). Choose **Sign in** and complete browser sign-in. For a remote host paste Google's completion code or full URL into T3 Code. Use **Command** to pin an executable and update custom installations manually.
>>>>>>> upstream/main

## Sign-in methods

Choose **Sign-in method** in the Antigravity instance settings:

| Method                         | Credentials                                                             |
| ------------------------------ | ----------------------------------------------------------------------- |
| **Google account**             | Personal Google browser sign-in                                         |
| **Gemini Enterprise**          | Browser sign-in, GCP project, and GCP location                          |
| **Gemini API key**             | API key (no browser required)                                           |
| **Agent Platform / Vertex AI** | API key, or GCP project + location with Application Default Credentials |

API keys are stored outside `settings.json`, and ambient `GEMINI_API_KEY` / Google env vars do not override the instance's configured method.

<<<<<<< origin/main
### Manual binary

Install [Antigravity CLI](https://antigravity.google/docs/getting-started) and set **Binary path** to `agy` (to find it on `PATH`) or to a full path. Leave **Binary path** blank to use the managed runtime (or `PATH`).

When **Binary path** names your own `agy` of Antigravity CLI 1.5.1 or later:

- **Shared profile and login**: The instance has no private profile. The agent uses the CLI's own Google login, settings, and state folder (`~/.gemini/antigravity-cli`), so sign in with `agy` on the environment first. Every instance that uses it shares that login, and its sessions are stored with the CLI's own.
- **Tool permissions**: The CLI's tool-permission setting decides whether it asks before a tool call. When it asks, T3 Code answers by the thread's [permission mode](./permission-modes.md). When the CLI is set to always proceed, tools run without asking in every mode.
- **Generated text**: T3 Code does not use the CLI for titles, commit messages, or other generated text while `~/.gemini/config` holds hooks or MCP servers, because they would run in those helper sessions too. Select another model for generated text.

## Models, planning, and goals
=======
## Skills and attachments
>>>>>>> upstream/main

Project skills load from `.gemini/skills`, `.agents/skills` then `.agent/skills`. Global skills live in `~/.gemini/config/skills` or `~/.gemini/antigravity-cli/skills`. When `~/.gemini/config/mcp_config.json` lists servers, another available provider handles titles and commit messages.

Supported Gemini models take video directly. Audio requires a compatible runtime and up to 20 MiB per file. Images, documents and audio share 50 MiB per message. Other files pass by path.

For native `/goal`, **Stop** interrupts work. Tell Antigravity to drop the goal before starting another task.

## Multiple accounts and removal

Add a separate Antigravity instance in **Settings → Providers** for each Google account (runtimes are shared on disk).

| Action                              | Effect                                                                  |
| ----------------------------------- | ----------------------------------------------------------------------- |
| **Disable**                         | Stops sessions; keeps saved login and history.                          |
| **Sign out** (or `/logout` in chat) | Stops sessions and removes saved login; keeps history.                  |
| **Remove downloaded runtime**       | Deletes shared runtime after instances are disabled; keeps credentials. |

## Usage and troubleshooting

For **Usage → Limits** enable [usage access](./usage.md) with a Google sign-in and Antigravity 1.5.22+. Refresh provider status after updates. Check [account plans](https://antigravity.google/docs/plans) for subscription errors. If background commands outlive their threads on macOS or Linux, set `T3CODE_ANTIGRAVITY_SHARED_PROCESS=0` on the instance.
