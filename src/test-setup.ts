const store = new Map<string, string>();

const mockStorage: Storage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => {
    store.set(key, String(value));
  },
  removeItem: (key: string) => {
    store.delete(key);
  },
  clear: () => {
    store.clear();
  },
  get length() {
    return store.size;
  },
  key: (index: number) => Array.from(store.keys())[index] ?? null,
};

let needsPolyfill = false;
try {
  if (typeof globalThis.localStorage === "undefined" || typeof globalThis.localStorage.getItem !== "function") {
    needsPolyfill = true;
  } else {
    globalThis.localStorage.getItem("test");
  }
} catch {
  needsPolyfill = true;
}

if (needsPolyfill) {
  Object.defineProperty(globalThis, "localStorage", {
    value: mockStorage,
    writable: true,
    configurable: true,
  });
  if (typeof window !== "undefined") {
    Object.defineProperty(window, "localStorage", {
      value: mockStorage,
      writable: true,
      configurable: true,
    });
  }
}

// jsdom has no Tauri, so any test that imports ipc.ts opens the web bridge,
// whose reconnect timer would fire after the environment is torn down
// ("location is not defined"). Tear it down at the end of every test file.
// Files that vi.mock the transport get the mock here; a missing export on a
// mock factory throws, hence the try.
import { afterAll } from "vitest";

afterAll(async () => {
  try {
    const transport = await import("@/lib/transport");
    transport.disposeWebBridgeForTests?.();
  } catch {
    // Mocked transport without the helper: nothing real to dispose.
  }
});
