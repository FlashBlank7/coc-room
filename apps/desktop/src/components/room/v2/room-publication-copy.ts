import { createPublicTextResolver, extractModuleV2Blueprint, type ModulePackageV1 } from "@coc-room/protocol";

// 旧解析器给泛称追加的副标题可能来自真名、内部线索或章节路径，不能直接公开。
export function publicStageTitle(pkg: ModulePackageV1, raw: string, resolve = createPublicTextResolver(pkg)): string {
  let title = resolve(raw).replace(/^(战斗|戰鬥|调查|調查|结局|結局|遭遇|追逐|导入|導入)\s*[·•・:：—-].*$/su, "$1").trim();
  const blueprint = extractModuleV2Blueprint(pkg);
  if (blueprint) {
    const replaceName = (hidden: string, label: string) => {
      if (hidden.trim() && hidden !== label && title.includes(hidden)) title = title.replaceAll(hidden, () => label);
    };
    for (const row of blueprint.npcs) replaceName(row.trueName, row.safePublicAlias);
    for (const row of blueprint.locations) replaceName(row.trueName, row.safePublicName);
    for (const row of blueprint.items) replaceName(row.trueName, row.publicName);
    for (const row of blueprint.clues) replaceName(row.title, row.publicTitle || "线索");
  }
  return title || "场景";
}

// 只归一化比较键，展示仍保留原稿的标点和换行。
export function copyKey(text: string) {
  return text.normalize("NFKC").trim().replace(/\s+/gu, " ")
    .replace(/[「」“”]/gu, '"').replace(/[『』‘’]/gu, "'").replace(/。/gu, ".");
}

export function keeperReference(lines: readonly string[], roleHeading?: string) {
  const heading = roleHeading && copyKey(roleHeading);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const line of lines.flatMap(text => text.split(/\r?\n/u))) {
    let kept = "";
    for (const part of line.split(/(?<=[。！？!?；;])|(?<=\.)(?=\s)/u)) {
      const key = copyKey(part).replace(/^(?:[-*•●▪]\s*|\d+[、.]\s+)/u, "").replace(/[.;]+$/u, "").trim();
      if (!key || seen.has(key)) continue;
      // 角色身份有时单独成行，随后又省去地点前缀重复一次。只在角色摘要内比较。
      if (heading && seen.has(heading) && key.length >= 6 && heading.endsWith(key) && !/[不非没無无]/u.test(heading)) continue;
      // 合并窗口常把同一身份先单列，再作为下一句的前半句。保留后半句的新信息。
      const comma = part.search(/[，,]/u);
      const repeated = comma > 0 && seen.has(copyKey(part.slice(0, comma)));
      kept += repeated ? part.slice(comma + 1).trim() : part;
      seen.add(key);
      if (comma > 0) seen.add(copyKey(part.slice(0, comma)));
    }
    if (kept.trim()) result.push(kept.trim());
  }
  return result.join("\n");
}
