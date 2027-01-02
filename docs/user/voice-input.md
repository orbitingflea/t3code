# Voice input

Press the microphone or `mod+shift+d` on web or desktop. **Stop** lets you review the draft. **Send** finishes and submits immediately. Escape cancels dictation (or attaches an unfinished raw-audio recording to the draft on web and desktop). Browser recording needs HTTPS or localhost. Use desktop for remote HTTP hosts. You can also [send a recording](#send-a-recording) or [talk hands-free](#talk-hands-free).

## Choose where audio goes

Open **Settings → Voice → Transcribe with** (**Transcribe on** on mobile).

- **On device**. Mobile defaults to local recognition on iOS 26+ or Android 12+ with compatible Google speech services. Keep Android open. macOS 26+ desktop also offers Apple Speech.
- **Connected environment**. Select the machine and download a model there. The host discards audio after transcription and won't silently switch hosts. M4A needs FFmpeg on the host's `PATH`.
- **Server model (context-aware)**. Sends finished recordings to the environment's **Voice transcription model** (default Gemini Helium, Medium) with recent conversation and citation context.
- **Cloud**. Configure a key or [secret](./secrets.md) on the environment. It forwards audio to OpenAI, Grok, OpenRouter or ElevenLabs.

**Clean up transcripts** sends the transcript and surrounding draft to a [text generation model](./text-generation.md), even after local dictation. Leave it off to avoid that extra request.

## Send a recording

**Raw audio** is on by default on this device. Compatible models receive recordings directly while an available server transcription provider transcribes in the background with recent visible context; models without audio support record with the same gesture and send the server-model transcript text. Recordings remain in sent messages for playback, stored and sent as M4A when the host has FFmpeg on its `PATH` and as larger WAV files otherwise (Chrome, Edge, Firefox, Safari and the apps play M4A; a Chromium build without AAC does not; choose **Retry** if transcription fails; silent clips show `[Voice not detected]`). Codex needs a CLI connection for direct audio (ChatGPT sharing receives server-model transcripts). [Antigravity](./providers-antigravity.md#skills-and-attachments) allows 20 MiB per audio file. Audio-capable ACP agents receive up to 10 MiB of WAV per message.

## Talk hands-free

Talk with the thread's agent without touching the composer: **Live voice** answers in text and **Voice call** also answers aloud (open the voice mode menu next to the composer microphone on web/desktop, or hold the microphone button in the Nitro app). While the thread's agent works, **Settings → Voice → Fast voice agent** (default on for meetings and voice calls, off for live voice) lets a faster audio-capable model (default Gemini Helium, Medium) answer right away while sharing context with the thread's agent.

On web and desktop, text you select while you talk, or just before, goes along with your words, so you can select something and say "rename this". It works in the chat, files, diffs and terminals.

The agent also learns which part of the chat was on your screen while you spoke, so you can scroll to something and ask about it, and it can tell which of its replies you have not seen yet.

On web and desktop, both keep sound from your speakers out of the microphone. In Chrome 141+, Edge 141+, or the desktop app on Windows 11, T3 Code requests cancellation for every app and falls back to ordinary cancellation (only T3 Code or its browser) if unsupported; elsewhere it covers only T3 Code or its browser.

## Troubleshooting

Under **Settings → Voice → Advanced**, use **Test microphone** for local playback, check microphone priority and choose **Models → Use model** after downloading. Add unusual terms to your dictionary. To hide the microphone turn off both transcription and raw audio, or disable **Enable dictation** on mobile.
