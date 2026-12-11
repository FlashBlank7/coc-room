/** V1 和 V2 跑团记录导出器共用的文本格式规则。 */

/** 先转义 &，再转义尖括号和单双引号，避免新生成的 HTML 实体被再次转义。 */
export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** 将 & 和尖括号转为实体，再用反斜杠转义下列 Markdown 标点。 */
export function escapeMarkdown(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/([\\`*_[\]{}()#+\-.!|])/g, "\\$1");
}

/** 按 LF 或 CRLF 拆行，逐行转义 Markdown，保留空行和末尾空行。 */
export function escapeMarkdownBlock(value: string): string[] {
  return value.split(/\r?\n/).map(escapeMarkdown);
}

/** 正数前加 +，零显示为 0，负数保留负号。 */
export function signed(value: number): string {
  return value > 0 ? `+${value}` : String(value);
}
