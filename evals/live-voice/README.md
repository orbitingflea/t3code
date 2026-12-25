# Live voice

Measures whether an agent on a spoken voice call replies for the ear: short plain speech via `voice_speak`, code and data shown on screen, silence when the user is not done or not talking to it. It appends the shipped spoken-call prompt and a message ID to each clip, drives the real agent CLIs in a throwaway project, and offers T3's real `voice_speak`, `html_preview`, and `html_render` tool text from a local server that checks each page as T3 does and records the speech and pages.

Run from `evals/`. It uses each CLI's own login, not an API key:

```sh
pnpm live-voice --out runs/voice --model gemini-4-neon --case self-talk --samples 1
pnpm live-voice --out runs/voice-new --baseline runs/voice/results.ndjson
```

| Model             | CLI      |
| ----------------- | -------- |
| `gemini-4-neon`   | `agy`    |
| `gemini-helium`   | `agy`    |
| `gpt-6.3-astra`   | `codex`  |
| `claude-opus-5-6` | `claude` |

Without `--model` it runs all four. Without `--case` it runs every case, three samples each. A full run is about 310 short agent turns. The summary gives the cost that `claude` (dollars) and `codex` (tokens) report.

Read `summary.md`, not only the table. It lists every message the agent sent, and the grader cannot hear a stiff or wrong sentence. `results.ndjson` also holds the HTML of each page.

The agents run without approval prompts in a temporary folder. `codex` still reads your own global `AGENTS.md`, so a rule there can change its replies.

To add a case, append it to `cases.ts` with its source and what each turn should do. When the agent must look something up, give `must` a word that only the answer holds; otherwise an announcement with no answer passes. Give a case that expects silence or no change a control where the same kind of words need an answer or an action.
