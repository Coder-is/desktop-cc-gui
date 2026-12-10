import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import {
  closeChatImagePreview,
  currentChatImagePreview,
  showChatImagePreview,
} from "../chat-image-preview";
import { ChatImagePreviewHost } from "./ChatImagePreviewHost";

// jsdom has no dialog modal support; the lightbox calls showModal on mount.
HTMLDialogElement.prototype.showModal = vi.fn();

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SRC = "data:image/png;base64,iVBORw0KGgo=";

describe("ChatImagePreviewHost", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await i18n.changeLanguage("zh");
    closeChatImagePreview();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root.render(<ChatImagePreviewHost />));
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    closeChatImagePreview();
  });

  const dialog = () => container.querySelector("dialog");

  it("opens the picture in place and closes on a click outside it", () => {
    expect(dialog()).toBeNull();
    act(() => showChatImagePreview({ src: SRC, name: "captcha.png" }));
    expect(dialog()).not.toBeNull();
    expect(container.querySelector("img")?.getAttribute("alt")).toBe("captcha.png");
    expect(container.textContent).toContain("captcha.png");

    // A press on the backdrop (the dialog itself, outside the picture).
    act(() => {
      dialog()!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(dialog()).toBeNull();
    expect(currentChatImagePreview()).toBeNull();
  });

  it("closes from the × button", () => {
    act(() => showChatImagePreview({ src: SRC, name: "captcha.png" }));
    const close = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${i18n.t("chat.closePreview")}"]`,
    );
    expect(close).not.toBeNull();
    act(() => close!.click());
    expect(dialog()).toBeNull();
    expect(currentChatImagePreview()).toBeNull();
  });
});
