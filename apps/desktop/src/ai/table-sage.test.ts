import { describe, expect, it } from "vitest";
import { buildTableSageContext, suggestTableSage, type TableSageInput } from "./table-sage";

describe("table sage local reasoning and boundary", () => {
  it("recognizes everyday action phrasing and preserves the actual card skill name", () => {
    const result = suggestTableSage({ draft: "我蹑手蹑脚地靠近，再贴耳听听里面的动静", actor: { name: "张", skills: { 潜行: 65, 聆听: 40 } } });
    expect(result.skills.map(({ skill }) => skill)).toEqual(["聆听", "潜行"]);
    expect(result.skills.find(({ skill }) => skill === "潜行")?.value).toBe(65);
    expect(suggestTableSage({ draft: "去档案室查阅资料", actor: { name: "张", skills: { 图书馆: 60 } } }).skills[0]?.skill).toBe("图书馆");
  });

  it("never invents a required check when the intent is ordinary dialogue", () => {
    expect(suggestTableSage({ draft: "大家晚上好" }).skills).toEqual([]);
    expect(suggestTableSage({ draft: "  " })).toEqual({ skills: [], ideas: [], replies: [] });
  });

  it("does not pass module, notes, redacted context, skills or surplus fields to the provider", () => {
    const input = {
      draft: "我想看看附近", module: "SECRET_MODULE", kpTruth: "SECRET_TRUTH",
      actor: { name: "张", persona: "胆小但好奇", skills: { 侦查: 60 }, privateNotes: "SECRET_NOTES", knownFacts: ["我听到钟声"] },
      visibleMessages: [
        { id: "1", text: "只被玩家看见，角色没听见", speaker: "旁白", knownToCharacter: false },
        { id: "2", text: "桌上有一本书", speaker: "KP", knownToCharacter: true, secret: "SECRET_METADATA" },
        { id: "3", text: "未确认的角色知识", speaker: "KP" },
      ],
    } as unknown as TableSageInput;
    const context = buildTableSageContext(input);
    expect(context).toEqual({ draft: "我想看看附近", actor: { name: "张", persona: "胆小但好奇", knownFacts: ["我听到钟声"] }, messages: [{ speaker: "KP", text: "桌上有一本书" }] });
    expect(JSON.stringify(context)).not.toMatch(/SECRET|未确认|没听见/);
  });

  it("bounds current intent, persona, known facts and recent known dialogue", () => {
    const context = buildTableSageContext({ draft: "我".repeat(9000), actor: { name: "甲", persona: "乙".repeat(2000), knownFacts: Array(90).fill("丙".repeat(900)) }, visibleMessages: Array.from({ length: 50 }, (_, index) => ({ id: `${index}`, text: "丁".repeat(2000), speaker: `${index}`, knownToCharacter: true })) });
    expect(context.draft.length).toBe(3000);
    expect(context.actor.persona.length).toBe(1600);
    expect(context.actor.knownFacts).toHaveLength(12);
    expect(context.actor.knownFacts[0]?.length).toBe(400);
    expect(context.messages).toHaveLength(12);
    expect(context.messages[0]?.speaker).toBe("38");
    expect(context.messages[0]?.text.length).toBe(800);
  });
});
