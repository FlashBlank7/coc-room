import type { ModulePackageV2 } from "@coc-room/protocol";
import type { KeeperPrintPackage, PlayerPrintModel, PrintBookOptions, PrintLanguage, RenderedPrintBook } from "./types";

export type { KeeperPrintPackage, PlayerPrintCharacter, PlayerPrintModel, PrintBookMode, PrintBookOptions, PrintLanguage, RenderedPrintBook } from "./types";

const CSS = `
@page { size: A4; margin: 18mm 17mm 19mm; @top-left { content: string(book-title); color: #6d1f2b; font: 8pt Georgia, serif; } @top-right { content: "CoC Room · 1920s dossier"; color: #7d766b; font: 8pt Arial, sans-serif; } @bottom-center { content: counter(page); color: #6d1f2b; font: 8pt Georgia, serif; } }
:root { color: #252321; background: #faf7f0; font-family: "Noto Serif SC", "Source Han Serif SC", Georgia, serif; }
* { box-sizing: border-box; } body { margin: 0; background: #faf7f0; color: #252321; line-height: 1.62; }
.book { string-set: book-title attr(data-book-title); } .cover { min-height: 245mm; display: flex; flex-direction: column; justify-content: center; padding: 22mm 15mm; border: 1.6pt solid #6d1f2b; outline: 7pt solid #d4bd83; outline-offset: -14pt; text-align: center; page-break-after: always; }
h1,h2,h3 { color: #3b2022; line-height: 1.2; } h1 { font-size: 31pt; letter-spacing: .08em; margin: 8mm 0; } h2 { font-size: 18pt; border-bottom: 1.2pt solid #b08b45; padding-bottom: 2mm; margin-top: 12mm; } h3 { font-size: 12pt; margin-bottom: 2mm; }
.eyebrow { color: #6d1f2b; text-transform: uppercase; letter-spacing: .18em; font: 700 9pt Arial, sans-serif; } .edition { display: inline-block; border: 1pt solid #b08b45; padding: 2mm 5mm; color: #6d1f2b; font: 700 9pt Arial, sans-serif; letter-spacing: .08em; }
.notice,.callout,.keeper-box,.read-aloud,.handout-card,.warning { padding: 5mm; margin: 5mm 0; border: 1pt solid #c4b79f; background: #fffdf8; break-inside: avoid; } .notice { border-left: 4pt solid #b08b45; text-align: left; } .callout { border: 1.5pt solid #6d1f2b; background: #f4e9e4; } .keeper-box { border-left: 4pt solid #6d1f2b; background: #eee6df; } .read-aloud { border-left: 4pt solid #b08b45; background: #fffaf0; } .handout-card { border: 1pt dashed #8d7a5a; background: #fffefa; } .warning { border-color: #6d1f2b; background: #f6e9e6; }
.label { font: 700 8pt Arial, sans-serif; color: #6d1f2b; letter-spacing: .1em; text-transform: uppercase; } .muted { color: #766f65; } .section { break-before: page; } .avoid { break-inside: avoid; } .columns { columns: 2 80mm; column-gap: 10mm; } .dossier { break-inside: avoid; padding: 4mm 0; border-bottom: .7pt solid #d8ccb7; } .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 2mm; } .stat { border: .7pt solid #c4b79f; padding: 2mm; text-align: center; background: #fffdf8; } .stat b { display: block; color: #6d1f2b; } table { width: 100%; border-collapse: collapse; margin: 4mm 0; break-inside: avoid; } th,td { border: .7pt solid #c4b79f; padding: 2.5mm; vertical-align: top; } th { background: #eee6df; color: #3b2022; } ul { margin-top: 2mm; } .toc { columns: 2; }
.print-page { page-break-before: always; }
`;

const escapeHtml = (value: unknown): string => String(value ?? "")
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const text = (value: unknown): string => escapeHtml(value).replaceAll("\n", "<br>");
const paragraphs = (value: string | undefined): string => value?.trim()
  ? value.split(/\n{2,}/u).map(part => `<p>${text(part)}</p>`).join("") : `<p class="muted">（未提供）</p>`;
const cleanTableText = (value: string): string => value.split("\n")
  .filter(line => !/^\s*\|?\s*:?-{2,}/u.test(line))
  .map(line => line.replaceAll("|", " · ").replace(/\s*·\s*·\s*/gu, " · ").trim())
  .join("\n");
const list = (values: readonly string[]): string => values.length
  ? `<ul>${values.map(value => `<li>${text(value)}</li>`).join("")}</ul>` : `<p class="muted">（未提供）</p>`;
const replaceAllLiteral = (value: string, needle: string, replacement: string): string =>
  needle ? value.split(needle).join(replacement) : value;
const languageFor = (pkg: ModulePackageV2, override?: PrintLanguage): PrintLanguage => {
  if (override) return override;
  const language = pkg.metadata.language.toLowerCase();
  if (language.includes("tw") || language.includes("traditional")) return "zh-TW";
  if (language.startsWith("en")) return "en";
  if (language.startsWith("ja")) return "ja";
  return "zh-CN";
};
const labels: Record<PrintLanguage, Record<string, string>> = {
  "zh-CN": { overview: "目录与概览", truth: "核心真相", timeline: "时间线速查", scenes: "场景与地点", clues: "线索与渐进层", cast: "人物与怪物", handouts: "附录 A · 玩家讲义", pregens: "附录 B ·预生成调查员", read: "羊皮纸朗读框（玩家可见初稿）", keeper: "守秘人帷幕内幕与检定分支框", warnings: "内容警告" },
  "zh-TW": { overview: "目錄與概覽", truth: "核心真相", timeline: "時間線速查", scenes: "場景與地點", clues: "線索與漸進層", cast: "人物與怪物", handouts: "附錄 A · 玩家講義", pregens: "附錄 B · 預生成調查員", read: "羊皮紙朗讀框（玩家可見初稿）", keeper: "守秘人帷幕內幕與檢定分支框", warnings: "內容警告" },
  en: { overview: "Contents & Overview", truth: "Core Truth", timeline: "Timeline", scenes: "Scenes & Locations", clues: "Clues & Progressive Layers", cast: "Dramatis Personae", handouts: "Appendix A · Player Handouts", pregens: "Appendix B · Pre-Generated Investigators", read: "Parchment Read-Aloud (player-facing draft)", keeper: "Keeper Curtain Notes & Check Branches", warnings: "Content Warnings" },
  ja: { overview: "目次と概要", truth: "核心の真実", timeline: "タイムライン", scenes: "場面と場所", clues: "手がかりと段階", cast: "登場人物と怪物", handouts: "付録 A · プレイヤー資料", pregens: "付録 B · 事前作成調査員", read: "羊皮紙朗読（プレイヤー向け草稿）", keeper: "キーパー内幕と判定分岐", warnings: "内容の注意" },
};

function shell(title: string, mode: "keeper" | "player", body: string, language: PrintLanguage): string {
  return `<!doctype html><html lang="${language}"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>${CSS}</style></head><body><main class="book" data-book-title="${escapeHtml(title)}">${body}</main></body></html>`;
}

function session(pkg: ModulePackageV2) {
  const value = pkg.extensions["org.coc-room.session-zero.v1"];
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as {
    eraSetting?: string; publicPitch?: string; contentWarnings?: string[];
    charCreationRules?: { pointBuyBudget?: number; recommendedSkills?: string[]; attributeCaps?: Record<string, number> };
    investigatorHooks?: { title: string; summary: string; recommendedOccupations?: string[] }[];
  };
}

/** Strict whitelist projector. No raw package, compatibility view, or hidden field crosses this boundary. */
export function toPlayerPrintModel(pkg: KeeperPrintPackage, options: PrintBookOptions = {}): PlayerPrintModel {
  const language = languageFor(pkg, options.language);
  const brief = session(pkg);
  const rules = brief?.charCreationRules;
  const publicNames = new Map<string, string>();
  for (const location of pkg.locations) publicNames.set(location.trueName, location.trueName === location.safePublicName ? "相关地点" : location.safePublicName);
  for (const item of pkg.items) publicNames.set(item.trueName, item.trueName === item.publicName ? "公开物品" : item.publicName);
  for (const npc of pkg.npcs) publicNames.set(npc.trueName, npc.trueName === npc.safePublicAlias ? "相关人物" : npc.safePublicAlias);
  const publicText = (value: string | undefined): string => {
    let result = value ?? "";
    for (const [privateName, safeName] of publicNames) result = replaceAllLiteral(result, privateName, safeName);
    return result;
  };
  const characters = pkg.pregenCharacters.map(character => ({
    id: character.id, name: character.name, occupation: character.occupation,
    characteristics: Object.fromEntries(Object.entries(character.characteristics)),
    skills: Object.fromEntries(Object.entries(character.skills)),
    publicBackstory: publicText(character.publicBackstory), publicGear: character.initialItemIds.map(itemId =>
      pkg.items.find(item => item.id === itemId)?.publicName ?? "公开装备"),
  }));
  return {
    title: pkg.metadata.title, edition: options.edition ?? "引子 · 调查员行前册", language,
    authors: [...pkg.metadata.authors], eraSetting: publicText(brief?.eraSetting) || "时代与地点由守秘人开场时说明。",
    publicPitch: publicText(brief?.publicPitch) || publicText(pkg.metadata.summary),
    chargenRules: [rules?.pointBuyBudget === undefined ? undefined : `点数分配预算：${rules.pointBuyBudget}`, rules?.attributeCaps ? `属性上限：${Object.entries(rules.attributeCaps).map(([key, value]) => `${key} ${value}`).join("、")}` : undefined].filter((value): value is string => Boolean(value)),
    recommendedSkills: [...(rules?.recommendedSkills ?? [])],
    investigatorHooks: (brief?.investigatorHooks ?? []).map(hook => ({ title: publicText(hook.title), summary: publicText(hook.summary), recommendedOccupations: [...(hook.recommendedOccupations ?? [])] })),
    contentWarnings: [...(brief?.contentWarnings ?? [])], characters,
  };
}

function renderPlayerBody(model: PlayerPrintModel): string {
  const l = labels[model.language];
  return `<section class="cover"><div class="eyebrow">CoC Room · Investigator Edition</div><h1>${text(model.title)}</h1><div class="edition">${text(model.edition)}</div><p>${text(model.authors.join(" · "))}</p><div class="notice"><div class="label">${text(l.overview)}</div><p>${text(model.publicPitch)}</p></div></section><section><h2>${text(l.overview)}</h2><div class="notice"><h3>Era &amp; Public Pitch</h3><p>${text(model.eraSetting)}</p>${paragraphs(model.publicPitch)}</div><h3>Chargen Rules &amp; Recommended Skills</h3>${list([...model.chargenRules, ...model.recommendedSkills.map(skill => `推荐技能：${skill}`)])}<h3>Public Investigator Hooks</h3>${model.investigatorHooks.length ? model.investigatorHooks.map(hook => `<div class="handout-card"><h3>${text(hook.title)}</h3><p>${text(hook.summary)}</p>${hook.recommendedOccupations.length ? `<p class="muted">${text(hook.recommendedOccupations.join("、"))}</p>` : ""}</div>`).join("") : `<p class="muted">（未提供）</p>`}<h3>${text(l.warnings)}</h3>${model.contentWarnings.length ? `<div class="warning">${list(model.contentWarnings)}</div>` : `<p class="muted">（未提供）</p>`}</section><section class="section"><h2>${text(l.pregens)}</h2>${model.characters.map(character => `<article class="dossier"><h3>${text(character.name)} · ${text(character.occupation)}</h3><div class="grid">${Object.entries(character.characteristics).map(([key, value]) => `<div class="stat"><b>${text(key)}</b>${text(value)}</div>`).join("")}</div><p><span class="label">Skills</span> ${text(Object.entries(character.skills).map(([key, value]) => `${key} ${value}`).join(" · "))}</p><h3>Public Backstory</h3>${paragraphs(character.publicBackstory)}<h3>Public Gear</h3>${list(character.publicGear)}</article>`).join("")}</section>`;
}

function renderKeeperBody(pkg: ModulePackageV2, language: PrintLanguage, edition: string): string {
  const l = labels[language];
  const truth = pkg.keeperGuide?.preparation?.truth.text ?? pkg.overview;
  const timeline = pkg.keeperGuide?.preparation?.timeline ?? [];
  const sceneGuide = new Map((pkg.keeperGuide?.preparation?.scenes ?? []).map(scene => [scene.sceneId, scene]));
  return `<section class="cover"><div class="eyebrow">Miskatonic Investigative Dossier</div><h1>${text(pkg.metadata.title)}</h1><div class="edition">${text(edition)}</div><p>${text(pkg.metadata.authors.join(" · "))}</p><div class="notice"><div class="label">Public Notice</div><p>${text(pkg.metadata.summary)}</p></div></section><section><h2>${text(l.overview)}</h2><div class="toc">${[l.truth,l.timeline,l.scenes,l.clues,l.cast,l.handouts,l.pregens].map((item, index) => `<p>${index + 1}. ${text(item)}</p>`).join("")}</div><div class="callout"><h3>${text(l.truth)}</h3>${paragraphs(truth)}</div><div class="avoid"><h3>${text(l.timeline)}</h3><table><thead><tr><th>When</th><th>Event</th></tr></thead><tbody>${timeline.map(entry => `<tr><td>${text(entry.title)}</td><td>${paragraphs(cleanTableText(entry.text))}</td></tr>`).join("")}</tbody></table></div></section><section class="section"><h2>${text(l.scenes)}</h2>${pkg.scenes.map(scene => { const guide = sceneGuide.get(scene.id); return `<article class="dossier"><h3>${text(scene.name)}</h3><p>${paragraphs(scene.playerDescription ?? scene.description)}</p>${guide?.openingDraft ? `<div class="read-aloud"><div class="label">${text(l.read)}</div>${paragraphs(guide.openingDraft)}</div>` : ""}<div class="keeper-box"><div class="label">${text(l.keeper)}</div>${paragraphs(scene.keeperNotes || guide?.purpose.text)}</div><p class="muted">${text(scene.locationIds.map(id => pkg.locations.find(location => location.id === id)?.trueName).filter(Boolean).join(" · "))}</p></article>`; }).join("")}</section><section class="section"><h2>${text(l.clues)}</h2>${pkg.clues.map(clue => `<article class="dossier"><h3>${text(clue.title)}</h3><div class="keeper-box"><div class="label">Keeper truth</div>${paragraphs(clue.keeperTruth)}</div><div class="handout-card"><div class="label">Layer 1 / Layer 2 player-safe handout</div>${paragraphs(clue.publicDraft)}</div></article>`).join("")}</section><section class="section"><h2>${text(l.cast)}</h2><div class="columns">${pkg.npcs.map(npc => `<article class="dossier"><h3>${text(npc.trueName)}</h3><p>${text(npc.publicAppearance ?? npc.role)}</p><p>${paragraphs(npc.coreTruthConstraint)}</p>${npc.statBlock ? `<p><span class="label">CoC 7e stats</span> ${text(Object.entries(npc.statBlock.characteristics).map(([key,value]) => `${key} ${value}`).join(" · "))}</p>` : ""}</article>`).join("")}</div></section><section class="section"><h2>${text(l.handouts)}</h2>${pkg.handouts.map(handout => `<div class="handout-card"><h3>${text(handout.title)}</h3>${paragraphs(handout.content)}</div>`).join("")}</section><section class="section"><h2>${text(l.pregens)}</h2>${pkg.pregenCharacters.map(character => `<article class="dossier"><h3>${text(character.name)} · ${text(character.occupation)}</h3><div class="grid">${Object.entries(character.characteristics).map(([key,value]) => `<div class="stat"><b>${text(key)}</b>${text(value)}</div>`).join("")}</div><p>${text(Object.entries(character.skills).map(([key,value]) => `${key} ${value}`).join(" · "))}</p><p>${paragraphs(character.publicBackstory)}</p><div class="keeper-box">${paragraphs(character.secretHook)}</div></article>`).join("")}</section>`;
}

export function renderPlayerBook(pkg: KeeperPrintPackage, options: PrintBookOptions = {}): RenderedPrintBook {
  const model = toPlayerPrintModel(pkg, options);
  return { title: `${model.title}-${model.edition}`, mode: "player", html: shell(model.title, "player", renderPlayerBody(model), model.language), model };
}

export function renderKeeperBook(pkg: KeeperPrintPackage, options: PrintBookOptions = {}): RenderedPrintBook {
  const language = languageFor(pkg, options.language);
  const edition = options.edition ?? "帷幕之后 · 守秘人全卷";
  return { title: `${pkg.metadata.title}-${edition}`, mode: "keeper", html: shell(pkg.metadata.title, "keeper", renderKeeperBody(pkg, language, edition), language) };
}

export function renderModulePrintBook(pkg: KeeperPrintPackage, mode: "keeper" | "player", options: PrintBookOptions = {}): RenderedPrintBook {
  return mode === "keeper" ? renderKeeperBook(pkg, options) : renderPlayerBook(pkg, options);
}
