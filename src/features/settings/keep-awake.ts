import { IS_WINDOWS, isWeb } from "@/lib/platform";

/** Whether the host can hold off idle sleep (src-tauri/src/keep_awake.rs):
 *  Windows and macOS. Not in a browser: its platform says nothing about the
 *  computer the runs are on. */
export const CAN_KEEP_AWAKE = !isWeb && (IS_WINDOWS || navigator.platform.includes("Mac"));
