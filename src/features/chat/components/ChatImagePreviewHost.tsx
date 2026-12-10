import { useSyncExternalStore } from "react";
import { ImageLightbox } from "@/components/base/image-lightbox";
import {
  closeChatImagePreview,
  currentChatImagePreview,
  subscribeChatImagePreview,
} from "../chat-image-preview";

/**
 * Renders the transcript's in-place image preview (chat-image-preview.ts).
 * Mounted once at the app root. Keyed by the picture, so opening another
 * one while a preview shows starts again at fit zoom.
 */
export function ChatImagePreviewHost() {
  const preview = useSyncExternalStore(subscribeChatImagePreview, currentChatImagePreview);
  if (!preview) return null;
  return (
    <ImageLightbox
      key={preview.src}
      src={preview.src}
      name={preview.name}
      onClose={closeChatImagePreview}
    />
  );
}
