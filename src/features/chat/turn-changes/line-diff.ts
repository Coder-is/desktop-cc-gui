/** Line diff of a file's content before and after a turn, and the compact
 *  view of it: changed lines with a few lines of context, the unchanged
 *  stretches between them collapsed into "N unchanged lines" gaps. */

import type { Content } from "./apply";

export interface DiffRow {
  type: "ctx" | "add" | "del";
  text: string;
  /** 1-based line numbers in the old / new file. */
  oldNo?: number;
  newNo?: number;
}

export type DiffItem =
  | { kind: "rows"; rows: DiffRow[] }
  /** Unchanged lines left out; `rows` holds them so the view can expand. */
  | { kind: "gap"; rows: DiffRow[] };

/** Past this many differing lines the exact diff is not worth its cost: the
 *  middle is shown as one removed block and one added block. */
const MAX_EDIT_DISTANCE = 2000;

function splitLines(content: Content): string[] {
  if (content === null || content === "") return [];
  const lines = content.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Myers' O(ND) diff over the middle (common prefix and suffix trimmed
 *  first). Returns the edit script as rows, or null past MAX_EDIT_DISTANCE. */
function myers(a: readonly string[], b: readonly string[]): ("ctx" | "add" | "del")[] | null {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  if (max === 0) return [];
  const limit = Math.min(max, MAX_EDIT_DISTANCE);
  const offset = limit;
  let v = new Int32Array(2 * limit + 2);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= limit; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) x = v[offset + k + 1];
      else x = v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    if (found !== -1) {
      trace.push(v);
      break;
    }
  }
  if (found === -1) return null;
  // Walk the trace back from (n, m).
  const script: ("ctx" | "add" | "del")[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const prev = trace[d];
    const k = x - y;
    const down = k === -d || (k !== d && prev[offset + k - 1] < prev[offset + k + 1]);
    const prevK = down ? k + 1 : k - 1;
    const prevX = prev[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      script.push("ctx");
      x--;
      y--;
    }
    script.push(down ? "add" : "del");
    if (down) y--;
    else x--;
  }
  while (x > 0 && y > 0) {
    script.push("ctx");
    x--;
    y--;
  }
  return script.reverse();
}

export interface LineDiff {
  rows: DiffRow[];
  added: number;
  removed: number;
}

/** Every line of the file, unchanged ones included, as diff rows. */
export function diffContents(before: Content, after: Content): LineDiff {
  const a = splitLines(before);
  const b = splitLines(after);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }
  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  const script =
    myers(midA, midB) ?? [...midA.map(() => "del" as const), ...midB.map(() => "add" as const)];
  const rows: DiffRow[] = [];
  let added = 0;
  let removed = 0;
  let oldNo = 1;
  let newNo = 1;
  for (let i = 0; i < prefix; i++) rows.push({ type: "ctx", text: a[i], oldNo: oldNo++, newNo: newNo++ });
  let ai = prefix;
  let bi = prefix;
  for (const step of script) {
    if (step === "ctx") {
      rows.push({ type: "ctx", text: a[ai++], oldNo: oldNo++, newNo: newNo++ });
      bi++;
    } else if (step === "del") {
      rows.push({ type: "del", text: a[ai++], oldNo: oldNo++ });
      removed++;
    } else {
      rows.push({ type: "add", text: b[bi++], newNo: newNo++ });
      added++;
    }
  }
  for (let i = a.length - suffix; i < a.length; i++) {
    rows.push({ type: "ctx", text: a[i], oldNo: oldNo++, newNo: newNo++ });
  }
  return { rows, added, removed };
}

/** Changed rows with `context` unchanged lines around each change; longer
 *  unchanged stretches become gaps. A file with no change is one gap. */
export function collapseUnchanged(rows: readonly DiffRow[], context = 3): DiffItem[] {
  const keep = new Uint8Array(rows.length);
  rows.forEach((row, i) => {
    if (row.type === "ctx") return;
    for (let j = Math.max(0, i - context); j <= Math.min(rows.length - 1, i + context); j++) keep[j] = 1;
  });
  const items: DiffItem[] = [];
  let i = 0;
  while (i < rows.length) {
    const visible = keep[i] === 1;
    let j = i;
    while (j < rows.length && (keep[j] === 1) === visible) j++;
    const slice = rows.slice(i, j);
    items.push(visible ? { kind: "rows", rows: slice } : { kind: "gap", rows: slice });
    i = j;
  }
  return items;
}

/** Rows of recorded hunks / replacements, shown when the file's before and
 *  after cannot be rebuilt: what the engine said it changed, without the
 *  rest of the file. */
export function recordRows(oldLines: readonly string[], newLines: readonly string[], oldStart?: number, newStart?: number): DiffRow[] {
  const script = myers(oldLines, newLines) ?? [
    ...oldLines.map(() => "del" as const),
    ...newLines.map(() => "add" as const),
  ];
  const rows: DiffRow[] = [];
  let ai = 0;
  let bi = 0;
  let oldNo = oldStart;
  let newNo = newStart;
  const next = (n: number | undefined) => (n === undefined ? undefined : n + 1);
  for (const step of script) {
    if (step === "ctx") {
      rows.push({ type: "ctx", text: oldLines[ai++], oldNo, newNo });
      bi++;
      oldNo = next(oldNo);
      newNo = next(newNo);
    } else if (step === "del") {
      rows.push({ type: "del", text: oldLines[ai++], oldNo });
      oldNo = next(oldNo);
    } else {
      rows.push({ type: "add", text: newLines[bi++], newNo });
      newNo = next(newNo);
    }
  }
  return rows;
}
