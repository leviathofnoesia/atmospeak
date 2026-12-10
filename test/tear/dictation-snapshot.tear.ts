import { JSDOM } from "jsdom";
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import type { NativeDictationEvent } from "../../src/types/dictation";
import type { watchDictation } from "../../src/lib/dictationState";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
const globals = globalThis as unknown as Record<string, unknown>;
globals.window = dom.window;
globals.document = dom.window.document;
globals.navigator = dom.window.navigator;

type Handler = (event: { event: string; id: number; payload: NativeDictationEvent }) => void;

let emitToApp: Handler | null = null;
let snapshot: NativeDictationEvent | null = null;
let snapshotFailures = 0;
let nextCallback = 1;
const callbacks = new Map<number, Handler>();

(dom.window as unknown as { __TAURI_EVENT_PLUGIN_INTERNALS__: unknown }).__TAURI_EVENT_PLUGIN_INTERNALS__ =
  { unregisterListener: () => {} };

(dom.window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
  transformCallback: (callback: Handler) => {
    const id = nextCallback;
    nextCallback += 1;
    callbacks.set(id, callback);
    return id;
  },
  invoke: async (command: string, args: Record<string, unknown>) => {
    if (command === "plugin:event|listen") {
      emitToApp = callbacks.get(Number(args.handler)) ?? null;
      return 1;
    }
    if (command === "plugin:event|unlisten") {
      emitToApp = null;
      return null;
    }
    if (command === "get_dictation_snapshot") {
      if (snapshotFailures > 0) {
        snapshotFailures -= 1;
        throw new Error("native state is unavailable");
      }
      return snapshot;
    }
    throw new Error(`unexpected command ${command}`);
  },
};

const { act } = await import("@testing-library/react");
const { watchDictation: watch } = await import("../../src/lib/dictationState");

type Act =
  | { op: "emit"; generation: number }
  | { op: "setSnapshot"; generation: number | null }
  | { op: "retry" }
  | { op: "unsubscribe" };

interface App {
  accepted: NativeDictationEvent[];
  recoveries: Array<{ retry: () => Promise<void> } | null>;
  stop: () => void;
}

interface Snap {
  generations: number[];
  hasRecovery: boolean;
  listening: boolean;
}

function event(generation: number): NativeDictationEvent {
  return {
    generation,
    recording: null,
    phase: generation % 2 === 0 ? "listening" : "saved",
    message: `generation ${generation}`,
    result: null,
    metrics: null,
  };
}

const dictation = host<App, Act, string, Snap>({
  open: async (ctx) => {
    snapshot = event(0);
    // Some trials boot while the native snapshot endpoint is down.
    snapshotFailures = ctx.seed % 2n === 0n ? 1 : 0;
    emitToApp = null;
    const app: App = { accepted: [], recoveries: [], stop: () => {} };
    const stop = await watch(
      (payload) => app.accepted.push(payload),
      (recovery) => app.recoveries.push(recovery),
    );
    app.stop = stop;
    for (let tick = 0; tick < 50 && !emitToApp; tick += 1) await Promise.resolve();
    return app;
  },
  act: async (app, action) => {
    switch (action.op) {
      case "emit":
        emitToApp?.({
          event: "wind-speak://native-dictation",
          id: 1,
          payload: event(action.generation),
        });
        break;
      case "setSnapshot":
        snapshot = action.generation === null ? null : event(action.generation);
        break;
      case "retry": {
        const recovery = [...app.recoveries].reverse().find((value) => value !== null);
        if (recovery) await act(async () => recovery.retry());
        break;
      }
      case "unsubscribe":
        app.stop();
        emitToApp = null;
        break;
    }
    return action.op;
  },
  observe: (app) => ({
    generations: app.accepted.map((payload) => payload.generation),
    hasRecovery: app.recoveries.at(-1) != null,
    listening: emitToApp !== null,
  }),
});

export default test<
  Act,
  { stoppedAt: number; retryAttempted: boolean },
  { dictation: typeof dictation }
>({
  id: "dictation-snapshot",
  description: "Live dictation events and the hydrated snapshot never move backwards",
  maxSteps: 10,
  hosts: { dictation },
  state: () => ({ stoppedAt: 0, retryAttempted: false }),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.dictation;
    const last = snap.generations.at(-1) ?? 0;
    const options: Choice<Act>[] = [
      choice<Act>({ op: "emit", generation: last + 1 }, 3),
      choice<Act>({ op: "emit", generation: last }),
      choice<Act>({ op: "emit", generation: Math.max(0, last - 1) }),
      choice<Act>({ op: "setSnapshot", generation: last + 2 }),
      choice<Act>({ op: "setSnapshot", generation: last }),
      choice<Act>({ op: "setSnapshot", generation: null }),
    ];
    if (snap.hasRecovery && snap.listening) options.push(choice<Act>({ op: "retry" }, 2));
    if (snap.listening) options.push(choice<Act>({ op: "unsubscribe" }));
    return options;
  },
  act(w, action) {
    w.state.retryAttempted = action.op === "retry";
    w.hosts.dictation.send(action);
  },
  reply(w, sent, reply) {
    expect(reply, "reply-ack").toEqual(sent.action.op);
    if (sent.action.op === "unsubscribe") {
      w.state.stoppedAt = w.snapshots.dictation.generations.length;
    }
  },
  check(w) {
    const snap = w.snapshots.dictation;
    for (let index = 1; index < snap.generations.length; index += 1) {
      assert(
        snap.generations[index] > snap.generations[index - 1],
        "accepted-generations-increase",
        snap.generations.join(","),
      );
    }
    if (w.state.stoppedAt > 0) {
      expect(snap.generations.length, "unsubscribed-app-stays-quiet").toEqual(w.state.stoppedAt);
      expect(snap.listening, "unsubscribed-listener-is-removed").toEqual(false);
    }
    if (w.state.retryAttempted) {
      expect(snap.hasRecovery, "retry-settles-recovery").toEqual(false);
    }
  },
});
