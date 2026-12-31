# T3 Code on Nitro UI

<<<<<<< origin/main
The mobile client on [Nitro UI](https://github.com/margelo/nitro-ui) `0.6.1`, Margelo's Hermes renderer
with UIKit/AndroidX hosts. It will supersede `apps/mobile`, so every mobile change lands here too; see
[Client parity](../../docs/internals/18_client-parity.md). React Native is not involved. The app reuses
`@t3tools/client-runtime` unchanged. Only the host layers in `src/platform`, `src/connection` and
`src/cloud` are Nitro-specific.

Layout follows `apps/mobile`, and the colors come from its generated theme. `t3nitro://` links
(`t3nitro-dev://` for Debug) open the RN app's paths that have a screen here. App preferences (theme,
follow-up, project grouping) live in `preferences.json` in the cache directory, since the RN app keeps
them outside client-runtime too.

Native modules in `Modules/`:

- `T3Platform`: random bytes, digests, P-256 DPoP keys, Keychain storage, cache files, and the app
  delegate's opened URLs, APNs token and notification taps (`ios/T3AppEvents.swift`, held until
  JavaScript listens so a cold-start link or tap still lands). The relay uses the bundle id this app
  registers as the APNs topic, so pushes need the Push Notifications capability on the
  `com.t3tools.nitrotrial` App IDs and a relay APNs key from the same team. Universal links are not
  set up, since they need the `app.t3.codes` association file.
  `src/connection/cache.ts` keeps client-runtime's shell, thread and server-config records as files
  under `Library/Caches` (the RN app keeps them in SQLite), so a thread opened after a relaunch
  paints from its cached snapshot during the push. Android stubs the files as empty.
- `T3Voice`: the composer's dictation, run by client-runtime's `VoiceInputController` like
  `apps/mobile`: an `AVAudioRecorder` (16 kHz mono AAC) and Apple's on-device `SpeechTranscriber`
  (iOS 26+), copied from `apps/mobile/modules/t3-voice-transcription`. There is no server
  transcription fallback yet, and pool simulators cannot record (the host has no microphone).
  Live voice and voice calls run client-runtime's `LiveVoiceSessionController` over three more
  objects: `T3LiveAudio` (echo-cancelled microphone frames, and on Android the foreground service
  that keeps a call alive with the screen off), `T3SpeechDetector` (Silero VAD) and
  `T3SpeechPlayer` (spoken replies).
- `T3Clerk`: clerk-ios 1.8.1, the version `@clerk/expo-native-components` pins, with its native
  `AuthView`.
- `T3UIKit`: keyboard avoidance, sheets and scroll edge effects, none of which alpha.17 exposes.
  `presentSheet` wraps a Nitro `ViewController` (a separate `renderRoot`, given the app's atom
  registry) in a navigation controller page sheet with a native search field;
  the model picker reuses one such root. alpha.17's stack only pushes, so the routes `apps/mobile`
  presents as sheets or modals go through `src/navigation/createSheetSplitNavigator.tsx`: our patch
  exports the library's stack parts, and each presented route, with the cards pushed after it,
  renders its own native stack inside a `ModalScreen`. React detaches that host's ref before it
  unmounts the content, which is when the sheet snapshots itself to slide away intact.
  Provider marks are bundled SVGs written by
  `scripts/provider-icons.ts`.
  `KeyboardInsetView` follows `keyboardLayoutGuide` in its own layout pass, which UIKit runs
  inside the keyboard's animation and during interactive dismissal; the composer and the thread
  list's inset move there, not from JS keyboard events, which arrive late and with the wrong curve.
  `WebView` is a WKWebView for HTML renders, MCP apps and the legal pages. It has no API to run
  script on demand: `postToPage` delivers a JSON value as a `message` event, and only the top
  frame reaches the native bridge, so the MCP relay page (`features/thread/McpApp.tsx`) keeps
  `apps/mobile`'s sandboxed-iframe and secret-envelope model unchanged. Android is a stub.
- `T3Markdown`: the renderer from the enriched-markdown fork that `apps/mobile` uses, as a Nitro
  view. `scripts/vendor.sh` extracts the fork's iOS and C++ sources from
  `apps/mobile/deps/*.tgz` into the module's ignored `vendor/` (it is not a pnpm dependency
  because it peers on `react-native`), then fetches the pinned tree-sitter runtime and grammars
  for syntax highlighting with the fork's `vendor-grammars.mjs`; run it before `nitro-ui
  prepare`. `native/` replaces the Fabric component with a plain `UIView` and shims the few React
  Native helpers the renderer calls. Highlighting compiles the fork's default languages, the set
  `apps/mobile` uses. Both platforms typeset math with RaTeX. iOS uses the fork's math parser and Android
  gets formula ranges from the shared Markdown parser before laying out text and scrollable equations.
- `T3ReviewDiff`: `apps/mobile`'s review diff surface (`modules/t3-review-diff/ios`), its
  drawing code copied unchanged behind a HybridView. It scrolls itself, so screens give it
  `flex: 1` rather than nesting it in a `List`; rows go through `setRowsJson`, not a prop. The
  PR "Files changed" screens and a thread's Review screen use it with `apps/mobile`'s row building
  (`src/features/review`), and its visible-range highlighting (`useNativeReviewDiffHighlighting`),
  fed by `setOnVisibleRowRange`. Android is a stub.
- `T3Highlights`: `apps/mobile`'s @pierre/highlights lexer as a C++ HybridObject. `lexer/` links
  `apps/mobile/modules/t3-highlights`' C sources instead of copying them, and builds them with its
  podspec's flags (`-O2` in every configuration, gnu99, the `WASM_RT_*` defines). iOS only; on
  Android code renders as plain text.
- `T3Terminal`: `apps/mobile`'s libghostty-vt terminal (`modules/t3-terminal/ios` and `android`) as a HybridView.
  `Vendor` links that module's `ghostty-vt.xcframework` as a SwiftPM binary target, and `core/`
  holds the view, ported off Expo, in its own target without C++ interop. The xcframework has no
  x86_64 simulator slice, so the project excludes that architecture for the simulator. Output goes
  through `writeOutput`, never a prop; the view keeps its grid above the keyboard itself, and the
  key bar is the hidden field's `inputAccessoryView`.
=======
Ship mobile changes in [both clients](../../docs/internals/18_client-parity.md).
Nitro uses [client-runtime](../../packages/client-runtime/README.md) with native UIKit and Android hosts.
>>>>>>> upstream/main

## Installing a cached build

From the repository root, install **before** starting the bundler. Choose one platform.
A [cache miss](../mobile/README.md#development) can start a CI or local build.

```sh
vp run mobile:install ios [simulator-udid] --app nitro
# or
vp run mobile:install android [device-id] --app nitro
```

Run `vp run start` in `apps/mobile-nitro`. Debug loads JS from this server. Reinstall when
the [native fingerprint](scripts/native-fingerprint.ts) changes, including bundled SVG edits.

## Running against a dev server on another machine

Relaunch the app with the **device-reachable** bundler URL (`-NitroUIDevServerURL <url>` on iOS,
`--es NitroUIDevServerURL <url>` on Android). Follow the [device launch and pairing steps](../../.agents/skills/test-t3-mobile/SKILL.md#nitro-appsmobile-nitro).
Paste the backend pairing URL into **Add environment → Address**.

## Building

- After changing a [native module](Modules/) spec, run `vp run prepare:native` in `apps/mobile-nitro`.
  It vendors Markdown sources and generates the preview stream before Nitro bindings.
  Avoid C++ keywords in specs. Invoke Swift callbacks with `callAndForget`.
- Local iOS builds need Xcode 27 on Apple silicon. Use [mobile:install](../../scripts/mobile-native-client.ts)
  for ad hoc simulator signing. `CODE_SIGNING_ALLOWED=NO` drops entitlements and breaks Keychain
  reads with `-34018`.
- Check the JS bundle with `vp run bundle:check` in `apps/mobile-nitro`.

## Runtime traps

- Import [platform globals](src/platform/globals.ts) first in [the entry point](src/index.tsx).
  The unwrapped dev bundle can overwrite `fetch` when `effect/http` loads.
- Call `invalidateLayout()` when a native view changes height outside React, such as after
  an image loads. Otherwise the list can keep the old cell size.
- Let the native keyboard layout guide move the composer and list together. JS keyboard
  events arrive late during interactive dismissal.
- For push notifications, enable the capability on the app ID and use a relay APNs key
  from the same team. The registered bundle ID is the topic.
