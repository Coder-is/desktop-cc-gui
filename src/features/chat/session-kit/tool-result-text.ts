/**
 * The readable text of a tool result, whatever engine produced it — for the
 * Markdown export's 「结果前几行」. Null when the payload has no text form
 * (the caller falls back to compact JSON).
 */

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Text parts of a content array (Claude / MCP / ACP blocks, plain strings);
 *  image parts are counted by the caller, not spelled out. */
function partsText(parts: unknown[]): string | null {
  const texts: string[] = [];
  for (const part of parts) {
    if (typeof part === "string") {
      texts.push(part);
      continue;
    }
    const record = asRecord(part);
    if (!record) continue;
    if (typeof record.text === "string") texts.push(record.text);
    else if (asRecord(record.content) && typeof (record.content as Record<string, unknown>).text === "string") {
      // ACP `{ type: "content", content: { type: "text", text } }`
      texts.push((record.content as Record<string, unknown>).text as string);
    }
  }
  return texts.length > 0 ? texts.join("\n") : null;
}

export function toolResultText(result: unknown): string | null {
  if (result == null) return null;
  if (typeof result === "string") return result;
  if (typeof result === "number" || typeof result === "boolean") return String(result);
  if (Array.isArray(result)) return partsText(result);
  const record = asRecord(result);
  if (!record) return null;
  const stdout = typeof record.stdout === "string" ? record.stdout : "";
  const stderr = typeof record.stderr === "string" ? record.stderr : "";
  if (stdout || stderr) return [stdout, stderr].filter((part) => part.trim()).join("\n");
  for (const key of ["text", "aggregatedOutput", "output", "formatted_output"]) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  if (typeof record.content === "string") return record.content;
  if (Array.isArray(record.content)) return partsText(record.content);
  if (typeof record.error === "string" && record.error.trim()) return record.error;
  return null;
}
