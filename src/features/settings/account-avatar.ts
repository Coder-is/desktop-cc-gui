import { useSyncExternalStore } from "react";
import { writeStored } from "@/lib/storage";

/**
 * The user's own avatar picture (设置 → 账号 → 更换头像). Local to this
 * device: the image is re-encoded to a small square in the browser and kept
 * in localStorage — it is never uploaded, and the ccpl server knows nothing
 * about it. Without one, the avatar falls back to the name's initials.
 */

export const ACCOUNT_AVATAR_KEY = "ccgui-next.account.avatar:v1";
/** Rendered size of the stored square, in pixels (2× the 64px profile badge). */
export const AVATAR_PIXELS = 128;
/** Refuse huge picks before decoding them. */
export const MAX_AVATAR_FILE_BYTES = 10 * 1024 * 1024;
/** A re-encoded 128px image is a few dozen KB; anything far larger in storage is not ours. */
const MAX_STORED_CHARS = 400_000;
const STORED_PATTERN = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

const CHANGED_EVENT = "ccgui-next:account-avatar:changed";

function read(): string | null {
  try {
    const raw = localStorage.getItem(ACCOUNT_AVATAR_KEY);
    return raw && raw.length <= MAX_STORED_CHARS && STORED_PATTERN.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

let snapshot: string | null = typeof window === "undefined" ? null : read();
const listeners = new Set<() => void>();
function refresh() {
  snapshot = read();
  for (const listener of listeners) listener();
}
if (typeof window !== "undefined") {
  window.addEventListener(CHANGED_EVENT, refresh);
  // Another window of the app changed it.
  window.addEventListener("storage", (event) => {
    if (event.key === ACCOUNT_AVATAR_KEY || event.key === null) refresh();
  });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The stored picture as a data URL, or null for the initials badge. */
export function useAccountAvatarImage(): string | null {
  return useSyncExternalStore(subscribe, () => snapshot, () => null);
}

export function setAccountAvatarImage(dataUrl: string | null): void {
  if (dataUrl === null) {
    try {
      localStorage.removeItem(ACCOUNT_AVATAR_KEY);
    } catch {
      // Storage unavailable: nothing was stored either.
    }
  } else {
    if (!STORED_PATTERN.test(dataUrl) || dataUrl.length > MAX_STORED_CHARS) {
      throw new Error("invalid avatar image");
    }
    writeStored(ACCOUNT_AVATAR_KEY, dataUrl);
    if (read() !== dataUrl) throw new Error("avatar could not be saved");
  }
  window.dispatchEvent(new CustomEvent(CHANGED_EVENT));
}

export type AvatarError = "not-image" | "too-large" | "unreadable";

/**
 * Decode a picked image and re-encode it as a centre-cropped square. Going
 * through a canvas means only pixels are kept: no metadata (EXIF location),
 * no SVG markup. WebP where the engine can encode it, else PNG.
 */
export async function avatarFromFile(file: File): Promise<string> {
  if (!file.type.startsWith("image/") || file.type === "image/svg+xml") throw avatarError("not-image");
  if (file.size > MAX_AVATAR_FILE_BYTES) throw avatarError("too-large");
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw avatarError("unreadable");
  }
  try {
    const side = Math.min(bitmap.width, bitmap.height);
    if (!side) throw avatarError("unreadable");
    const canvas = document.createElement("canvas");
    canvas.width = AVATAR_PIXELS;
    canvas.height = AVATAR_PIXELS;
    const context = canvas.getContext("2d");
    if (!context) throw avatarError("unreadable");
    context.imageSmoothingQuality = "high";
    context.drawImage(
      bitmap,
      (bitmap.width - side) / 2,
      (bitmap.height - side) / 2,
      side,
      side,
      0,
      0,
      AVATAR_PIXELS,
      AVATAR_PIXELS,
    );
    const webp = canvas.toDataURL("image/webp", 0.9);
    return webp.startsWith("data:image/webp") ? webp : canvas.toDataURL("image/png");
  } finally {
    bitmap.close();
  }
}

function avatarError(code: AvatarError): Error & { code: AvatarError } {
  return Object.assign(new Error(code), { code });
}

export function avatarErrorCode(error: unknown): AvatarError {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "not-image" || code === "too-large" ? code : "unreadable";
}
