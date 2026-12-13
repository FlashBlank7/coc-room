// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createRoomWorldStateV2, roomEventV2Schema, type RoomEventViewV2 } from "@coc-room/protocol";
import type { RoomRecord } from "../data/repository";
import type { RoomSessionV2 } from "../network/RoomSessionV2";
import { ROOM_EVENT_REFERENCE_MIME } from "../lib/public-event-reference-v2";
import { TABLE_SKILL_DRAG_MIME } from "../components/room/v2/TableCheckComposer";
import type { RoomCharacterWorkbenchProps } from "../components/characters/wizard/RoomCharacterWorkbench";
import { useAppStore } from "../store/app-store";
import { RoomViewV2 } from "./RoomViewV2";

vi.mock("../components/characters/wizard/RoomCharacterWorkbench", () => ({
  RoomCharacterWorkbench: ({ open, tableSeatId, onZoomOut }: RoomCharacterWorkbenchProps) => <section role="dialog" aria-label="原位车卡台" hidden={!open}>
    <p>正在车卡的席位 {tableSeatId}</p><button onClick={onZoomOut}>暂收起回桌面</button>
  </section>,
}));

afterEach(() => {cleanup();localStorage.clear();sessionStorage.clear();});
function fixture(keeper = true, views: RoomEventViewV2[] = []) {
  const room={id:"composer-room",name:"发言试验",protocolVersion:2,localRole:keeper?"host":"player",localPeerId:"peer",hostPeerId:"host-peer",localSeatId:keeper?"host":"player",hostSeatId:"host"} as RoomRecord;
  const world=createRoomWorldStateV2(room.id);
  const submitConfirmed=vi.fn().mockResolvedValue("sent");
  const session={isHost:keeper,room,world,localSeat:{seatId:room.localSeatId,role:keeper?"host":"player",displayName:keeper?"KP":"调查员"},submitConfirmed} as unknown as RoomSessionV2;
  return {room,world,session,views,seats:[],paths:{},authenticationState:"authenticated" as const,setConnectionError:vi.fn(),onLeave:vi.fn(),submitConfirmed};
}

it.each([true,false])("keeps the default composer clean and preserves the %s keeper draft through menu, Escape, attach and cancel", keeper => {
  render(<RoomViewV2 {...fixture(keeper)}/>);
  const composer=screen.getByLabelText("发言输入区");
  const scoped=within(composer);
  const input=scoped.getByRole("textbox",{name:"现场发言"});
  fireEvent.change(input,{target:{value:"我想再看看门边。"}});
  expect(input).toHaveAttribute("rows","1");
  expect(scoped.queryByLabelText("聊天附加检定")).toBeNull();
  expect(scoped.queryByLabelText("可拖动检定技能")).toBeNull();
  expect(scoped.queryByText(/Enter 发送/)).toBeNull();
  expect(scoped.getByRole("button",{name:"贤者之书"})).toHaveAttribute("aria-expanded","false");
  const actions=scoped.getByRole("button",{name:"发言操作"});
  const details=actions.closest("details")!;
  details.open=true;
  scoped.getByRole("button",{name:"附加检定"}).focus();
  fireEvent.keyDown(document,{key:"Escape"});
  expect(details.open).toBe(false);
  expect(actions).toHaveFocus();
  details.open=true;
  fireEvent.click(scoped.getByRole("button",{name:"附加检定"}));
  expect(details.open).toBe(false);
  expect(scoped.getByRole("combobox",{name:"附加检定项目"})).toHaveFocus();
  fireEvent.change(scoped.getByRole("combobox",{name:"附加检定项目"}),{target:{value:"侦查"}});
  fireEvent.click(scoped.getByRole("button",{name:"取消附加检定"}));
  expect(scoped.queryByLabelText("聊天附加检定")).toBeNull();
  expect(input).toHaveValue("我想再看看门边。");
  expect(input).toHaveFocus();
});

it("attaches a dropped skill without opening tools and leaves the sentence editable", () => {
  render(<RoomViewV2 {...fixture(false)}/>);
  const input=screen.getByRole("textbox",{name:"现场发言"});
  fireEvent.change(input,{target:{value:"我寻找窗边的足迹。"}});
  fireEvent.drop(input,{dataTransfer:{getData:(mime:string)=>mime===TABLE_SKILL_DRAG_MIME?JSON.stringify({skill:"侦查",difficulty:"hard"}):""}});
  expect(screen.getByRole("combobox",{name:"附加检定项目"})).toHaveValue("侦查");
  expect(screen.getByLabelText("附加检定难度")).toHaveValue("hard");
  expect(input).toHaveValue("我寻找窗边的足迹。");
});

it("lets an unassigned player chat from setup and keeps the same composer through the first act", async () => {
  const props = fixture(false);
  const world = {
    ...props.world, sharedTable: true,
    members: new Map([["player", { seatId: "player", displayName: "森川", gameRole: "unassigned" as const }]]),
    tableSeats: new Map([["chair", { tableSeatId: "chair", keeperSeatId: "host", occupantSeatId: "player", occupantKind: "human" as const, gameRole: "unassigned" as const, name: "森川" }]]),
  };
  const view = render(<RoomViewV2 {...props} world={world} />);
  expect(screen.getByRole("heading", { name: /桌边闲聊/ })).toBeTruthy();
  expect(screen.getByText("本桌还没选择模组。可以先聊天、准备角色，或直接即兴开场。")).toBeTruthy();
  expect(screen.queryByRole("region", { name: "目标时空" })).toBeNull();
  const input = screen.getByRole("textbox", { name: "现场发言" });
  fireEvent.change(input, { target: { value: "我还在选调查员。" } });
  fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
  await waitFor(() => expect(props.submitConfirmed).toHaveBeenCalledWith(expect.objectContaining({ type: "chat.message", payload: { message: "我还在选调查员。", format: "plain" } })));
  await waitFor(() => expect(input).toHaveValue(""));
  fireEvent.change(input, { target: { value: "这句还没发。" } });

  const scene = { schemaVersion: 2 as const, entityId: "first-act", revision: 1, kind: "scene" as const,
    name: "第一幕", description: "", artifactIds: [], audience: { kind: "room" as const }, data: {}, extensions: {} };
  view.rerender(<RoomViewV2 {...props} world={{ ...world, activeSceneEntityId: scene.entityId, entities: new Map([[scene.entityId, scene]]) }} />);
  expect(screen.getByRole("textbox", { name: "现场发言" })).toBe(input);
  expect(input).toHaveValue("这句还没发。");
});

it("zooms an own investigator's live draft in place and can resume it after chatting", async () => {
  const props = fixture(false);
  const world = {
    ...props.world, sharedTable: true,
    tableSeats: new Map([["chair", { tableSeatId: "chair", keeperSeatId: "host", occupantSeatId: "player", occupantKind: "human" as const, gameRole: "investigator" as const, name: "森川" }]]),
  };
  Object.assign(props.session, { chargenPreviews: new Map([["player", {
    kind: "chargen.preview", connectionId: "connection", expiresAt: "2026-12-11T01:00:00Z", revision: 1,
    seatId: "player", tableSeatId: "chair", seatEpoch: 0,
    preview: { seatId: "player", draftId: "draft", seq: 1, mode: "classic_dice", stepIndex: 1, stepLabel: "属性设定", rollSetNumber: 1 },
  }]]) });
  const previousView = useAppStore.getState().activeView;
  render(<RoomViewV2 {...props} world={world} />);
  fireEvent.click(screen.getByRole("button", { name: /正在锚定身份.*我的座位/ }));
  const workbench = screen.getByRole("dialog", { name: "原位车卡台" });
  expect(within(workbench).getByText("正在车卡的席位 chair")).toBeTruthy();
  expect(useAppStore.getState().activeView).toBe(previousView);
  fireEvent.click(within(workbench).getByRole("button", { name: "暂收起回桌面" }));
  expect(screen.queryByRole("dialog", { name: "原位车卡台" })).toBeNull();
  const input = screen.getByRole("textbox", { name: "现场发言" });
  fireEvent.change(input, { target: { value: "我刚投了九十！" } });
  fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
  await waitFor(() => expect(props.submitConfirmed).toHaveBeenCalledWith(expect.objectContaining({ type: "chat.message", payload: { message: "我刚投了九十！", format: "plain" } })));
  fireEvent.click(screen.getByRole("button", { name: /车卡台已暂收起.*继续车卡/ }));
  expect(screen.getByRole("dialog", { name: "原位车卡台" })).toBe(workbench);
});

it("allows sending a public reference alone with its visible title", async () => {
  const roll=roomEventV2Schema.parse({protocolVersion:2,roomId:"composer-room",eventId:"00000000-0000-4000-8000-000000000001",sequence:1,sender:{seatId:"player",role:"player",displayName:"森川",extensions:{}},occurredAt:"2026-11-28T00:00:00Z",audience:{kind:"room"},type:"dice.result",payload:{reason:"检查足迹",result:{kind:"standard",expression:"1d6",count:1,sides:6,rolls:[4],modifier:0,total:4}}});
  const props=fixture(true,[{view:"full",event:roll}]);
  render(<RoomViewV2 {...props}/>);
  const reference={kind:"dice",eventId:roll.eventId};
  fireEvent.drop(screen.getByRole("textbox",{name:"现场发言"}),{dataTransfer:{getData:(mime:string)=>mime===ROOM_EVENT_REFERENCE_MIME?JSON.stringify(reference):""}});
  const send=screen.getByRole("button",{name:"发送消息"});
  expect(send).toBeEnabled();
  fireEvent.click(send);
  await waitFor(()=>expect(props.submitConfirmed).toHaveBeenCalledWith(expect.objectContaining({type:"chat.message",payload:{message:"引用：森川 · 4",format:"plain",references:[reference]}})));
  await waitFor(()=>expect(screen.queryByLabelText("发言引用")).toBeNull());
});
