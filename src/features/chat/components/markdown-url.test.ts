import { describe, expect, it } from "vitest";
import { transformMarkdownUrl } from "./markdown-url";

describe("transformMarkdownUrl", () => {
  it.each([
    "https://example.com/a.png",
    "HTTP://example.com",
    "mailto:a@example.com",
    "ccgui-file:%2Fws%2Fa.ts",
    "data:image/png;base64,cG5n",
    "#anchor",
    "/abs/path.ts",
    "./rel.png",
    "../up.png",
    "src/main.ts",
    "1live2d/references/a.jpg",
    "C:/ws/src/a.ts",
    "c:/ws/a.png",
  ])("keeps %s", (url) => {
    expect(transformMarkdownUrl(url)).toBe(url);
  });

  it.each([
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "vbscript:msgbox",
    "file:///etc/passwd",
    "data:image/svg+xml;base64,PHN2Zz4=",
    "data:text/html;base64,PGI+",
    "tel:123",
    // `C:\…` reaches urlTransform as `C:%5C…` and stays blanked, as before.
    "C:%5Cws%5Ca.ts",
  ])("blanks %s", (url) => {
    expect(transformMarkdownUrl(url)).toBe("");
  });

  it.each([
    ["file:///C:/ws/src/a.ts", "C:/ws/src/a.ts"],
    ["file:///C:/ws/src/a.ts#L3-L9", "C:/ws/src/a.ts#L3-L9"],
    ["file:///C:/ws/%E6%8A%A5%E5%91%8A%201.md", "C:/ws/报告 1.md"],
    ["file:///C:%5Cws%5Ca.ts", "C:\\ws\\a.ts"],
    ["file://localhost/Users/me/a.md", "/Users/me/a.md"],
    ["FILE:///home/me/a.md", "/home/me/a.md"],
  ])("makes the link %s a file link, and never an image", (url, path) => {
    expect(transformMarkdownUrl(url, "href")).toBe(`ccgui-file:${encodeURIComponent(path)}`);
    expect(transformMarkdownUrl(url, "src")).toBe("");
  });

  it.each([
    "file://server/share/a.md",
    "file:////server/share/a.md",
    "file:///%5C%5Cserver%5Cshare%5Ca.md",
    "file:///%2Fserver/share/a.md",
    "file:///C:/ws/bad%2",
    "file://",
    "javascript:alert(1)",
  ])("blanks the link %s", (url) => {
    expect(transformMarkdownUrl(url, "href")).toBe("");
  });
});
