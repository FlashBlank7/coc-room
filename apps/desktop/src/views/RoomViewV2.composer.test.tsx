// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createRoomWorldStateV2, roomEventV2Schema, type RoomEventViewV2 } from "@coc-room/protocol";
import type { RoomRecord } from "../data/repository";
import type { RoomSessionV2 } from "../network/RoomSessionV2";
import { ROOM_EVENT_REFERENCE_MIME } from "../lib/public-event-reference-v2";
import { TABLE_SKILL_DRAG_MIME } from "../components/room/v2/TableCheckComposer";
import { RoomViewV2 } from "./RoomViewV2";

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
