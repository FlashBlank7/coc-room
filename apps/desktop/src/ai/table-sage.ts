/** The sage deliberately accepts no room, module, entity or repository object. */
export interface TableSageActor {
  name: string;
  /** A player-selected persona, never a complete character card or private notes. */
  persona?: string;
  skills?: Record<string, number>;
  knownFacts?: string[];
}

export interface TableSageMessage {
  id: string;
  text: string;
  speaker: string;
  /** Visibility alone is insufficient: the caller must affirm character knowledge. */
  knownToCharacter: boolean;
}

export interface TableSageInput {
  draft: string;
  actor?: TableSageActor;
  visibleMessages?: readonly TableSageMessage[];
}

export interface TableSageSkillSuggestion {
  skill: string;
  value?: number;
  reason: string;
}

export interface TableSageReplyDraft { label: string; text: string }

export interface TableSageSuggestions {
  skills: TableSageSkillSuggestion[];
  ideas: string[];
  replies: TableSageReplyDraft[];
}

interface ActionRule {
  skill: string;
  aliases?: string[];
  words: string[];
  reason: string;
  idea: string;
  reply: string;
}

// Action families include everyday paraphrases rather than requiring a skill name.
// These are suggestions about intent, never findings about the current scenario.
const ACTION_RULES: readonly ActionRule[] = [
  { skill: "侦查", words: ["侦查", "看看", "看一眼", "四处", "观察", "环顾", "打量", "查看", "找找", "检查", "翻找", "痕迹", "search", "look around", "inspect"], reason: "留意环境或寻找肉眼可见的细节", idea: "先说清你最在意的部位；也可以请同伴观察另一个方向。", reply: "我先停在原地，仔细看看四周，有没有哪里值得多留意一眼。" },
  { skill: "聆听", words: ["聆听", "听听", "贴耳", "耳朵", "动静", "声音", "脚步", "窃听", "listen", "hear"], reason: "辨认声音或隔着障碍听动静", idea: "突然停下脚步，向同伴打个安静的手势，等一会儿再决定。", reply: "先别说话。我侧过头，想听清那边究竟有没有动静。" },
  { skill: "图书馆使用", aliases: ["图书馆"], words: ["查阅", "档案", "报纸", "文献", "翻书", "资料", "检索", "图书馆", "library", "research"], reason: "从书籍、档案和记录中搜集已有信息", idea: "从日期、人名或地点挑一个切入点，再与同伴交换查到的内容。", reply: "我想先从现有记录入手，把相关的名字和日期逐条对照一下。" },
  { skill: "心理学", words: ["心理", "表情", "神色", "心虚", "撒谎", "说谎", "揣测", "反应", "察言观色", "body language"], reason: "尝试理解对方表现出的情绪和意图", idea: "换一个说法再问同一件事，描写你怎样留意对方的反应。", reply: "我没有急着接话，只是留意着对方的表情，想弄清这份迟疑从何而来。" },
  { skill: "话术", words: ["话术", "糊弄", "忽悠", "套话", "骗", "蒙混", "编个", "借口", "bluff"], reason: "靠临场说辞争取短暂的信任或机会", idea: "临时编个与你的人设相符的小借口，给同伴留出接话的余地。", reply: "我尽量让语气显得自然，试着找个合情合理的说辞，把话题继续下去。" },
  { skill: "说服", words: ["说服", "劝", "讲道理", "商量", "争取", "解释", "协商", "persuade", "convince"], reason: "用理由、利益或共识争取对方合作", idea: "先承认对方的顾虑，再提出一个小而具体的交换条件。", reply: "我明白你的顾虑。我们能不能先找个双方都能接受的办法？" },
  { skill: "魅惑", words: ["魅惑", "讨好", "亲近", "示好", "调情", "笑容", "charm"], reason: "通过亲和力建立好感", idea: "用一个符合角色性格的小动作表达善意，再给对方回应的空间。", reply: "我放缓了语气，试着先让对方放松下来，再慢慢说明来意。" },
  { skill: "恐吓", words: ["恐吓", "威胁", "吓唬", "逼问", "震慑", "intimidate"], reason: "借气势或压力迫使对方让步", idea: "先想清角色愿意把压力施加到什么程度，也给同伴一个劝阻的机会。", reply: "我收起笑意，压低声音：这件事，我希望你能认真回答。" },
  { skill: "潜行", words: ["潜行", "悄悄", "偷偷", "蹑手蹑脚", "不惊动", "避开视线", "隐蔽", "躲起来", "藏起来", "stealth", "sneak"], reason: "移动或藏身时尽量避免被察觉", idea: "先描述你利用的掩护和退路；也可以让同伴用谈话吸引注意。", reply: "我放轻脚步，尽量借着现有的掩护移动，同时留意身后的退路。" },
  { skill: "锁匠", words: ["锁匠", "开锁", "撬锁", "锁孔", "门锁", "lockpick"], reason: "尝试操作机械锁具", idea: "先向 KP 问清锁具和手边工具的情况，也许能找到更省事的进入方式。", reply: "我先看看锁具的结构，再确认手头有没有合适的工具。" },
  { skill: "急救", words: ["急救", "包扎", "止血", "伤口", "救人", "绷带", "first aid"], reason: "为伤者进行即时处理", idea: "一边安抚伤者，一边请同伴寻找可用物资或看守周围。", reply: "我蹲下查看伤势，先做力所能及的应急处理。谁能帮我留意一下周围？" },
  { skill: "医学", words: ["医学", "诊断", "病症", "验尸", "尸检", "病历", "medicine"], reason: "以医学知识分析症状、病史或遗体", idea: "把亲眼观察与猜测分开说，先请 KP 描述你能检查到的情况。", reply: "我想仔细检查一下，把能直接观察到的情况记下来，再考虑可能的解释。" },
  { skill: "机械维修", words: ["机械", "修理", "维修", "故障", "引擎", "齿轮", "repair"], reason: "检查或修复机械装置", idea: "试着边检查边抱怨一句这玩意的保养，再请同伴递工具。", reply: "我先检查装置哪里出了问题，暂时不乱动，看看有没有能安全处理的地方。" },
  { skill: "攀爬", words: ["攀爬", "爬上", "翻墙", "爬墙", "攀登", "climb"], reason: "借助支撑点向高处移动", idea: "先找落脚点和保护措施，邀请同伴帮忙固定或接应。", reply: "我想先试试支撑点是否牢靠，再决定怎么往上爬。能帮我在下面接应吗？" },
  { skill: "闪避", words: ["闪避", "躲开", "闪开", "避开攻击", "dodge"], reason: "在威胁临近时尝试避让", idea: "把注意力放在退路和掩护上，先说出你准备怎样避让，结果交给 KP。", reply: "我下意识地向旁边避让，尽量朝有掩护的方向退开。" },
  { skill: "斗殴", aliases: ["格斗(斗殴)", "格斗（斗殴）"], words: ["斗殴", "挥拳", "揍", "抓住", "扭打", "踢", "拳头", "搏斗", "punch", "brawl"], reason: "近身制服、抓取或攻击，需要 KP 确认具体方式", idea: "说清你的目标是阻止、脱身还是攻击；也给同伴留一个能配合的动作。", reply: "我试着控制住对方的动作，先争取让同伴能安全退开。" },
];

const clip = (value: string, length: number) => [...value].slice(0, length).join("");

/** Copies an allowlist at the actual provider boundary, dropping all surplus fields. */
export function buildTableSageContext(input: TableSageInput) {
  return {
    draft: clip(input.draft, 3000),
    actor: {
      name: clip(input.actor?.name || "调查员", 160),
      persona: clip(input.actor?.persona ?? "", 1600),
      knownFacts: (input.actor?.knownFacts ?? []).filter((fact) => typeof fact === "string").slice(0, 12).map((fact) => clip(fact, 400)),
    },
    messages: (input.visibleMessages ?? []).filter((message) => message.knownToCharacter === true)
      .slice(-12).map((message) => ({ speaker: clip(message.speaker, 160), text: clip(message.text, 800) })),
  };
}

export type TableSageContext = ReturnType<typeof buildTableSageContext>;

export function suggestTableSage(input: Pick<TableSageInput, "draft" | "actor">): TableSageSuggestions {
  const draft = input.draft.trim().toLowerCase();
  if (!draft) return { skills: [], ideas: [], replies: [] };
  const ranked = ACTION_RULES.map((rule, index) => ({ rule, index, score: rule.words.reduce((score, word) => score + (draft.includes(word) ? 1 : 0), 0) }))
    .filter(({ score }) => score > 0).sort((left, right) => right.score - left.score || left.index - right.index).slice(0, 3);
  const rules = ranked.map(({ rule }) => rule);
  const skills = rules.map((rule) => {
    const available = Object.entries(input.actor?.skills ?? {}).find(([name]) => [rule.skill, ...(rule.aliases ?? [])].includes(name));
    return { skill: available?.[0] ?? rule.skill, reason: rule.reason, ...(available && Number.isFinite(available[1]) ? { value: available[1] } : {}) };
  });
  return {
    skills,
    ideas: rules.length ? rules.map((rule) => rule.idea) : ["给这个动作加一个符合角色习惯的小细节，顺势把话递给同伴。", "把你的猜测说成一个问题，先问 KP 你实际能看见或听见什么。"],
    replies: [
      { label: "顺着行动", text: rules[0]?.reply ?? `我想试着${clip(input.draft.trim().replace(/^[我想要准备打算]+/u, ""), 160)}，先看看眼前的情况再决定下一步。` },
      { label: "邀请同伴", text: "我有个主意，不过一个人可能顾不过来。谁愿意和我一起试试？" },
      { label: "带点性格", text: "我把到了嘴边的话咽了回去，想了想，还是决定先把自己的打算告诉同伴。" },
    ],
  };
}
