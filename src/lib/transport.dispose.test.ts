import { afterEach, describe, expect, it, vi } from "vitest";

// Under jsdom there is no Tauri, so importing ipc.ts opens the web bridge.
// When its socket closes it schedules a reconnect; if that timer outlives the
// test file it fires after jsdom is torn down ("location is not defined").
class FakeSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static last: FakeSocket | null = null;
  readyState = FakeSocket.CONNECTING;
  binaryType = "";
  onopen: (() => void) | null = null;
  onmessage: ((e: unknown) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeSocket.last = this;
  }
  close() {
    this.readyState = 3;
  }
}

describe("web bridge teardown", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("disposeWebBridgeForTests cancels the pending reconnect", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeSocket);
    const transport = await import("./transport");
    expect(transport.isWeb).toBe(true);

    void transport.listen("settings://changed", () => {});
    const socket = FakeSocket.last!;
    socket.onclose?.();
    expect(vi.getTimerCount()).toBe(1);

    transport.disposeWebBridgeForTests();
    expect(vi.getTimerCount()).toBe(0);

    // A later call after dispose makes a fresh bridge rather than reviving
    // the disposed one.
    FakeSocket.last = null;
    void transport.listen("settings://changed", () => {});
    expect(FakeSocket.last).not.toBeNull();
    transport.disposeWebBridgeForTests();
  });
});
