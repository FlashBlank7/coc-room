import type { ActivityAction } from "./table-activities.js";
import type { CheckTableAction } from "./table-checks.js";
import type { StoryAction } from "./table-story.js";

export type TableAction = ActivityAction | CheckTableAction | StoryAction;
export function isActivityAction(action: TableAction): action is ActivityAction { return action.kind.startsWith("activity."); }
export function isTableCheckAction(action: TableAction): action is CheckTableAction { return action.kind.startsWith("checkTable."); }

export function tableActionLabel(action: TableAction): string {
  switch (action.kind) {
    case "story.viewpoint": return "现场视角 · " + action.location;
    case "activity.entry.open": return "发起入场";
    case "activity.entry.ready": return action.ready ? "已准备入场" : "取消入场准备";
    case "activity.entry.selection.open": return "开始选择目的地";
    case "activity.entry.choose": return "确认目的地";
    case "activity.entry.start": return "调查员正式入场";
    case "activity.entry.cancel": return "取消入场";
    case "activity.location.publish": return "地点已揭示 · " + action.name;
    case "activity.location.move": return "移动地点";
    case "activity.character.move": return "移动角色标记";
    case "activity.investigation.open": return "发起调查";
    case "activity.investigation.ready": return action.ready ? "已准备调查" : "取消调查准备";
    case "activity.investigation.start": return "开始调查";
    case "activity.investigation.reveal": return "揭示地点信息 · " + action.text;
    case "activity.investigation.cancel": return "取消调查";
    case "activity.canvas.stroke.add": return "在共享画布上落笔";
    case "activity.canvas.stroke.remove": return "撤去笔迹";
    case "activity.canvas.clear": return "清除笔迹";
    case "activity.day.set": return "场景状态 · 第 " + action.day + " 天";
    case "checkTable.configure": return "调整桌上检定设置";
    case "checkTable.create": return "发起检定 · " + action.skill;
    case "checkTable.ready": return "准备检定";
    case "checkTable.choose": return "选择检定顺序";
    case "checkTable.advance": return "结算检定顺序";
    case "checkTable.cancel": return "本次检定结束";
    case "checkTable.skip": return "略过检定 · " + action.note;
    case "story.clue.publish": return "获得线索 · " + action.title;
    case "story.clue.give": return action.fromCharacterId ? "分享线索" : "调查员获得线索";
    case "story.npc.place": return "更新人物所在地";
    case "story.incident": return action.text;
    case "story.ending": return "结局 · " + action.title;
  }
}
