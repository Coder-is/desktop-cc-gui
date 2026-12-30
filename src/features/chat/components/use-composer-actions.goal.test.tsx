import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import { useCodexGoals } from "../codex-goal";
import { sessionKey, useChatStore, type ActiveSession } from "../store";
import { EMPTY_SESSION } from "../store/stream";
import { useComposerActions } from "./use-composer-actions";

vi.mock("@/lib/ipc", async (original) => ({
  ...(await original<typeof import("@/lib/ipc")>()),
  ipc: {},
}));
vi.mock("@/lib/events", () => ({
  listenEngineEvents: vi.fn(async () => () => {}),
  listenSessionsChanged: vi.fn(async () => () => {}),
  listenComputerUseEscape: vi.fn(async () => () => {}),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const send = vi.fn(async () => {});
const clearImages = vi.fn();
let submit: (value: string) => void;
let container: HTMLDivElement;
let root: Root;

function Harness({ active, images }: { active: ActiveSession; images: string[] }) {
  ({ submit } = useComposerActions({
    active,
    sessionKey: sessionKey(active.engine, active.sessionId, active.workspacePath),
    streaming: false,
    images,
    clearImages,
    importImageFiles: () => {},
    supportsImages: true,
    composerInputRef: { current: null },
  }));
  return null;
}

const TAB: ActiveSession = { engine: "codex", sessionId: "s-1", workspacePath: "/tmp/ws" };
const enter = async (value: string, active = TAB, images: string[] = []) => {
  const key = sessionKey(active.engine, active.sessionId, active.workspacePath);
  await act(async () => {
    useChatStore.setState({ drafts: { [key]: value }, bySession: { [key]: EMPTY_SESSION } });
    root.render(<Harness active={active} images={images} />);
  });
  await act(async () => submit(value));
  const state = useChatStore.getState();
  return { draft: state.drafts[key] ?? "", error: state.bySession[key]?.error };
};

beforeEach(async () => {
  await i18n.changeLanguage("zh");
  vi.clearAllMocks();
  useCodexGoals.setState({ byKey: {}, runs: {}, forms: {} });
  useChatStore.setState({ send, active: TAB, engines: [], permission: "auto", streamingByKey: {} });
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
});

it("starts the goal typed into the composer", async () => {
  expect(await enter("/goal ship it")).toEqual({ draft: "", error: null });
  expect(send).toHaveBeenCalledExactlyOnceWith(
    "/goal ship it",
    [],
    { goal: { action: "start", objective: "ship it" } },
    TAB,
  );
});

it("opens the form for a bare /goal, in a new conversation too", async () => {
  const fresh = { ...TAB, sessionId: null };
  expect((await enter("/goal", fresh)).draft).toBe("");
  expect(Object.keys(useCodexGoals.getState().forms)).toEqual(["new:codex:/tmp/ws"]);
  expect(send).not.toHaveBeenCalled();
});

it("leaves a goal that cannot start in the composer, with its images", async () => {
  const kept = await enter("/goal ship it", TAB, ["/tmp/a.png"]);
  expect(kept.draft).toBe("/goal ship it");
  expect(kept.error).toContain("不能带图片");
  expect(clearImages).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("hands the same words to any other CLI as they are", async () => {
  const claude = { ...TAB, engine: "claude" };
  await enter("/goal ship it", claude);
  expect(send).toHaveBeenCalledExactlyOnceWith("/goal ship it", [], undefined, claude);
});
