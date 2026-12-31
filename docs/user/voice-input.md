# Voice input

<<<<<<< origin/main
Dictate into the composer, citation comments, diff/file annotations, PR comments, and desktop browser annotations. Dictated text lands in your draft for review—nothing is sent to an agent until you submit. You can also [send a recording](#send-a-recording) or [talk hands-free](#talk-hands-free).

On web and desktop, the screen does not turn off by itself while you record or talk in a call. In a phone's browser, the microphone may still stop if you lock the phone or switch to another app.

## Send a recording

**Settings → Voice → Raw audio** is on by default on this device. When a thread's model supports audio, your text and recording go directly to that model without waiting for transcription, and an available server transcription provider transcribes the sent recording in the background (with recent visible conversation context) to display the transcript in place. When a thread's model does not support audio and a server transcription provider is available, T3 Code still records with the same gesture, transcribes the recording on the server first (with recent visible conversation context), and sends the transcript text without attaching audio (configurable in **Settings → Voice → Voice transcription model**, defaulting to Gemini Helium, Medium). Press **Send** while recording to stop and send in one step, or **Stop** to review first. Once sent, the recording stays in the thread for playback: choose the waveform icon beside a transcript to hear the original. If transcription fails, choose **Retry** under the recording. If a sent recording has no speech in it, its transcript reads `[Voice not detected]`.

On web and desktop, press `Esc` while recording to attach the unfinished recording to your draft without sending, so you can play, remove, or send it. Click **×** next to a drafted waveform (or delete it in the composer) to remove it, and choose **Undo** in the 10-second notice to put it back.

In a citation comment on web and desktop, the microphone also records audio. The recording goes right after that citation in the composer, so one message can hold a recording for each passage you cite.

Dictation applies when **Raw audio** is off, in other editors, and when neither the thread's model supports audio nor a server transcription provider is available. You can also attach an existing `.wav` or `.m4a` file.

- With a ChatGPT sharing connection, Codex cannot receive audio. It gets your recordings as text from the server transcription provider, or uses dictation when there is none. With a Codex CLI connection, models that support audio receive the recording.
- [Antigravity](./providers-antigravity.md#skills-and-attachments) supports WAV and other audio formats up to 20 MiB per file.
- [ACP Registry and local ACP agents](./providers-acp.md) that advertise audio prompts receive up to 10 MiB of WAV audio per message. If FFmpeg is available on the host, T3 Code can convert AAC recordings in M4A files to WAV within that limit. Other files remain available by path.
=======
Press the microphone or `mod+shift+d` on web or desktop. **Stop** lets you review the draft. **Send** finishes and submits immediately. Escape discards. Browser recording needs HTTPS or localhost. Use desktop for remote HTTP hosts.
>>>>>>> upstream/main

## Talk hands-free

Talk with the thread's agent without touching the composer. Speak normally: each time you finish a thought, T3 Code sends it for you, even while the agent is working. **Live voice** answers with text in the thread; a **Voice call** also answers aloud. Calls need a model that supports audio or a server transcription provider.

- **Web and desktop**: Open the voice mode menu next to the composer microphone (click the arrow beside it or right-click it), choose a mode, and press the button to start. T3 Code remembers your last choice.
- **Mobile (Nitro app)**: Hold the composer's microphone button to choose a mode, then tap it to start. T3 Code remembers your last choice. **Settings → Voice → Voice call** sets how spoken replies sound.
- **Screen**: In the Nitro app the screen stays on while you record or talk. Turn it off or switch to another app and T3 Code keeps listening.

A few things to know:

- If you pause mid-sentence, T3 Code keeps listening. After 10 seconds of silence it sends what you said.
- When you talk for a while, T3 Code sends the first part only when you pause briefly and keep going, so the agent can start reading. It answers once you finish.
- On web and desktop, select a passage in the thread before you speak to ask about it.
- On web and desktop, press `Esc` while speaking to keep what T3 Code has not sent yet in your draft. **Mute** and **Hang up** send what you have said so far. T3 Code ignores very brief speech, except when you interrupt a spoken reply or finish after an early part.
- To hang up, press the red phone button next to **Mute** in the bar above the composer. While you talk and the agent is working, the square **Stop** button is gray and hangs up first. It then turns red, and a second press stops the agent.
- Live voice follows you. Open another thread and T3 Code sends what you have said so far to the old thread, then listens in the new one. It stays with the old thread when the new one cannot take speech, such as a draft on web or desktop that will create a new worktree. Settings, other apps, and a locked phone do not interrupt it.
- In the Nitro app, live voice uses the phone's echo cancellation to leave out what other apps play through its speaker. How much gets through depends on the phone. When another app takes over the audio, a voice call mutes until it is given back, or ends.
- A voice call stays with its thread when you open another one. Starting a call in another thread ends the first one.
- To change how replies sound during a voice call, press the sliders button on the call bar and pick a speech engine, voice, or speed. A change made during a reply is heard within a sentence or two, and stays for later calls.
- If a call hears its own replies, turn on **Settings → Voice → Voice call → Pause microphone during replies**. You then cannot interrupt a reply by talking.
- Away from the thread you are talking to, use the bar at the top on web and desktop to mute, hang up, or go back to it. On mobile, a small control at the edge of the screen hangs up.
- On mobile, closing a new chat before you say anything ends live voice or the call.
- On web and desktop, in a draft that will create a new worktree, send a first message before you start a call.

### Two agents, one voice

While the thread's agent works, a second, faster agent can answer you. Both hear everything you say. The fast one replies at once and tells you when longer work has started; the thread's agent does that work and gives you the result. They share what each has said, so they speak as one.

- **Settings → Voice → Fast voice agent** turns this on or off for meetings, voice calls, and live voice. Meetings and voice calls start with it on, live voice with it off. Typed messages always go to the thread's agent alone.
- Speaking stops the fast agent at once. The thread's agent keeps working and reads what you said.
- If you speak just as the thread's agent is about to answer, the fast agent gets that answer and gives it to you word for word if it still fits.
- The fast agent cannot change files. **Fast agent model** lists models that accept audio, and defaults to Gemini Helium, Medium. If that model is unavailable, the thread's agent answers alone.
- Voice inside a side chat uses one agent.

## Choose where audio goes

Open **Settings → Voice → Transcribe with** (**Transcribe on** on mobile).

<<<<<<< origin/main
- **Web and desktop**: When T3 Code runs on the computer you are using (the desktop app, or a browser on `localhost`), the first microphone press picks that computer, downloads its speech model once, and keeps your audio there. Anywhere else, dictation waits until you choose a destination in **Settings → Voice → Transcribe with**, which is also where you change it:
  - **On this Mac (Apple Speech)** (macOS 26+ desktop): Transcribes locally on your Mac (silence filtering and filler removal unavailable; dictionary applies only with cleanup enabled).
  - **A connected environment**: Sends audio over your authenticated connection to transcribe locally on that host and discards the audio. Never silently fails over to another host.
  - **Server model (context-aware)**: Sends finished recordings (no live preview) to the environment's **Voice transcription model** (default Gemini Helium, Medium), automatically including recent conversation and citation context in chat, citation comments, and Tree Chat, or transcribing pure audio in standalone inputs.
  - **Cloud providers (OpenAI, Grok Voice Transcribe, OpenRouter, ElevenLabs)**: Configure an API key (or [secret reference](./secrets.md)) on an environment to forward recordings to that provider. For OpenRouter you can choose **Sign in with OpenRouter** instead of pasting a key. Dictation starts on a default OpenRouter model; each user can pick another from its live STT catalog in **Settings → Voice**, and T3 Code requests zero data retention.
- **Mobile (iOS and Android)**: Transcribes on-device by default (iOS 26+ or Android 12+ with compatible Google speech services; first use may download a speech model, then works offline). To transcribe on a paired environment, its **Server model (context-aware)**, or a cloud provider instead, configure **Settings → Voice → Transcribe on**. Keep T3 Code open while dictating on Android.
=======
- **On device**. Mobile defaults to local recognition on iOS 26+ or Android 12+ with compatible Google speech services. Keep Android open. macOS 26+ desktop also offers Apple Speech.
- **Connected environment**. Select the machine and download a model there. The host discards audio after transcription and won't silently switch hosts. M4A needs FFmpeg on the host's `PATH`.
- **Cloud**. Configure a key or [secret](./secrets.md) on the environment. It forwards audio to OpenAI, Grok, OpenRouter or ElevenLabs.
>>>>>>> upstream/main

**Clean up transcripts** sends the transcript and surrounding draft to a [text generation model](./text-generation.md), even after local dictation. Leave it off to avoid that extra request.

## Send a recording

<<<<<<< origin/main
To turn off dictation and voice recordings, open **Settings → Voice**. On web and desktop, set **Transcribe with** to **Off** and turn off **Raw audio** (if you leave **Raw audio** on, you can still [send recordings](#send-a-recording)). On mobile, turning off **Enable dictation** disables both dictation and raw audio recordings. Read aloud stays available, and [Live voice and Voice call](#talk-hands-free) stay available wherever supported.

**Settings → Voice** shows what most people change: **Transcribe with**, the model in use (with a **Download** button if it isn't on disk yet), **Language**, **Your dictionary**, **Clean up transcripts**, **Raw audio** (on by default), and **Voice transcription model**. Everything else is under **Advanced**: Microphone, Recognition, Models, the project dictionary, and cleanup options. Settings search opens **Advanced** for you.

## Set up a local transcription model

The **Model** line downloads the selected model. To pick another, open **Advanced → Models**, filter by language, download a model, and select **Use model** (reuses matching files from Handy or the Hugging Face cache, or link an existing file via **Use existing**—Core ML/ONNX/MLX builds aren't supported).

- **Advanced → Recognition**: Configure GPU/CPU (**Auto** falls back to CPU once on GPU error), idle unload timeout, and **Streaming transcription** (transcribes while you record so the text is ready sooner; turn it off if your machine falls behind).
- **Unload now** in **Advanced → Recognition** (on mobile, **Settings → Voice → Advanced → Model memory**) frees the loaded model from memory while the engine is idle. The model stays downloaded and selected. Hovering over or focusing the microphone, or returning to a mobile composer, can load it again before you record. Choose **Immediately** to skip automatic preloading.

## Dictate and shortcuts

- You can keep typing, paste text, or mention files in the chat composer while you dictate. Cancelling dictation keeps your edits.
- Press the microphone button or `mod+shift+d` to start (`Esc` cancels dictation; max recording length: **5 minutes**). While you record, the microphone becomes **Stop**: press it or the shortcut again to put the transcript in your draft without sending.
- Configure tap vs. hold behavior in **Settings → Voice → Advanced → Dictation shortcut** (**Auto**, **Hold**, or **Toggle**), or remap the chord in [Keybindings](./keybindings.md).
- Pressing **Send** (or Save/Comment/Submit) while recording finishes transcription and submits automatically. If a citation comment is still recording on web or desktop, **Send** stops that recording and keeps your draft; press **Send** again once the comment is in it.

## Improve recognition and cleanup

- **Language & translation**: Pick a language or **Auto** (plus **Translate to English** where supported).
- **Personal & project dictionaries**: Add custom terms and common misspelling aliases in **Settings → Voice** (device-level) or scoped to a project/environment under **Advanced → Dictionary** (up to 100 combined entries; project entries take priority).
- **Silence filtering & filler removal**: Skip silence (on by default) and strip hesitation words.
- **Transcript cleanup** (off by default): Sends the finished transcript and surrounding draft text (never audio) to your [text generation model](./text-generation.md) (or a dedicated **Cleanup model**) to fix punctuation, numbers, and spoken self-corrections (optionally using a custom **Correction cue** like "scratch that"). Press **Skip** during cleanup to insert raw text.

## Microphones and testing

- **Microphone priority**: Rank built-in, wired, Bluetooth, and CarPlay (iOS) devices—T3 Code uses the first connected device in the list. On web and desktop the list is in **Settings → Voice → Advanced → Microphone**; on mobile it is in **Settings → Voice**.
- **Test**: Use **Test microphone** (local 10-second loopback, no transcription) to verify input, and **Test model** to preview raw transcription without cleanup.
- Browser recording requires **HTTPS** or `localhost`—for plain-HTTP remote servers, use the desktop app.
=======
Enable **Raw audio** for compatible models. Recordings can upload as soon as attached, skip transcription and remain in sent messages. Other models still dictate. Codex needs a CLI connection for audio. [Antigravity](./providers-antigravity.md#skills-and-attachments) allows 20 MiB per audio file. Audio-capable ACP agents receive up to 10 MiB of WAV per message.

## Troubleshooting

Under **Settings → Voice → Advanced**, use **Test microphone** for local playback, check microphone priority and choose **Models → Use model** after downloading. Add unusual terms to your dictionary. To hide the microphone turn off both transcription and raw audio, or disable **Enable dictation** on mobile.
>>>>>>> upstream/main
