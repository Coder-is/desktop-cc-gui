import Gauge from "lucide-react/dist/esm/icons/gauge";
import GitMerge from "lucide-react/dist/esm/icons/git-merge";
import Route from "lucide-react/dist/esm/icons/route";
import ShieldCheck from "lucide-react/dist/esm/icons/shield-check";
import ShieldHalf from "lucide-react/dist/esm/icons/shield-half";
import type { ComposerPermissionOption } from "./permission-menu";

/** The permission modes, in menu order. Auto is the default. */
export const COMPOSER_PERMISSIONS: ComposerPermissionOption[] = [
  {
    id: "auto",
    labelKey: "permissionAuto",
    descriptionKey: "permissionAutoDesc",
    icon: Gauge,
  },
  {
    // 帮我批准: the CLI's own review decides (Claude's auto mode, Codex's
    // auto_review subagent, Antigravity's Auto mode). Engines that cannot
    // honor it leave it out of EngineInfo.permissions and it greys out.
    id: "smart",
    labelKey: "permissionSmart",
    descriptionKey: "permissionSmartDesc",
    icon: ShieldHalf,
  },
  {
    id: "manual",
    labelKey: "permissionManual",
    descriptionKey: "permissionManualDesc",
    icon: GitMerge,
    flip: true,
  },
  {
    id: "plan",
    labelKey: "permissionPlan",
    descriptionKey: "permissionPlanDesc",
    icon: Route,
    flip: true,
  },
  {
    id: "bypass",
    labelKey: "permissionBypass",
    descriptionKey: "permissionBypassDesc",
    icon: ShieldCheck,
  },
];
