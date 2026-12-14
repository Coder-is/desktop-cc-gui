import { describe, expect, it } from "vitest";
import { filterEngineOptions, orderEngineOptions, withCliLifecycle } from "./engine-options";
import type { EngineInfo } from "@/lib/ipc";

function engine(id: string, over: Partial<EngineInfo> = {}): EngineInfo {
  return { id, enabled: true, available: true, ...over } as EngineInfo;
}

const t = (key: string) => key;

describe("filterEngineOptions", () => {
  it("drops disabled engines entirely", () => {
    const out = filterEngineOptions(
      [engine("omp"), engine("claude", { enabled: false })],
      null,
      t,
    );
    expect(out.map((o) => o.id)).toEqual(["omp"]);
  });

  it("drops engines the local binary probe marks uninstalled", () => {
    const out = filterEngineOptions(
      [engine("omp", { available: false }), engine("claude")],
      null,
      t,
    );
    expect(out.map((o) => o.id)).toEqual(["claude"]);
  });

  it("WSL 工作区:只列发行版内探到的引擎,可用态按探针而非本机", () => {
    const out = filterEngineOptions(
      // 本机都没装(available=false),但发行版里探到 omp
      [engine("omp", { available: false }), engine("claude", { available: false })],
      ["omp"],
      t,
    );
    expect(out.map((o) => o.id)).toEqual(["omp"]);
    expect(out[0]?.available).toBe(true);
    expect(out[0]?.disabled).toBe(false);
  });
});

describe("orderEngineOptions", () => {
  const options = (ids: string[]) =>
    filterEngineOptions(ids.map((id) => engine(id)), null, t);

  it("follows the settings rail drag order, keyed cli:<id>", () => {
    const out = orderEngineOptions(options(["claude", "omp", "kimi"]), [
      "cli:kimi",
      "cli:claude",
    ]);
    expect(out.map((o) => o.id)).toEqual(["kimi", "claude", "omp"]);
  });

  it("keeps registry order when no preference is stored", () => {
    const out = orderEngineOptions(options(["omp", "claude"]), []);
    expect(out.map((o) => o.id)).toEqual(["omp", "claude"]);
  });
});

describe("withCliLifecycle", () => {
  const update = { kind: "update" as const, version: "0.177.4", attention: true };
  const install = { kind: "install" as const, version: null, attention: true };

  it("puts updates on installed rows and appends install rows for missing CLIs", () => {
    const engines = [engine("codex"), engine("claude", { available: false })];
    const listed = filterEngineOptions(engines, null, t);
    const out = withCliLifecycle(listed, engines, { codex: update, claude: install }, null, t);
    expect(out.map((o) => [o.id, o.lifecycle?.kind, o.available])).toEqual([
      ["codex", "update", true],
      ["claude", "install", false],
    ]);
    // The install row stays clickable: it is how the user installs.
    expect(out[1]?.disabled).toBe(false);
  });

  it("adds no install rows in a workspace whose engines run on another host", () => {
    const engines = [engine("codex", { available: false }), engine("claude", { available: false })];
    const listed = filterEngineOptions(engines, ["codex"], t);
    const out = withCliLifecycle(listed, engines, { claude: install }, ["codex"], t);
    expect(out.map((o) => o.id)).toEqual(["codex"]);
  });

  it("leaves the tab/send choice alone (filterEngineOptions never lists missing CLIs)", () => {
    const engines = [engine("claude", { available: false })];
    expect(filterEngineOptions(engines, null, t)).toEqual([]);
  });
});
