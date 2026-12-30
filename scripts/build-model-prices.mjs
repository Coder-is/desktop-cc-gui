#!/usr/bin/env node
// Builds the bundled model price snapshot used by the usage statistics data
// layer (src-tauri/src/usage_stats/pricing.rs).
//
//   node scripts/build-model-prices.mjs [--input <litellm.json>] [--out <path>]
//
// Downloads LiteLLM's public price table (download only, nothing is uploaded)
// and writes a compact snapshot, values in USD per token:
//   { "source": "litellm", "snapshotDate": "YYYY-MM-DD",
//     "models": { "<id>": [input, output, cacheRead|null, cacheWrite|null] },
//     "longContext": { "<id>": [[above, input, output, cacheRead|null, cacheWrite|null], …] } }
// `longContext` holds the rates of a request whose prompt (cached tokens
// included) passes `above` tokens; the vendors bill the whole request at them.
//
// `compactLitellm` must give the same result as `pricing::compact_litellm` in
// Rust, which builds the online copy: tests/fixtures/litellm-sample.json pins
// both. Rates LiteLLM leaves out are filled in from `OFFICIAL_PRICES`.

import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SOURCE_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
// Text-generation modes. "responses" carries OpenAI's Responses-API-only
// models (gpt-5-codex, gpt-5.1-codex, o3-pro …) that Codex CLI reports.
const TEXT_MODES = new Set(["chat", "completion", "responses"]);
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 60_000;

/**
 * Prices the vendors publish but LiteLLM's table leaves out. Without them these
 * models have no price, borrow a reseller's, or cost cached tokens at the full
 * input rate. USD per million tokens as printed on the vendor's page:
 * [input, output, cache read, cache write]. LiteLLM wins as soon as it lists
 * the id itself; re-read the pages when refreshing the snapshot.
 */
export const OFFICIAL_PRICES = {
  // https://platform.claude.com/docs/en/about-claude/pricing (2026-12-29)
  "claude-opus-4-1": [15, 75, 1.5, 18.75],
  "claude-opus-4": [15, 75, 1.5, 18.75],
  "claude-sonnet-4": [3, 15, 0.3, 3.75],
  // https://docs.z.ai/guides/overview/pricing (2026-12-29)
  "zai/glm-5.3-flashx": [0.37, 1.25, 0.075, 0],
  "zai/glm-4.7-flashx": [0.07, 0.4, 0.01, 0],
  "zai/glm-4.5": [0.6, 2.2, 0.11, 0],
  "zai/glm-4.5-x": [2.2, 8.9, 0.45, 0],
  "zai/glm-4.5-air": [0.2, 1.1, 0.03, 0],
  "zai/glm-4.5-airx": [1.1, 4.5, 0.22, 0],
  // https://platform.minimax.io/docs/guides/pricing-paygo (2026-12-29)
  "minimax/MiniMax-M4": [0.8, 3.1, 0.05, null],
  "minimax/MiniMax-M4-Highspeed": [1.6, 6.2, 0.1, null],
  // https://platform.kimi.ai/docs/pricing/chat (2026-12-29)
  "moonshot/kimi-k3.2-flash": [0.3, 1.2, 0.006, 0.3],
  // https://mimo.mi.com/docs/en-US/price/pay-as-you-go (2026-12-29)
  "xiaomi_mimo/mimo-v2.6-pro-ultraspeed": [4.35, 8.7, 0.036, null],
};

function parseArgs(argv) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const config = {
    input: null,
    out: path.resolve(scriptDir, "../src-tauri/resources/pricing/model-prices.json"),
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const value = argv[index + 1];
    if (token !== "--input" && token !== "--out") {
      throw new Error(`Unknown argument: ${token}`);
    }
    if (!value || value.startsWith("--")) {
      throw new Error(`Missing value for ${token}`);
    }
    config[token.slice(2)] = path.resolve(value);
    index += 1;
  }
  return config;
}

async function loadSource(input) {
  if (input) {
    return JSON.parse(await readFile(input, "utf8"));
  }
  const response = await fetch(SOURCE_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`Download failed: HTTP ${response.status}`);
  }
  const text = await response.text();
  if (text.length > MAX_BODY_BYTES) {
    throw new Error("Price table exceeds the 32MB limit");
  }
  return JSON.parse(text);
}

function costOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** [input, output, cacheRead, cacheWrite] of a LiteLLM entry or price tier. */
function ratesOf(source) {
  return [
    costOrNull(source.input_cost_per_token),
    costOrNull(source.output_cost_per_token),
    // Alibaba prices reads of a cache the client asked for separately; the
    // models without automatic caching carry only that one.
    costOrNull(source.cache_read_input_token_cost) ??
      costOrNull(source.explicit_cache_read_input_token_cost),
    costOrNull(source.cache_creation_input_token_cost),
  ];
}

/**
 * [[0, …rates], [above, …rates], …] by prompt size, smallest first. LiteLLM
 * writes the sizes in two ways: a `tiered_pricing` list, or `…_above_272k_tokens`
 * fields next to the plain ones (a field left out keeps its plain rate).
 */
function tiersOf(entry) {
  const listed = (Array.isArray(entry.tiered_pricing) ? entry.tiered_pricing : [])
    .filter((tier) => Number.isInteger(tier?.range?.[0]))
    .map((tier) => [tier.range[0], ...ratesOf(tier)])
    .sort((a, b) => a[0] - b[0]);
  if (listed[0]?.[0] === 0) return listed;
  const plain = ratesOf(entry);
  const tiers = [[0, ...plain]];
  for (const field of Object.keys(entry)) {
    const size = /^input_cost_per_token_above_(\d+)k_tokens$/.exec(field)?.[1];
    if (!size) continue;
    const at = (name, fallback) => costOrNull(entry[`${name}_above_${size}k_tokens`]) ?? fallback;
    tiers.push([
      Number(size) * 1000,
      at("input_cost_per_token", plain[0]),
      at("output_cost_per_token", plain[1]),
      at("cache_read_input_token_cost", plain[2]),
      at("cache_creation_input_token_cost", plain[3]),
    ]);
  }
  return tiers.sort((a, b) => a[0] - b[0]);
}

export function compactLitellm(raw) {
  const models = {};
  const longContext = {};
  for (const id of Object.keys(raw).sort()) {
    const entry = raw[id];
    if (id === "sample_spec" || !entry || typeof entry !== "object") continue;
    // Deep routing paths (fireworks_ai/accounts/<acct>/models/<m>) are never
    // what a CLI reports; dropping them keeps the snapshot small.
    if (id.split("/").length > 3) continue;
    if (!TEXT_MODES.has(entry.mode)) continue;
    // Input and output prices are both required, at every size.
    const [base, ...long] = tiersOf(entry).filter(([, input, output]) => input !== null && output !== null);
    if (!base || base[0] !== 0) continue;
    // An all-zero row is a subscription/free-tier placeholder, and billing
    // real usage at $0 would be a guess.
    if (base[1] === 0 && base[2] === 0) continue;
    models[id] = base.slice(1);
    if (long.length > 0) longContext[id] = long;
  }
  return { models, longContext };
}

/** Adds `OFFICIAL_PRICES`: whole rows for ids LiteLLM does not list, and the
 *  cache rates it leaves out for ids it prices the same as the vendor. */
export function withOfficialPrices({ models, longContext }) {
  const filled = { ...models };
  for (const [id, perMillion] of Object.entries(OFFICIAL_PRICES)) {
    const official = perMillion.map((price) => (price === null ? null : Number((price / 1e6).toPrecision(12))));
    const listed = models[id];
    if (!listed) {
      filled[id] = official;
    } else if (listed[0] === official[0] && listed[1] === official[1]) {
      filled[id] = listed.map((price, index) => price ?? official[index]);
    }
  }
  const sorted = Object.fromEntries(Object.keys(filled).sort().map((id) => [id, filled[id]]));
  return { models: sorted, longContext };
}

function utcDate(date) {
  return date.toISOString().slice(0, 10);
}

// One model per line keeps the snapshot diff-friendly when it is refreshed.
function serialize(snapshot) {
  const lines = (map) =>
    Object.entries(map)
      .map(([id, prices]) => `    ${JSON.stringify(id)}: ${JSON.stringify(prices)}`)
      .join(",\n");
  return [
    "{",
    `  "source": ${JSON.stringify(snapshot.source)},`,
    `  "snapshotDate": ${JSON.stringify(snapshot.snapshotDate)},`,
    '  "models": {',
    lines(snapshot.models),
    "  },",
    '  "longContext": {',
    lines(snapshot.longContext),
    "  }",
    "}",
    "",
  ].join("\n");
}

async function main() {
  const config = parseArgs(process.argv.slice(2));
  const raw = await loadSource(config.input);
  const prices = withOfficialPrices(compactLitellm(raw));
  const count = Object.keys(prices.models).length;
  if (count < 100) {
    throw new Error(`Only ${count} priced models found; refusing to write a suspicious snapshot`);
  }
  const snapshot = { source: "litellm", snapshotDate: utcDate(new Date()), ...prices };
  const tmp = `${config.out}.tmp`;
  await writeFile(tmp, serialize(snapshot), "utf8");
  await rename(tmp, config.out);
  const long = Object.keys(prices.longContext).length;
  process.stdout.write(`Wrote ${count} models (${long} with long-prompt rates) to ${config.out}\n`);
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`build-model-prices: ${error.message}\n`);
    process.exitCode = 1;
  });
}
