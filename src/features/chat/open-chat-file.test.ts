import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FileContent } from "@/lib/ipc";
import { closeChatImagePreview, currentChatImagePreview } from "./chat-image-preview";
import { openChatFilePath } from "./open-chat-file";

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(async (raw: string, _workspace: string): Promise<string | null> => raw),
  readFile: vi.fn(async (_path: string): Promise<FileContent> => {
    throw new Error("unexpected read");
  }),
  openFile: vi.fn(async (_path: string) => {}),
}));

vi.mock("./file-link-resolution", () => ({ resolveChatFileLink: mocks.resolve }));
vi.mock("@/lib/ipc", () => ({ ipc: { readFile: mocks.readFile } }));
vi.mock("@/features/files/store", () => ({
  useFilesStore: { getState: () => ({ openFile: mocks.openFile }) },
}));

const WS = "/ws";

function image(dataUrl: string): FileContent {
  return { kind: "image", text: null, dataUrl, truncated: false };
}

/** openChatFilePath is fire-and-forget: let its resolve → read → show chain run. */
async function settle() {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  closeChatImagePreview();
  mocks.resolve.mockReset();
  mocks.resolve.mockImplementation(async (raw) => `${WS}/${raw}`);
  mocks.readFile.mockReset();
  mocks.openFile.mockReset();
});

describe("openChatFilePath", () => {
  it("previews a picture over the conversation instead of opening an editor tab", async () => {
    mocks.readFile.mockResolvedValueOnce(image("data:image/png;base64,AAAA"));
    openChatFilePath("shots/Captcha.PNG", WS);
    await settle();
    expect(mocks.readFile).toHaveBeenCalledWith("/ws/shots/Captcha.PNG");
    expect(currentChatImagePreview()).toEqual({ src: "data:image/png;base64,AAAA", name: "Captcha.PNG" });
    expect(mocks.openFile).not.toHaveBeenCalled();
  });

  it("opens everything else in the editor without reading it first", async () => {
    openChatFilePath("src/app.ts", WS);
    // SVG stays in the editor too: the transcript never renders SVG inline.
    openChatFilePath("assets/logo.svg", WS);
    await settle();
    expect(mocks.readFile).not.toHaveBeenCalled();
    expect(mocks.openFile.mock.calls).toEqual([["/ws/src/app.ts"], ["/ws/assets/logo.svg"]]);
    expect(currentChatImagePreview()).toBeNull();
  });

  it("falls back to the editor tab when the picture cannot be previewed", async () => {
    // Over the reader's 5 MB image limit: the editor tab says so.
    mocks.readFile.mockRejectedValueOnce(new Error("image exceeds 5MB preview limit"));
    openChatFilePath("big.png", WS);
    await settle();
    // The reader did not return a picture after all.
    mocks.readFile.mockResolvedValueOnce({ kind: "binary", text: null, dataUrl: null, truncated: false });
    openChatFilePath("odd.jpg", WS);
    await settle();
    expect(mocks.openFile.mock.calls).toEqual([["/ws/big.png"], ["/ws/odd.jpg"]]);
    expect(currentChatImagePreview()).toBeNull();
  });

  it("shows the newest picture when an earlier read finishes last", async () => {
    let finishFirst: (content: FileContent) => void = () => {};
    mocks.readFile
      .mockImplementationOnce(() => new Promise((resolve) => (finishFirst = resolve)))
      .mockResolvedValueOnce(image("data:image/png;base64,BBBB"));
    openChatFilePath("a.png", WS);
    await settle();
    openChatFilePath("b.png", WS);
    await settle();
    finishFirst(image("data:image/png;base64,AAAA"));
    await settle();
    expect(currentChatImagePreview()).toEqual({ src: "data:image/png;base64,BBBB", name: "b.png" });
    // The superseded click neither shows nor falls back to an editor tab.
    expect(mocks.openFile).not.toHaveBeenCalled();
  });

  it("drops a slow picture once the user has opened something else", async () => {
    let failFirst: (error: Error) => void = () => {};
    mocks.readFile.mockImplementationOnce(
      () => new Promise<FileContent>((_resolve, reject) => (failFirst = reject)),
    );
    openChatFilePath("huge.png", WS);
    await settle();
    openChatFilePath("src/app.ts", WS);
    await settle();
    failFirst(new Error("image exceeds 5MB preview limit"));
    await settle();
    // The fallback tab must not steal focus from the newer click's tab.
    expect(mocks.openFile.mock.calls).toEqual([["/ws/src/app.ts"]]);
    expect(currentChatImagePreview()).toBeNull();
  });

  it("does nothing for a path that does not resolve", async () => {
    mocks.resolve.mockResolvedValueOnce(null);
    openChatFilePath("~/secret.png", WS);
    await settle();
    expect(mocks.readFile).not.toHaveBeenCalled();
    expect(mocks.openFile).not.toHaveBeenCalled();
    expect(currentChatImagePreview()).toBeNull();
  });
});
