import { JSDOM } from "jsdom";
import type { RenderHookResult } from "@testing-library/react";
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import type { TranscriptSession } from "../../src/types/dictation";
import type { useHistory } from "../../src/lib/useHistory";

// jsdom must exist before React and testing-library are imported.
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
  url: "http://localhost/",
});
const globals = globalThis as unknown as Record<string, unknown>;
globals.window = dom.window;
globals.document = dom.window.document;
globals.navigator = dom.window.navigator;
globals.HTMLElement = dom.window.HTMLElement;
globals.Element = dom.window.Element;
globals.Node = dom.window.Node;
globals.getComputedStyle = dom.window.getComputedStyle;
globals.IS_REACT_ACT_ENVIRONMENT = true;

/** Database rows served to the app; replaced for every trial. */
let database: TranscriptSession[] = [];
/** How many upcoming history queries fail, like a transient backend error. */

function session(index: number): TranscriptSession {
  return {
    id: `s${index}`,
    rawText: index % 3 === 0 ? `meeting notes ${index}` : `row ${index}`,
    cleanedText: index % 3 === 0 ? `meeting notes ${index}.` : `row ${index}.`,
    polishedText: null,
    preferPolished: false,
    audioPath: `C:/audio/${index}.wav`,
    durationMs: 1000,
    wordCount: 2,
    injected: true,
    sourceApplication: null,
    createdAt: new Date(Date.UTC(2026, 0, 1) - index * 1000).toISOString(),
  };
}

function matchingIds(query: string): string[] {
  const needle = query.trim().toLowerCase();
  return database
    .filter((row) =>
      `${row.rawText} ${row.cleanedText} ${row.polishedText ?? ""}`.toLowerCase().includes(needle),
    )
    .map((row) => row.id);
}

(dom.window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
  invoke: async (command: string, args: Record<string, unknown>) => {
    if (command === "search_history") {
      const matching = new Set(matchingIds(String(args.query ?? "")));
      const offset = Number(args.offset ?? 0);
      return database.filter((row) => matching.has(row.id)).slice(offset, offset + 101);
    }
    if (command === "get_history_session") {
      return database.find((row) => row.id === args.id) ?? null;
    }
    throw new Error(`unexpected command ${command}`);
  },
};

const { act, renderHook } = await import("@testing-library/react");
const { useHistory: useHistoryHook } = await import("../../src/lib/useHistory");

type Act =
  | { op: "search"; query: string }
  | { op: "loadMore" }
  | { op: "retry" }
  | { op: "refresh" }
  | { op: "delete"; id: string }
  | { op: "select"; id: string }
  | { op: "deselect" }
  | { op: "openStale" };

interface Props {
  seed: TranscriptSession[];
  query: string;
  selectedId: string | null;
}

type HistoryHook = ReturnType<typeof useHistoryHook>;

interface App {
  props: Props;
  hook: RenderHookResult<HistoryHook, Props>;
}

interface Snap {
  ids: string[];
  hasMore: boolean;
  loading: boolean;
  error: string;
  query: string;
  selectedId: string | null;
  backendIds: string[];
  matchIds: string[];
}

/** Ids deleted by the app; a stale History request can point at one of them. */
let removed: string[] = [];
/** The hook's report of a selection that no longer exists; App clears it. */
let pendingMissing: string | null = null;
const reportMissing = (sessionId: string) => {
  pendingMissing = sessionId;
};

const history = host<App, Act, string, Snap>({
  open: async () => {
    database = Array.from({ length: 130 }, (_, index) => session(index));
    removed = [];
    pendingMissing = null;
    const props: Props = { seed: database, query: "", selectedId: null };
    const hook = renderHook(
      (p: Props) => useHistoryHook(p.seed, p.query, p.selectedId, reportMissing),
      { initialProps: props },
    );
    await act(async () => {});
    return { props, hook };
  },
  act: async (app, action) => {
    const rerender = async (next: Props) => {
      app.props = next;
      await act(async () => {
        app.hook.rerender(next);
      });
    };
    const refresh = () => rerender({ ...app.props, seed: database.map((row) => ({ ...row })) });
    switch (action.op) {
      case "search":
        await rerender({ ...app.props, query: action.query });
        break;
      case "select":
        await rerender({ ...app.props, selectedId: action.id });
        break;
      case "deselect":
        await rerender({ ...app.props, selectedId: null });
        break;
      case "loadMore":
        await act(async () => {
          await app.hook.result.current.loadMore();
        });
        break;
      case "retry":
        await act(async () => {
          app.hook.result.current.retry();
        });
        break;
      case "refresh":
        await refresh();
        break;
      case "delete":
        database = database.filter((row) => row.id !== action.id);
        removed.push(action.id);
        await rerender({
          ...app.props,
          seed: database.map((row) => ({ ...row })),
          selectedId: app.props.selectedId === action.id ? null : app.props.selectedId,
        });
        break;
      case "openStale":
        // A History request arrives for a recording that was already deleted;
        // the panel clears its search before revealing the requested row.
        await rerender({ ...app.props, query: "", selectedId: removed.at(-1) ?? "s999" });
        break;
    }
    // App clears a selection the hook reports as absent.
    if (pendingMissing !== null) {
      const missing = pendingMissing;
      pendingMissing = null;
      if (app.props.selectedId === missing) {
        await rerender({ ...app.props, selectedId: null });
      }
    }
    return action.op;
  },
  observe: (app) => ({
    ids: app.hook.result.current.sessions.map((row) => row.id),
    hasMore: app.hook.result.current.hasMore,
    loading: app.hook.result.current.loading,
    error: app.hook.result.current.error,
    query: app.props.query,
    selectedId: app.props.selectedId,
    backendIds: database.map((row) => row.id),
    matchIds: matchingIds(app.props.query),
  }),
});

export default test<
  Act,
  { retryRequested: boolean; deletedSelected: boolean; openedStale: boolean },
  { history: typeof history }
>({
  id: "history-pagination",
  description: "History search pagination keeps every matching recording reachable",
  maxSteps: 10,
  hosts: { history },
  state: () => ({ retryRequested: false, deletedSelected: false, openedStale: false }),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.history;
    const options: Choice<Act>[] = [
      choice<Act>({ op: "search", query: "" }),
      choice<Act>({ op: "search", query: "meeting" }),
      choice<Act>({ op: "search", query: "row 12" }),
      choice<Act>({ op: "search", query: "nothing-matches" }),
      choice<Act>({ op: "refresh" }),
      choice<Act>({ op: "openStale" }, 2),
    ];
    if (snap.hasMore && !snap.loading) options.push(choice<Act>({ op: "loadMore" }));
    if (snap.error && !snap.loading) options.push(choice<Act>({ op: "retry" }));
    if (snap.ids.length > 0) {
      options.push(choice<Act>({ op: "delete", id: snap.ids[0] }));
      options.push(choice<Act>({ op: "select", id: snap.ids[snap.ids.length - 1] }, 3));
    }
    if (snap.selectedId) {
      options.push(choice<Act>({ op: "delete", id: snap.selectedId }, 3));
      options.push(choice<Act>({ op: "deselect" }));
    }
    if (snap.query !== "" && snap.backendIds.includes("s129")) {
      options.push(choice<Act>({ op: "select", id: "s129" }, 2));
    }
    return options;
  },
  act(w, action) {
    w.state.retryRequested = action.op === "retry";
    w.state.deletedSelected =
      action.op === "delete" && action.id === w.snapshots.history.selectedId;
    w.state.openedStale = action.op === "openStale";
    w.hosts.history.send(action);
  },
  reply(w, sent, reply) {
    expect(reply, "reply-ack").toEqual(sent.action.op);
  },
  check(w) {
    const snap = w.snapshots.history;
    expect(snap.loading, "history-settles").toEqual(false);
    if (w.state.deletedSelected) {
      expect(snap.selectedId, "deleting-the-opened-recording-clears-selection").toEqual(null);
      expect(snap.error, "deleting-the-opened-recording-shows-no-error").toEqual("");
    }
    if (w.state.openedStale) {
      expect(snap.selectedId, "missing-selection-is-dropped").toEqual(null);
      expect(snap.error, "missing-selection-is-not-a-retryable-error").toEqual("");
    }
    if (w.state.retryRequested) {
      expect(snap.error, "retry-clears-the-error").toEqual("");
    }
    expect(new Set(snap.ids).size, "no-duplicate-rows").toEqual(snap.ids.length);
    if (snap.error === "") {
      for (const id of snap.ids) {
        assert(snap.backendIds.includes(id), "visible-row-comes-from-database", id);
      }
    }
    const ordered = snap.ids.filter((id) => id !== snap.selectedId);
    for (let index = 1; index < ordered.length; index += 1) {
      assert(
        snap.backendIds.indexOf(ordered[index - 1]) < snap.backendIds.indexOf(ordered[index]),
        "rows-stay-newest-first",
        ordered.join(","),
      );
    }
    if (!snap.loading && !snap.hasMore && snap.error === "") {
      const byDatabaseOrder = (a: string, b: string) =>
        snap.backendIds.indexOf(a) - snap.backendIds.indexOf(b);
      expect([...snap.ids].sort(byDatabaseOrder), "fully-paged-matches-every-row").toEqual(
        [...snap.matchIds].sort(byDatabaseOrder),
      );
    }
  },
});
