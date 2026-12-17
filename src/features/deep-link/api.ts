/**
 * ccgui:// deep links (src-tauri/src/deep_link.rs): the backend validates and
 * parses each opened link, queues it and tells the main window; this module
 * pulls the queue and acknowledges a link once its confirmation dialog is
 * closed. Both commands answer the main desktop window only — the web bridge
 * does not dispatch them and the event is not broadcast to web clients.
 */
import type { UnlistenFn } from "@tauri-apps/api/event";
import { invoke, listen } from "@/lib/transport";

/** Engines a `channel` link may target (deep_link.rs CHANNEL_ENGINES). */
export type DeepLinkEngine = "claude" | "codex" | "grok" | "agy" | "kimi" | "codebuddy";

export interface CcplLoginLink {
  action: "ccpl-login";
  baseUrl: string;
  token: string;
  /** Display-only name shown in the dialog. */
  name?: string;
}

export interface ChannelLink {
  action: "channel";
  engine: DeepLinkEngine;
  name: string;
  baseUrl: string;
  apiKey: string;
  model?: string;
  remark?: string;
}

export type DeepLinkRequest = CcplLoginLink | ChannelLink;

/** Highlighted in the dialog, never blocking (deep_link.rs DeepLinkRisk). */
export type DeepLinkRisk = "insecureHttp" | "privateHost" | "nameHostMismatch";

/** Why a link was refused (deep_link.rs RejectCode). */
export type DeepLinkRejectCode =
  | "tooLong"
  | "malformed"
  | "unsupportedVersion"
  | "unknownAction"
  | "duplicateParam"
  | "missingParam"
  | "valueTooLong"
  | "controlCharacter"
  | "invalidUrl"
  | "unsupportedScheme"
  | "invalidToken"
  | "invalidValue"
  | "unknownEngine";

export interface DeepLinkRejection {
  code: DeepLinkRejectCode;
  /** One of the documented parameter names, when the fault is in one. */
  param?: string;
}

/** One opened link waiting for the user: parsed (`request` + `risks`) or refused (`error`). */
export interface PendingDeepLink {
  id: number;
  request?: DeepLinkRequest;
  risks?: DeepLinkRisk[];
  error?: DeepLinkRejection;
  /** ccpl-login only: the signed-in account this link would replace (another
   *  server or token). Computed from the local account file on every pull. */
  replacesAccount?: { baseUrl: string; username: string };
}

export const DEEP_LINK_PENDING_EVENT = "deep-link://pending";

export const deepLinkApi = {
  /** Every queued link, oldest first. Reading does not remove them. */
  pending: () => invoke<PendingDeepLink[]>("deep_link_pending"),
  /** Drop a link whose dialog was closed (confirmed or cancelled). */
  ack: (id: number) => invoke<void>("deep_link_ack", { id }),
  /** Fires (without data) whenever the backend queued a new link. */
  onPending: (cb: () => void): Promise<UnlistenFn> =>
    listen<null>(DEEP_LINK_PENDING_EVENT, () => cb()),
};
