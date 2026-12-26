import type { PreviewAutomationOperation } from "@t3tools/contracts/previewAutomation";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { pageAgent, type PageResult } from "./pageAgent.ts";
import {
  AutomationFailure,
  executionFailure,
  fromApiError,
  fromPageResult,
  movedFailure,
  type PageDialog,
  PageEngine,
  type PageTarget,
  SCRIPTED_OPERATIONS,
  toScreenshot,
} from "./PageEngine.ts";
import { call, type DebuggerTarget, listen, type WebExtensionApi } from "./WebExtension.ts";

const OPERATIONS: ReadonlyArray<PreviewAutomationOperation> = [
  ...SCRIPTED_OPERATIONS,
  "setColorScheme",
  "dialog",
];

// The browser shows a "being debugged" bar on every tab while a debugger is attached, so an
// agent tab lets go of it once it has been quiet this long.
const IDLE_DETACH = "45 seconds";

const MODIFIER_BITS: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

/** The keys an agent presses by name; a single character is sent as itself. */
const NAMED_KEYS: Record<
  string,
  { readonly code: string; readonly keyCode: number; readonly text?: string }
> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  " ": { code: "Space", keyCode: 32, text: " " },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
};

/** US keyboard layout mappings for ASCII punctuation and shifted digits. */
const PUNCTUATION_KEYS: Readonly<
  Record<string, { readonly code: string; readonly keyCode: number }>
> = {
  ")": { code: "Digit0", keyCode: 48 },
  "!": { code: "Digit1", keyCode: 49 },
  "@": { code: "Digit2", keyCode: 50 },
  "#": { code: "Digit3", keyCode: 51 },
  $: { code: "Digit4", keyCode: 52 },
  "%": { code: "Digit5", keyCode: 53 },
  "^": { code: "Digit6", keyCode: 54 },
  "&": { code: "Digit7", keyCode: 55 },
  "*": { code: "Digit8", keyCode: 56 },
  "(": { code: "Digit9", keyCode: 57 },
  ";": { code: "Semicolon", keyCode: 186 },
  ":": { code: "Semicolon", keyCode: 186 },
  "=": { code: "Equal", keyCode: 187 },
  "+": { code: "Equal", keyCode: 187 },
  ",": { code: "Comma", keyCode: 188 },
  "<": { code: "Comma", keyCode: 188 },
  "-": { code: "Minus", keyCode: 189 },
  _: { code: "Minus", keyCode: 189 },
  ".": { code: "Period", keyCode: 190 },
  ">": { code: "Period", keyCode: 190 },
  "/": { code: "Slash", keyCode: 191 },
  "?": { code: "Slash", keyCode: 191 },
  "`": { code: "Backquote", keyCode: 192 },
  "~": { code: "Backquote", keyCode: 192 },
  "[": { code: "BracketLeft", keyCode: 219 },
  "{": { code: "BracketLeft", keyCode: 219 },
  "\\": { code: "Backslash", keyCode: 220 },
  "|": { code: "Backslash", keyCode: 220 },
  "]": { code: "BracketRight", keyCode: 221 },
  "}": { code: "BracketRight", keyCode: 221 },
  "'": { code: "Quote", keyCode: 222 },
  '"': { code: "Quote", keyCode: 222 },
};

const keyEvent = (key: string, modifiers: ReadonlyArray<string>) => {
  const bits = modifiers.reduce((mask, modifier) => mask | (MODIFIER_BITS[modifier] ?? 0), 0);
  const named = NAMED_KEYS[key];
  if (named !== undefined) {
    return {
      key,
      code: named.code,
      windowsVirtualKeyCode: named.keyCode,
      modifiers: bits,
      // A chord is a shortcut, not typing.
      ...(named.text !== undefined && (bits & ~MODIFIER_BITS.Shift!) === 0
        ? { text: named.text }
        : {}),
    };
  }
  const single = key.length === 1;
  const upper = key.toUpperCase();
  const physical =
    single && /^[a-zA-Z]$/.test(key)
      ? { code: `Key${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0) }
      : single && /^[0-9]$/.test(key)
        ? { code: `Digit${key}`, windowsVirtualKeyCode: key.charCodeAt(0) }
        : single && PUNCTUATION_KEYS[key] !== undefined
          ? {
              code: PUNCTUATION_KEYS[key].code,
              windowsVirtualKeyCode: PUNCTUATION_KEYS[key].keyCode,
            }
          : {};
  return {
    key,
    ...physical,
    modifiers: bits,
    ...(single && (bits & ~MODIFIER_BITS.Shift!) === 0 ? { text: key } : {}),
  };
};

const PAGE_AGENT = pageAgent.toString();
const encodeCommand = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const MOVED_MARK = "__t3_agent_tab_moved__";
const originGuard = (origin: string) =>
  `if (location.origin !== ${encodeCommand(origin)}) throw new Error(${encodeCommand(MOVED_MARK)});`;

const MOUSE_BUTTONS = { left: 1, right: 2, middle: 4 } as const;

const dialogFailure = new AutomationFailure({
  tag: "PreviewAutomationControlInterruptedError",
  message: "The page is showing a dialog.",
  detail: "dialogPending",
});

interface EvaluateResult {
  readonly result?: { readonly value?: unknown };
  readonly exceptionDetails?: {
    readonly text?: string;
    readonly exception?: { readonly description?: string };
  };
}

/** Drives a page over the Chrome DevTools Protocol, with the input a person's would be. */
export const layer = (
  api: WebExtensionApi,
  debuggerApi: NonNullable<WebExtensionApi["debugger"]>,
) =>
  Layer.effect(
    PageEngine,
    Effect.gen(function* () {
      /**
       * Each open dialog with what keeps the debugger attached while it is open. Detached,
       * nothing would say the dialog closed, and the tab would read as blocked for good.
       */
      const dialogs = new Map<
        number,
        { readonly dialog: PageDialog; readonly hold: Scope.Closeable }
      >();
      /** Ends what a page was asked once it opens a dialog, since it answers nothing until then. */
      const interrupts = new Map<number, Deferred.Deferred<never, AutomationFailure>>();
      /** Tabs whose emulated colour scheme lasts only while the debugger stays attached. */
      const pinned = new Map<number, Scope.Closeable>();

      const command = (tabId: number, method: string, params?: object) =>
        call(`debugger ${method}`, () => debuggerApi.sendCommand({ tabId }, method, params));

      const attach = (tabId: number) =>
        call("debugger.attach", () => debuggerApi.attach({ tabId }, "1.3")).pipe(
          // This extension's own attachment outlives a restart of its worker.
          Effect.catchIf(
            (error) => /already attached/i.test(error.message),
            () =>
              call("debugger.detach", () => debuggerApi.detach({ tabId })).pipe(
                Effect.andThen(call("debugger.attach", () => debuggerApi.attach({ tabId }, "1.3"))),
              ),
          ),
          Effect.andThen(command(tabId, "Page.enable")),
          Effect.mapError(
            (error) =>
              new AutomationFailure({
                tag: "PreviewAutomationUnavailableError",
                message: `The browser's debugger could not attach to the tab: ${error.message}`,
              }),
          ),
        );

      const attached = yield* RcMap.make({
        lookup: (tabId: number) =>
          Effect.acquireRelease(attach(tabId), () =>
            // Detached, the browser no longer says when a dialog closes.
            Effect.sync(() => dialogs.delete(tabId)).pipe(
              Effect.andThen(call("debugger.detach", () => debuggerApi.detach({ tabId }))),
              Effect.ignore,
            ),
          ),
        idleTimeToLive: IDLE_DETACH,
      });

      // Untraced, here and below: each is one step of a request that has its own span.
      const send = Effect.fnUntraced(function* (tabId: number, method: string, params?: object) {
        yield* RcMap.get(attached, tabId);
        return yield* command(tabId, method, params).pipe(Effect.mapError(fromApiError));
      }, Effect.scoped);

      const closeDialog = Effect.fnUntraced(function* (tabId: number) {
        const open = dialogs.get(tabId);
        dialogs.delete(tabId);
        if (open !== undefined) yield* Scope.close(open.hold, Exit.void);
      });

      const forget = Effect.fnUntraced(function* (tabId: number) {
        yield* closeDialog(tabId);
        interrupts.delete(tabId);
        const pin = pinned.get(tabId);
        pinned.delete(tabId);
        if (pin !== undefined) yield* Scope.close(pin, Exit.void);
        yield* RcMap.invalidate(attached, tabId);
      });

      yield* listen(debuggerApi.onEvent).pipe(
        Stream.runForEach(
          Effect.fnUntraced(function* ([source, method, params]) {
            const tabId = (source as DebuggerTarget).tabId;
            if (tabId === undefined) return;
            if (method === "Page.javascriptDialogClosed") return yield* closeDialog(tabId);
            if (method !== "Page.javascriptDialogOpening") return;
            const opened = params as {
              readonly type?: string;
              readonly message?: string;
              readonly defaultPrompt?: string;
            };
            yield* closeDialog(tabId);
            const hold = yield* Scope.make();
            dialogs.set(tabId, {
              dialog: {
                type: opened.type ?? "alert",
                message: opened.message ?? "",
                defaultValue: opened.defaultPrompt ?? "",
              },
              hold,
            });
            yield* RcMap.get(attached, tabId).pipe(Scope.provide(hold), Effect.ignore);
            const interrupt = interrupts.get(tabId);
            interrupts.delete(tabId);
            if (interrupt !== undefined) yield* Deferred.fail(interrupt, dialogFailure);
          }),
        ),
        Effect.forkScoped,
      );
      // The user dismissing the browser's debugging bar detaches behind the worker's back.
      yield* listen(debuggerApi.onDetach).pipe(
        Stream.runForEach(([source]) => {
          const tabId = (source as DebuggerTarget).tabId;
          return tabId === undefined ? Effect.void : forget(tabId);
        }),
        Effect.forkScoped,
      );

      /** Sends what the page itself must answer. A click that opens a dialog waits on it too. */
      const sendToPage = Effect.fnUntraced(function* (
        tabId: number,
        method: string,
        params?: object,
      ) {
        if (dialogs.has(tabId)) return yield* dialogFailure;
        const interrupt = interrupts.get(tabId) ?? Deferred.makeUnsafe<never, AutomationFailure>();
        interrupts.set(tabId, interrupt);
        return yield* Effect.raceFirst(send(tabId, method, params), Deferred.await(interrupt));
      });

      const evaluateRaw = Effect.fnUntraced(function* (
        tabId: number,
        expression: string,
        awaitPromise: boolean,
      ) {
        const response = (yield* sendToPage(tabId, "Runtime.evaluate", {
          expression,
          awaitPromise,
          returnByValue: true,
          userGesture: true,
        })) as EvaluateResult;
        if (response.exceptionDetails !== undefined) {
          const { exception, text } = response.exceptionDetails;
          const thrown = exception?.description ?? text ?? "The script threw.";
          return yield* thrown.includes(MOVED_MARK) ? movedFailure : executionFailure(thrown);
        }
        return response.result?.value ?? null;
      });

      // The guard is a statement of its own ahead of the script, so it runs in the same
      // document as the script does and leaves the script's value as the result.
      const evaluate = (page: PageTarget, expression: string, awaitPromise: boolean) =>
        evaluateRaw(page.tabId, `${originGuard(page.origin)}\n${expression}`, awaitPromise);

      // Input goes to whatever document the tab holds, so the site is checked right before it.
      const input = Effect.fnUntraced(function* (page: PageTarget) {
        yield* evaluateRaw(page.tabId, originGuard(page.origin), false);
      });

      return PageEngine.of({
        operations: OPERATIONS,
        run: Effect.fnUntraced(function* (page, command) {
          const value = yield* evaluateRaw(
            page.tabId,
            `(${PAGE_AGENT})(${encodeCommand(command)},${encodeCommand(page.origin)})`,
            false,
          );
          return yield* fromPageResult(value as PageResult | undefined);
        }),
        pointer: Effect.fnUntraced(function* (page, pointer) {
          yield* input(page);
          const { tabId } = page;
          const at = { x: pointer.x, y: pointer.y };
          yield* sendToPage(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", ...at });
          if (pointer.action === "hover") return;
          for (let clickCount = 1; clickCount <= pointer.clickCount; clickCount++) {
            const press = { ...at, button: pointer.button, clickCount };
            yield* sendToPage(tabId, "Input.dispatchMouseEvent", {
              type: "mousePressed",
              buttons: MOUSE_BUTTONS[pointer.button],
              ...press,
            });
            yield* sendToPage(tabId, "Input.dispatchMouseEvent", {
              type: "mouseReleased",
              ...press,
            });
          }
        }),
        insertText: Effect.fnUntraced(function* (page, text) {
          yield* input(page);
          yield* sendToPage(page.tabId, "Input.insertText", { text });
        }),
        press: Effect.fnUntraced(function* (page, key, modifiers) {
          yield* input(page);
          const event = keyEvent(key, modifiers);
          yield* sendToPage(page.tabId, "Input.dispatchKeyEvent", {
            type: "text" in event ? "keyDown" : "rawKeyDown",
            ...event,
          });
          yield* sendToPage(page.tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...event });
        }),
        screenshot: Effect.fnUntraced(function* (page, size) {
          yield* input(page);
          const captured = (yield* sendToPage(page.tabId, "Page.captureScreenshot", {
            format: "png",
          })) as { readonly data?: string };
          // The debugger captures this tab whatever the window shows, so only the site can
          // have changed under it.
          yield* input(page);
          return yield* toScreenshot(captured.data ?? "", size);
        }),
        evaluate,
        setColorScheme: Effect.fnUntraced(function* (tabId, colorScheme) {
          const pin = pinned.get(tabId);
          if (colorScheme === "system") {
            pinned.delete(tabId);
            yield* send(tabId, "Emulation.setEmulatedMedia", { features: [] });
            if (pin !== undefined) yield* Scope.close(pin, Exit.void);
            return;
          }
          if (pin === undefined) {
            const scope = yield* Scope.make();
            pinned.set(tabId, scope);
            yield* RcMap.get(attached, tabId).pipe(
              Scope.provide(scope),
              Effect.onError((cause) => {
                pinned.delete(tabId);
                return Scope.close(scope, Exit.failCause(cause));
              }),
            );
          }
          yield* send(tabId, "Emulation.setEmulatedMedia", {
            features: [{ name: "prefers-color-scheme", value: colorScheme }],
          });
        }),
        dialog: Effect.fn("PageEngine.dialog")((tabId) =>
          Effect.sync(() => Option.fromUndefinedOr(dialogs.get(tabId)?.dialog)),
        ),
        answerDialog: Effect.fnUntraced(function* (tabId, accept, promptText) {
          if (!dialogs.has(tabId)) return yield* executionFailure("The page shows no dialog.");
          // Answered or not, the dialog is no longer waited on: when the browser says there
          // is none to answer, a remembered one would block the tab for good.
          yield* send(tabId, "Page.handleJavaScriptDialog", {
            accept,
            ...(promptText === undefined ? {} : { promptText }),
          }).pipe(Effect.ensuring(closeDialog(tabId)));
        }),
        release: forget,
      });
    }),
  );
