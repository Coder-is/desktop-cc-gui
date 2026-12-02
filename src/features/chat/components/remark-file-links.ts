import { FILE_PATH_PATTERN_GLOBAL, isLinkableFilePath, toFileLink } from "@/lib/fileLinks";

// mdast 节点结构（只用到的字段）。不引 @types/mdast（未声明的传递依赖），
// 自己写最小类型。
interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdastNode[];
}

/**
 * remark 插件：把纯文本节点里「看起来像文件路径」的片段，换成和 inline-code /
 * 链接目标里一样的文件链接（url = `ccgui-file:<path>`），这样聊天正文里裸写的
 * 路径（没包反引号、没写成 markdown 链接）也能点、能右键 —— 打开文件 / 文件夹、
 * 用某个软件打开、复制、另存为。
 *
 * 只扫 text 节点；link / linkReference 内部整段跳过（已经是链接），inlineCode 是
 * 独立节点、本来就不会被当成 text 扫到。误标由 isLinkableFilePath 兜底（CJK 散文、
 * slash 命令等排除）。
 */
export function remarkFileLinks() {
  return (tree: MdastNode) => {
    walk(tree);
  };
}

function walk(node: MdastNode) {
  if (!Array.isArray(node.children)) return;
  // 已经是链接的，内部不再拆。
  if (node.type === "link" || node.type === "linkReference") return;
  for (let i = node.children.length - 1; i >= 0; i--) {
    const child = node.children[i];
    if (child.type === "text" && typeof child.value === "string") {
      const parts = splitPathText(child.value);
      if (parts) node.children.splice(i, 1, ...parts);
    } else {
      walk(child);
    }
  }
}

/** 把一段文字按文件路径切成 [文字, 链接, 文字, …]；没有可链接的路径时返回 null。 */
function splitPathText(value: string): MdastNode[] | null {
  FILE_PATH_PATTERN_GLOBAL.lastIndex = 0;
  const out: MdastNode[] = [];
  let last = 0;
  let found = false;
  let match: RegExpExecArray | null;
  while ((match = FILE_PATH_PATTERN_GLOBAL.exec(value)) !== null) {
    const path = match[0];
    // 空匹配防死循环；不像文件路径（散文 / slash 命令）跳过。
    if (!path) {
      FILE_PATH_PATTERN_GLOBAL.lastIndex += 1;
      continue;
    }
    if (!isLinkableFilePath(path)) continue;
    const start = match.index;
    if (start > last) out.push({ type: "text", value: value.slice(last, start) });
    out.push({ type: "link", url: toFileLink(path), children: [{ type: "text", value: path }] });
    last = start + path.length;
    found = true;
  }
  if (!found) return null;
  if (last < value.length) out.push({ type: "text", value: value.slice(last) });
  return out;
}
