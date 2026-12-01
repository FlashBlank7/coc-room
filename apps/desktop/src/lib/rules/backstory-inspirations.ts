import { secureRandomInt, type RandomIntSource } from "@coc-room/protocol";

export const backstoryInspirations = {
  treasuredPossessions: [
    "一把齿口磨平的铜钥匙。家已拆了，我还是把它挂在钥匙圈最里头。",
    "一张退回来的汇款单。母亲在背面写了三个字：够用了。",
    "弟弟教我认星时画的那张天图，北方画反了，但我认得他的字。",
    "一只走快七分钟的表。我们家赶早班车的人都按它起床。",
    "一只铁皮饭盒，盖子上凹进去的那块恰好能搁住筷子。",
  ],
  ideologyBeliefs: [
    "证人的话要让他自己看一遍。他曾经签过一份连自己都读不懂的证词。",
    "在码头长大的人知道，哪怕昨天吵翻了，今天有人落水也要伸手。",
    "我相信死者有权保留自己的名字。这几年我替义冢补写了十七块木牌。",
    "饭桌上总得留个空位。小时候我也在别人家的空位上吃过饭。",
  ],
  significantPeople: [
    "街角的钟表匠教会我如何听出细微的杂音。现在他的耳朵不好了，常托我替他听。",
    "曾在雨里替我守住末班车的售票员；直到她失踪，我才发现自己连她姓什么都不知道。",
    "姐姐每个月寄来的信只有半页，另一半特意留给我写回信。",
    "旧报社的校对员认得我的笔迹。他替我留着第一篇稿子，上面全是红圈。",
  ],
  meaningfulLocations: [
    "渡口候船室最靠墙的长凳。我和父亲最后一次谈话就在那儿，船晚了两小时。",
    "已改成裁缝铺的小学教室。门框上还留着我们比身高刻下的几道线。",
    "医院锅炉房旁边的小院。值夜班的人知道，凌晨两点那里能讨到一杯热茶。",
    "车站背面的窄巷。每天落日照到第三扇窗时，有人会练同一首曲子。",
  ],
  traits: [
    "出门前会把第二双袜子塞进包里，谁淋了雨都能用上。",
    "听别人讲难堪的事时，总会低头做点小活，好让对方不必看着自己的眼睛。",
    "记得每一条走过的街，却老是把人名记成他们初见时点的菜。",
    "怕听电话里的沉默，所以挂断前总会先说出下一次见面的日子。",
  ],
  conceptPrompts: [
    "替一位不识字的老顾客读了十年家书的邮差，最近认出两封信出自不同的人。",
    "替歌剧院修布景的木匠，靠手上的旧账本认得半座城市的后门。",
    "上岸后靠修伞为生的水手，听见一句熟悉的方言就会停下手里的活。",
    "偏远诊所的接线员，把每一次求救的来电时间都记在袖口里。",
  ],
} as const;

export type InspirationField = keyof typeof backstoryInspirations;

export function pickRandomInspiration(field: InspirationField, excludeValue?: string, rng: RandomIntSource = secureRandomInt): string {
  const candidates = backstoryInspirations[field].filter(value => value !== excludeValue);
  const index = rng(candidates.length);
  if (!Number.isInteger(index) || index < 0 || index >= candidates.length) throw new RangeError("灵感表随机索引越界");
  return candidates[index]!;
}
