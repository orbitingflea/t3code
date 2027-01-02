# Several agents in one chat

A logical session is one chat that several agents, called runners, share. To the user they are one assistant.

- The user's thread is the chat. Its own agent is the runner `main`. Each added runner has a hidden thread of its own, which holds its trace. Code that lists or notifies about threads needs no special case.
- **One gate for speech.** Every runner speaks through `send_to_user` or `voice_speak`, and both pass the gate in [`VoiceDuplexService`](../../apps/server/src/fork/voiceDuplex/VoiceDuplexService.ts). It rejects text from a runner that has not read the latest conversation, and shows what it missed. Plain replies reach nobody. A path that writes to the chat without the gate lets two agents contradict each other.
- **The board is private.** Runner posts never enter the user's transcript. A post wakes only the runners it mentions, and only an unread mention holds a runner back.
- **Runners are symmetric.** What differs is data on the runner: whether the user's messages wake it, and whether it may add and remove runners. Voice duplex uses the same list, so it works with added runners.
- **Hybrid subscription leases.** Worker runners can temporarily subscribe to direct user messages (`subscribed_until_turn` and `subscribed_until_at`, defaulting to 3 complete user turns or 25 minutes idle; preliminary live-voice fragments do not advance the turn counter). Speaking to the user renews an existing or expired lease (without re-subscribing a runner that unsubscribed), and `runner_update` lets a runner self-subscribe with a custom lease or unsubscribe immediately.
- **The chat's thread decides stop and rollback.** A new generation makes late writes from older turns fail. Runners created in a rolled-back turn leave, the others start over with temporary leases cleared and pending user-message steers discarded, and tasks delegated in those turns are stopped.
- Runners share the chat's checkout. The server does not isolate them; they open worktrees when they need to.

Prompts are added where messages are dispatched, in [`logicalTurnStamp`](../../apps/server/src/fork/logicalSession/logicalTurnStamp.ts), so that schedules, restarts and finished tasks get them too. Chats with one agent have no runner rows and take none of these paths.
