// Serve the agent-browser gate test site on 127.0.0.1 (Node built-ins only).
// Usage: node tests/browser/agent-gates/serve.mjs [port]   (default 4317)
// Then let the agent open http://127.0.0.1:<port>/ in its browser panel.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const port = Number(process.argv[2] ?? 4317);
const page = join(dirname(fileURLToPath(import.meta.url)), "index.html");

createServer(async (request, response) => {
  // One page; every path serves it (forms submit in-page and never navigate).
  const body = await readFile(page);
  response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  response.end(request.method === "HEAD" ? undefined : body);
}).listen(port, "127.0.0.1", () => {
  console.log(`agent gate test site: http://127.0.0.1:${port}/  (Ctrl+C to stop)`);
});
