import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { compactLitellm, OFFICIAL_PRICES, withOfficialPrices } from "../scripts/build-model-prices.mjs";

const readJson = (path: string) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));

/** [input, output, cache read, cache write] */
type Row = [number, number, number | null, number | null];
const snapshot = readJson("src-tauri/resources/pricing/model-prices.json") as {
  snapshotDate: string;
  models: Record<string, Row>;
  longContext: Record<string, [number, ...Row][]>;
};
const perToken = (perMillion: (number | null)[]) => perMillion.map((price) => (price === null ? null : price / 1e6));
function assertRates(actual: (number | null)[] | undefined, expected: (number | null)[], what: string) {
  assert.ok(actual, `${what} is missing`);
  expected.forEach((price, index) => {
    const got = actual[index];
    if (price === null) assert.equal(got, null, `${what} #${index}`);
    else assert.ok(got !== null && Math.abs(got - price) <= price * 1e-9, `${what} #${index}: ${got} instead of ${price}`);
  });
}

test("the build script reads LiteLLM's table the way the app does", () => {
  // The Rust half is `litellm_sample_compacts_as_in_the_build_script`.
  assert.deepEqual(
    compactLitellm(readJson("tests/fixtures/litellm-sample.json")),
    readJson("tests/fixtures/litellm-sample.compact.json"),
  );
});

test("official prices fill gaps and never override a price LiteLLM lists", () => {
  const listed = {
    // Same price as the vendor's page, cache rate left out.
    "zai/glm-4.5": [6e-7, 0.0000022, null, null],
    // Repriced since the page was read: LiteLLM is newer.
    "minimax/MiniMax-M4": [4e-7, 0.0000015, null, null],
  };
  const longContext = { "zai/glm-4.5": [[128000, 0.0000012, 0.0000044, null, null]] };
  const { models, longContext: long } = withOfficialPrices({ models: listed, longContext });
  assert.deepEqual(models["zai/glm-4.5"], [6e-7, 0.0000022, 1.1e-7, 0]);
  assert.deepEqual(models["minimax/MiniMax-M4"], [4e-7, 0.0000015, null, null]);
  assert.deepEqual(models["claude-opus-4-1"], [0.000015, 0.000075, 0.0000015, 0.00001875]);
  assert.deepEqual(long, longContext);
  assert.deepEqual(Object.keys(models), Object.keys(models).sort());
});

test("the bundled snapshot carries the official prices the vendors publish", () => {
  for (const [id, perMillion] of Object.entries(OFFICIAL_PRICES)) {
    assertRates(snapshot.models[id], perToken(perMillion), id);
  }
  // Read from the vendors' own pages on 2026-12-29: platform.claude.com,
  // developers.openai.com, aistudio.google.com. Re-read them when a refreshed
  // snapshot fails here — the prices changed.
  const official: Record<string, { base: Row; above?: [number, ...Row] }> = {
    "claude-fable-5-2": { base: [8, 40, 0.2, 10] },
    "claude-opus-5-6": { base: [4, 20, 0.2, 5] },
    "claude-opus-5-5": { base: [4, 20, 0.2, 5] },
    "claude-opus-4-8": { base: [5, 25, 0.5, 6.25] },
    "claude-sonnet-5-6": { base: [2, 10, 0.1, 2.5] },
    "claude-haiku-5-5": { base: [0.1, 0.5, 0.01, 0.125], above: [100_000, 0.5, 2.5, 0.05, 0.625] },
    "gpt-6.3-astra": { base: [8, 40, 0.4, 10], above: [272_000, 16, 60, 0.8, 20] },
    "gpt-6.2-sol": { base: [2, 10, 0.1, 2.5], above: [272_000, 4, 15, 0.2, 5] },
    "gpt-6.1-terra": { base: [1, 5, 0.05, 1.25], above: [272_000, 2, 7.5, 0.1, 2.5] },
    "gpt-6-luna": { base: [0.1, 0.5, 0.01, 0.125], above: [272_000, 0.2, 0.75, 0.02, 0.25] },
    "gemini/gemini-4-carbon": { base: [4, 20, 0.2, null] },
    "gemini/gemini-3.1-pro-preview": { base: [2, 12, 0.2, null], above: [200_000, 4, 18, 0.4, null] },
  };
  for (const [id, { base, above }] of Object.entries(official)) {
    assertRates(snapshot.models[id], perToken(base), id);
    const tiers = snapshot.longContext[id] ?? [];
    assert.equal(tiers.length, above ? 1 : 0, `${id} long-prompt tiers`);
    if (above) {
      assert.equal(tiers[0][0], above[0], `${id} long-prompt limit`);
      assertRates(tiers[0].slice(1), perToken(above.slice(1)), `${id} above ${above[0]}`);
    }
  }
});
