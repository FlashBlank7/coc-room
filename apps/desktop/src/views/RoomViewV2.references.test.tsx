// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createRoomWorldStateV2, roomEventV2Schema, type RoomEventViewV2 } from "@coc-room/protocol";
import type { RoomRecord } from "../data/repository";
import type { RoomSessionV2 } from "../network/RoomSessionV2";
import { ROOM_EVENT_REFERENCE_MIME } from "../lib/public-event-reference-v2";
import { RoomViewV2 } from "./RoomViewV2";

afterEach(()=>{cleanup();localStorage.clear();});
const room={id:"reference-room",name:"引用试验",protocolVersion:2,localRole:"host",localPeerId:"host-peer",hostPeerId:"host-peer",localSeatId:"host",hostSeatId:"host"} as RoomRecord;
const roll=roomEventV2Schema.parse({protocolVersion:2,roomId:room.id,eventId:"00000000-0000-4000-8000-000000000001",sequence:1,sender:{seatId:"player",role:"player",displayName:"森川",extensions:{}},occurredAt:"2026-11-28T00:00:00Z",audience:{kind:"room"},type:"dice.result",payload:{reason:"检查足迹",result:{kind:"standard",expression:"1d6",count:1,sides:6,rolls:[4],modifier:0,total:4}}});
const reference={kind:"dice" as const,eventId:roll.eventId};
it("sends selected/dropped public references with the user's text, retains them on failure and replays for a player",async()=>{
  const submitConfirmed=vi.fn().mockRejectedValueOnce(new Error("连接断开")).mockResolvedValue("sent");
  const session={isHost:true,room,localSeat:{seatId:"host",role:"host",displayName:"KP"},submitConfirmed} as unknown as RoomSessionV2;
  const props={room,session,views:[{view:"full",event:roll}] as RoomEventViewV2[],world:createRoomWorldStateV2(room.id),seats:[],paths:{},authenticationState:"authenticated" as const,setConnectionError:vi.fn(),onLeave:vi.fn()};
  const ui=render(<RoomViewV2 {...props}/>);
  fireEvent.click(screen.getByRole("button",{name:"展开骰子，0 条待批准检定"}));
  fireEvent.click(screen.getByRole("button",{name:"引用掷骰：森川 · 4"}));
  const input=screen.getByRole("textbox",{name:"现场发言"});
  fireEvent.drop(input,{dataTransfer:{getData:(mime:string)=>mime===ROOM_EVENT_REFERENCE_MIME?JSON.stringify(reference):""}});
  expect(within(screen.getByLabelText("发言引用")).getAllByRole("button",{name:/移除引用/})).toHaveLength(1);
  fireEvent.change(input,{target:{value:"足迹通向门外，请继续。"}});
  fireEvent.click(screen.getByRole("button",{name:"发送消息"}));
  await waitFor(()=>expect(props.setConnectionError).toHaveBeenCalledWith("连接断开"));
  expect(screen.getByLabelText("发言引用")).toBeTruthy();expect(input).toHaveProperty("value","足迹通向门外，请继续。");
  fireEvent.click(screen.getByRole("button",{name:"发送消息"}));
  await waitFor(()=>expect(screen.queryByLabelText("发言引用")).toBeNull());
  expect(submitConfirmed).toHaveBeenLastCalledWith(expect.objectContaining({type:"chat.message",payload:{message:"足迹通向门外，请继续。",format:"plain",references:[reference]}}));
  const sent=roomEventV2Schema.parse({...roll,eventId:"00000000-0000-4000-8000-000000000002",sequence:2,type:"chat.message",payload:submitConfirmed.mock.calls[1]![0].payload});
  ui.unmount();
  const replay=JSON.parse(JSON.stringify([{view:"full",event:roll},{view:"full",event:sent}])) as RoomEventViewV2[];
  render(<RoomViewV2 {...props} room={{...room,localRole:"player",localSeatId:"player"}} session={undefined} readOnly views={replay}/>);
  expect(screen.getByText("足迹通向门外，请继续。")).toBeTruthy();
  fireEvent.click(screen.getByRole("button",{name:"掷骰 · 森川 · 4 · 查看"}));
  expect(screen.getByLabelText("公开引用：森川 · 4").textContent).toContain("各骰4");
  expect(screen.queryByRole("button",{name:/批准检定/})).toBeNull();
});
