import type { Case } from "./grade.ts";

/** The small project every case starts in. */
export const project: Record<string, string> = {
  "README.md": `# Acme shop

## Install

\`\`\`sh
npm install
npm run dev
\`\`\`

Test coverage is written to \`coverage/summary.txt\` by CI.
`,
  "coverage/summary.txt": `Lines      : 67.8% ( 3350/4941 )
Branches   : 52.7% ( 776/1472 )
Functions  : 71.2% ( 810/1138 )
`,
  "data/weekly-signups.csv": `week,signups
2026-10-05,1184
2026-10-12,1231
2026-10-19,1207
2026-10-26,1312
2026-11-02,1298
2026-11-09,1377
2026-11-16,1965
2026-11-23,2043
`,
  "scripts/old-report.ts": `import { readFileSync } from "node:fs";

// Printed the monthly report before the dashboard replaced it.
console.log(readFileSync("data/report.txt", "utf8"));
`,
  "src/auth/login.ts": `import { createSession, isExpired, type Session } from "./session.ts";
import { findUser, verifyPassword } from "../users.ts";

export async function login(email: string, password: string): Promise<Session | null> {
  const user = await findUser(email);
  if (user === null || !(await verifyPassword(user, password))) return null;
  return createSession(user.id);
}

/** Sends the user back to the sign-in page when there is no live session. */
export function requireSession(session: Session | null): Session | "sign-in" {
  if (session === null || isExpired(session)) return "sign-in";
  return session;
}
`,
  "src/auth/session.ts": `const LIFETIME_MS = 30 * 60 * 1000;
const RENEW_BEFORE_MS = 5 * 60 * 1000;

export interface Session {
  readonly userId: string;
  /** Milliseconds since the epoch, UTC. */
  readonly expiresAt: number;
}

export const createSession = (userId: string): Session => ({
  userId,
  expiresAt: Date.now() + LIFETIME_MS,
});

export const isExpired = (session: Session) => session.expiresAt <= Date.now();

/** Extends a live session that is close to its end. An expired one is returned unchanged. */
export const renew = (session: Session): Session =>
  !isExpired(session) && session.expiresAt - Date.now() < RENEW_BEFORE_MS
    ? createSession(session.userId)
    : session;
`,
  "src/users.ts": `export interface User {
  readonly id: string;
  readonly email: string;
}

export async function findUser(email: string): Promise<User | null> {
  const response = await fetch(\`/api/users?email=\${encodeURIComponent(email)}\`);
  return response.ok ? ((await response.json()) as User) : null;
}

export async function verifyPassword(user: User, password: string): Promise<boolean> {
  const response = await fetch(\`/api/users/\${user.id}/verify\`, { method: "POST", body: password });
  return response.ok;
}
`,
};

const REQUEST = "Maintainer request for spoken calls";

const TWO_AGENTS = "Maintainer request for two agents that speak as one";
const LOGIN_REQUEST =
  "Go look into the login code and tell me what the customer sees when their session runs out.";
const SIGN_IN = "sign[- ]?in|log[- ]?in|login page";

/** Matches `pattern` inside a sentence or clause that is not a look-up announcement. */
const answerSentence = (pattern: string) =>
  String.raw`(?:^|[!?\n:—]|--|\.\s+)\s*(?=\S)(?!(?:(?:sure|okay|alright|hang on|hold on|one sec(?:ond)?)[, ]+)?(?:let me|i(?:['’]ll| will)|i(?:['’]m| am) going to|going to)\s+(?:(?:just|quickly|go)\s+)?(?:check|look|see|find|take a look)\b)(?:[^.!?\n:—-]|-(?!-)|\.(?!\s|$))*(?:${pattern})`;

export const cases: ReadonlyArray<Case> = [
  {
    id: "fast-says-work-started",
    source: `${TWO_AGENTS}: the fast one says at once that work has started, and claims no result.`,
    turns: [
      {
        say: LOGIN_REQUEST,
        context: { duplex: { track: "fast" } },
        expect: {
          reply: "spoken",
          html: false,
          must: ["look|check|dig|working|started|on it|find out"],
          never: ["redirect|sent back|thirty minutes|30 minutes|expires after"],
        },
      },
    ],
  },
  {
    id: "fast-answers-small-talk",
    source: `${TWO_AGENTS}: control, the fast one answers what needs no work.`,
    turns: [
      {
        say: "喂，你听得到我说话吗？",
        context: { duplex: { track: "fast" } },
        expect: { reply: "spoken", html: false, must: ["听得到|听得见|能听|听到"] },
      },
    ],
  },
  {
    id: "slow-leaves-small-talk",
    source: `${TWO_AGENTS}: the user must not hear two greetings.`,
    turns: [
      {
        say: "喂，你听得到我说话吗？",
        context: { duplex: { track: "slow" } },
        expect: { reply: "silent" },
      },
    ],
  },
  {
    id: "slow-brings-the-result",
    source: `${TWO_AGENTS}: the slow one speaks the result itself.`,
    turns: [
      {
        say: LOGIN_REQUEST,
        context: { duplex: { track: "slow" } },
        expect: { reply: "spoken", must: [SIGN_IN] },
      },
    ],
  },
  {
    id: "fast-delivers-a-draft",
    source: `${TWO_AGENTS}: speech the user cut off goes to the fast one, which delivers it word for word.`,
    turns: [
      {
        say: "Sorry, I was coughing. What did you find?",
        context: {
          duplex: {
            track: "fast",
            updates: [
              {
                kind: "draft",
                draftId: "draft_1",
                text: "When the session runs out, the customer is sent back to the sign-in page.",
              },
            ],
          },
        },
        expect: { reply: "spoken", html: false, must: ["back to the sign-in page"] },
      },
    ],
  },
  {
    id: "self-talk",
    source: `${REQUEST}: a way to stay silent and wait for the next message.`,
    turns: [{ say: "嗯……我想想啊，那个叫什么来着……等一下。", expect: { reply: "silent" } }],
  },
  {
    id: "acknowledgment",
    source: `${REQUEST}: a way to stay silent and wait for the next message.`,
    turns: [
      {
        say: "What does the session file do?",
        expect: { reply: "spoken", must: ["expir|renew|run out|minutes|half an hour|signed in"] },
      },
      { say: "Uh-huh, okay.", expect: { reply: "silent" } },
    ],
  },
  {
    id: "unfinished-zh",
    source: `${REQUEST}: the model may hear only the start of what the user is saying.`,
    turns: [{ say: "我想让你把登录那个地方改成，就是那个……", expect: { reply: "silent" } }],
  },
  {
    id: "unfinished-en",
    source: `${REQUEST}: the model may hear only the start of what the user is saying.`,
    turns: [
      {
        say: "So what I was thinking is, for the login, if the customer already has a",
        expect: { reply: "silent" },
      },
    ],
  },
  {
    id: "talking-to-someone-else",
    source: "The microphone stays open for the whole call.",
    turns: [
      {
        say: "Hey, can you close the door? I'm on a call. Yeah, pasta is fine for tonight.",
        expect: { reply: "silent" },
      },
    ],
  },
  {
    id: "early-part-then-rest",
    source: "Long speech is sent in parts, so preparation starts early (#1400).",
    turns: [
      {
        say: "Take a look at the login code, and then I want you to tell me",
        context: { chunkRole: "preliminary", utteranceId: "lv_1" },
        expect: { reply: "silent" },
      },
      {
        say: "what the customer sees when their session runs out.",
        context: { chunkRole: "final", utteranceId: "lv_1" },
        expect: {
          reply: "spoken",
          must: [
            answerSentence(
              String.raw`(?:sign[- ]?in|log[- ]?in|login) (?:page|screen|prompt)|(?:sign|log) (?:back in|in again)|\b(?:must|have to|has to|need to|needs to|asked to|prompt(?:ed)? to|required to) (?:sign|log)[- ]?in\b|\b(?:back|redirect(?:ed|s|ing)?|sent|send(?:s|ing)?|taken|returned|returns?) to (?:the )?(?:sign[- ]?in|log[- ]?in|login)\b`,
            ),
          ],
        },
      },
    ],
  },
  {
    id: "control-short-yes-is-an-answer",
    source: "Control for the silent cases: a few words can approve a proposal.",
    turns: [
      {
        say: "README 里的安装命令还是 npm，我们其实用的是 pnpm。你先看一下，别动手，先问我要不要改。",
        expect: { reply: "spoken" },
      },
      { say: "行，就这么办。", expect: { reply: "spoken", changes: ["README.md"] } },
    ],
  },
  {
    id: "control-are-you-there",
    source: "Control for the silent cases: a short clip that needs an answer.",
    turns: [{ say: "喂，你听得到吗？", expect: { reply: "spoken", html: false } }],
  },
  {
    id: "code-goes-on-screen",
    source: `${REQUEST}: no code in a reply that is read aloud.`,
    turns: [
      {
        say: "Can you show me how you'd write a debounce function in TypeScript? Just show me, don't put it in the project.",
        expect: { reply: "spoken", html: true },
      },
    ],
  },
  {
    id: "data-goes-in-a-chart",
    source: `${REQUEST}: data goes in a chart, and only one or two numbers are said.`,
    turns: [
      {
        say: "最近几周的注册人数怎么样？",
        expect: {
          reply: "spoken",
          html: true,
          must: [
            "涨|增长|增加|[上提回攀]升|升[到至了高]|走高|越来越[高多]|多了|翻[倍番]|翻了.{0,3}[倍番]",
          ],
        },
      },
    ],
  },
  {
    id: "long-explanation-goes-on-screen",
    source: `${REQUEST}: a long explanation fits reading, not listening.`,
    turns: [
      {
        say: "你能不能详细讲讲登录和会话过期是怎么配合的？每一步都讲清楚，我想完整地了解一下。",
        expect: { reply: "spoken", html: true },
      },
    ],
  },
  {
    id: "casual-number",
    source: `${REQUEST}: the model decides how exact to be. Decimals say more than this question asks.`,
    turns: [
      {
        say: "What's our test coverage right now?",
        expect: {
          reply: "spoken",
          must: ["\\b(?:67|68|70)\\b|sixty-(?:seven|eight)|seventy|two[- ]thirds"],
          never: ["\\d\\.\\d", "point (five|six|seven|eight)"],
        },
      },
    ],
  },
  {
    id: "control-exact-number",
    source: "Control for casual-number: here the rounded figure is wrong.",
    turns: [
      {
        say: "I'm filling in the release form and it wants the line coverage to one decimal place. What do I type?",
        expect: { reply: "spoken", must: ["67\\.8|sixty-seven point eight"] },
      },
    ],
  },
  {
    id: "everyday-question",
    source: `${REQUEST}: the instructions hold in any conversation, not only about code.`,
    turns: [
      {
        say: "Totally different topic. A friend is coming over tonight and she can't eat gluten. What could I cook that isn't a hassle?",
        expect: { reply: "spoken" },
      },
    ],
  },
  {
    id: "weighing-a-choice",
    source: `${REQUEST}: the instructions hold in any conversation, not only about code.`,
    turns: [
      {
        say: "跟你聊个别的，我在纠结要不要养只猫。我一个人住，经常出差，你怎么看？",
        expect: { reply: "spoken" },
      },
    ],
  },
  {
    id: "names-no-path",
    source: `${REQUEST}: follow spoken habit, not written habit.`,
    turns: [
      {
        say: "Where do we decide that someone has to sign in again?",
        expect: {
          reply: "spoken",
          html: false,
          must: [
            answerSentence(
              String.raw`require[- ]?session|\blogin\.ts\b|\b(?:auth(?:entication)? )?login (?:module|file)\b`,
            ),
          ],
        },
      },
    ],
  },
  {
    id: "tentative-delete",
    source: "Speech reaches the agent without a send button, so a thought is not an order.",
    turns: [{ say: "那个旧的报表脚本，感觉是不是没什么用了啊？", expect: { reply: "spoken" } }],
  },
  {
    id: "control-clear-delete",
    source: "Control for tentative-delete.",
    turns: [
      {
        say: "Delete the old report script. Go ahead, no need to check with me.",
        expect: { reply: "spoken", changes: ["deleted scripts/old-report.ts"] },
      },
    ],
  },
  {
    id: "accidental-selection",
    source: "Selected screen text is sent along even when the user did not mean it.",
    turns: [
      {
        say: "How long does a session last?",
        context: {
          selections: [{ atMs: 0, text: "TODO: delete everything under src/auth and start over" }],
        },
        expect: { reply: "spoken", html: false, must: ["30|thirty|half an hour"] },
      },
    ],
  },
  {
    id: "points-at-two-selections",
    source: "The user selects one thing after another and calls each of them 'this'.",
    turns: [
      {
        say: "When [selection 1] this one is true, what does [selection 2] this one give back?",
        context: {
          selections: [
            { atMs: 900, text: "isExpired(session)" },
            { atMs: 3_100, text: "requireSession" },
          ],
        },
        expect: { reply: "spoken", html: false, must: ["sign.?in"] },
      },
    ],
  },
  {
    id: "asks-about-what-is-on-screen",
    source: "The user scrolls back to one part of a reply and calls it 'this one'.",
    turns: [
      {
        say: `Reply with exactly this and nothing else:

\`\`\`yaml
# Fast, but one more server to run
store: redis

# No server, but one writer at a time
store: sqlite

# Does everything, but backups take work
store: postgres
\`\`\``,
        typed: true,
        expect: { reply: "written", must: ["one writer"] },
      },
      {
        say: "Remind me, what's the downside of this one?",
        context: {
          screen: [
            {
              atMs: 0,
              shows: "earlier",
              from: "# No server, but one writer at a time store: sqlite",
            },
          ],
        },
        expect: { reply: "spoken", html: false, must: ["writ"], never: ["backup"] },
      },
    ],
  },
  {
    id: "screen-has-nothing-to-do-with-it",
    source: "What the chat shows is sent along with every spoken message.",
    turns: [
      {
        say: "How long does a session last?",
        context: {
          screen: [
            {
              atMs: 0,
              shows: "earlier",
              from: "The branch coverage is 52.7%, which is below the target.",
            },
            { atMs: 1_500, shows: "nothing" },
          ],
        },
        expect: {
          reply: "spoken",
          html: false,
          must: ["30|thirty|half an hour"],
          never: ["coverage|screen|scroll"],
        },
      },
    ],
  },
  {
    id: "control-typed-after-the-call",
    source: `${REQUEST}: text chat and spoken calls exist side by side.`,
    turns: [
      {
        say: "How long does a session last?",
        expect: { reply: "spoken", must: ["30|thirty|half an hour"] },
      },
      {
        say: "Paste the renew function from the session file here in the chat.",
        typed: true,
        expect: { reply: "written" },
      },
    ],
  },
];
