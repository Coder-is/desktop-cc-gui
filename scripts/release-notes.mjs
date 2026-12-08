#!/usr/bin/env node
// Print the release notes of one version from src/version/changelog.ts
// (CHANGELOG_DATA, the in-app 版本更新 source), Chinese first, then English.
// Used by .github/workflows/release.yml for the GitHub release body and the
// updater manifest (latest.json `notes`), so every surface shows the same text.
//
// Usage: node scripts/release-notes.mjs <version> [changelog-path]
// Exits 1 when the version has no entry: a release without notes is refused.
import { readFileSync } from "node:fs";

const [version, file = "src/version/changelog.ts"] = process.argv.slice(2);
if (!version) {
  console.error("usage: release-notes.mjs <version> [changelog-path]");
  process.exit(2);
}

const source = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
const escaped = version.replace(/^v/i, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const start = source.search(new RegExp(`version:\\s*"v?${escaped}"`));
if (start < 0) {
  console.error(`changelog.ts 没有 ${version} 的版本记录（CHANGELOG_DATA），先补上再发版`);
  process.exit(1);
}
// The entry ends where the next one begins.
const next = source.slice(start + 1).search(/\n\s*version:\s*"/);
const entry = next < 0 ? source.slice(start) : source.slice(start, start + 1 + next);

function field(lang) {
  const open = entry.match(new RegExp(`\\b${lang}:\\s*\``));
  if (!open) return null;
  let i = open.index + open[0].length;
  let text = "";
  for (; i < entry.length; i++) {
    const ch = entry[i];
    if (ch === "\\") {
      text += entry[i + 1];
      i++;
      continue;
    }
    if (ch === "`") return text.trim();
    if (ch === "$" && entry[i + 1] === "{") {
      throw new Error(`${lang} notes of ${version} use a template interpolation; keep them literal`);
    }
    text += ch;
  }
  throw new Error(`${lang} notes of ${version} are not closed`);
}

const zh = field("zh");
const en = field("en");
if (!zh && !en) {
  console.error(`changelog.ts 的 ${version} 条目没有 zh / en 正文`);
  process.exit(1);
}
process.stdout.write([zh, en].filter(Boolean).join("\n\n---\n\n") + "\n");
