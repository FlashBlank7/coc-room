import { Button } from "../../ui/Button";

export type CharacterEntryMethod = "guided" | "template" | "classic_dice" | "ai" | "direct";

const methods: ReadonlyArray<{ id: CharacterEntryMethod; title: string; description: string }> = [
  { id: "guided", title: "新手引导车卡", description: "八步创建调查员。可以先跳过部分内容，最后再补齐。" },
  { id: "template", title: "选用经典模板卡", description: "从本桌公开预设与经典调查员原型开始，再按喜好微调。" },
  { id: "classic_dice", title: "经典投骰车卡", description: "逐项投属性，看清骰点，再选择职业与技能。" },
  { id: "ai", title: "AI 自动 / 补全车卡", description: "选择需要 AI 帮忙的部分，查看结果后再决定是否采用。" },
];

export function CharacterEntrySelector({ onSelect, inRoom = false, disabled }: {
  onSelect(method: CharacterEntryMethod): void; inRoom?: boolean; disabled?: boolean;
}) {
  return <section aria-label="选择车卡方式" className="grid gap-4">
    <div><h2 className="text-lg font-semibold text-zinc-100">{inRoom ? "现场车卡" : "创建调查员"}</h2>
      <p className="mt-1 text-sm text-zinc-400">{inRoom ? "留在本桌准备角色，队友可以围观公开进度。完成后先保存到我的角色库，再决定是否放到当前座位。" : "在我的角色库准备好调查员，再带卡进房间。"}</p></div>
    <div className="grid gap-3 sm:grid-cols-2">{methods.map(method => <button key={method.id} type="button" disabled={disabled}
      className="rounded-lg border border-zinc-700 bg-zinc-950/50 p-4 text-left transition hover:border-brass focus-visible:outline focus-visible:outline-brass disabled:opacity-50"
      onClick={() => onSelect(method.id)}><strong className="text-sm text-brass">{method.title}</strong><p className="mt-2 text-sm text-zinc-400">{method.description}</p></button>)}</div>
    <Button type="button" variant="ghost" disabled={disabled} onClick={() => onSelect("direct")}>直接打开完整卡面编辑</Button>
  </section>;
}
