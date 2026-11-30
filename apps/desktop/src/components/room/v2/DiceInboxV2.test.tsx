// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoomWorldStateV2, roomEventV2Schema, type ChatEventReferenceV2, type Coc7Character, type RoomEventV2, type RoomEventViewV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { publicReferenceForEvent, readPublicEventReferenceDrop, resolvePublicEventReference, ROOM_EVENT_REFERENCE_MIME } from "../../../lib/public-event-reference-v2";
import { PublicEventReferenceV2 } from "./PublicEventReferenceV2";
import { TableCheckFloatingDice } from "./TableCheckFloatingDice";

afterEach(()=>{ cleanup(); localStorage.clear(); });
const id = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12,"0")}`;
function event(index: number, type: string, payload: unknown, audience = {kind:"room"}): RoomEventV2 {
  return { protocolVersion:2, roomId:"room", eventId:id(index), sequence:index, sender:{seatId:"player",role:"player",displayName:"森川",extensions:{}}, occurredAt:"2026-11-28T00:00:00Z",audience,type,payload } as RoomEventV2;
}
const views = (...events: RoomEventV2[]): RoomEventViewV2[] => events.map(event=>({view:"full",event}));
const dice = (index: number) => event(index,"dice.result",{reason:"检查足迹",result:{kind:"standard",expression:"1d6",count:1,sides:6,modifier:0,rolls:[4],total:4}});
function character(): Coc7Character {
  return { schemaVersion:1,id:"character",ownerPeerId:"player",name:"森川",playerName:"小森",occupation:"记者",age:27,residence:"私人住址",birthplace:"私人出生地",
    characteristics:{str:50,con:50,siz:50,dex:50,app:50,int:50,pow:50,edu:50,luck:50},
    derived:{hitPoints:10,maxHitPoints:10,magicPoints:10,maxMagicPoints:10,sanity:50,maxSanity:99,movementRate:8,build:0,damageBonus:"0"},
    skills:[{id:"spot",name:"侦查",value:70,baseValue:25,checked:false}],
    status:{temporaryInsanity:false,indefiniteInsanity:false,majorWound:false,dying:false,unconscious:false},inventory:[{id:"private",name:"私藏物品",quantity:1,description:"秘密",equipped:false}],
    background:{personalDescription:"私人外貌",ideologyAndBeliefs:"秘密信仰",significantPeople:"",meaningfulLocations:"",treasuredPossessions:"",traits:"",injuriesAndScars:"",phobiasAndManias:"",arcaneTomesSpellsAndArtifacts:"",encountersWithStrangeEntities:""},notes:"KP 秘密笔记",updatedAt:"2026-11-28T00:00:00Z",extensions:{secret:"私人扩展"}};
}
describe("public room event inbox",()=>{
  it("counts incoming real public events, clears on opening and remembers reads across remount/replay", async()=>{
    const session = {isHost:true,localSeat:{seatId:"keeper"}} as RoomSessionV2;
    const world = createRoomWorldStateV2("room");
    const privateEvent = {...dice(2),audience:{kind:"host" as const}};
    const firstViews = views(dice(1),privateEvent);
    const ui = render(<TableCheckFloatingDice session={session} world={world} views={firstViews}/>);
    expect(screen.getByLabelText("2 条未读房间事件")).toBeTruthy();
    fireEvent.click(screen.getByRole("button",{name:"展开骰子，0 条待批准检定"}));
    expect(screen.getByLabelText("骰子收件箱").textContent).toContain("房间事件收件箱 · 2");
    await waitFor(()=>expect(screen.queryByLabelText("1 条未读房间事件")).toBeNull());
    ui.unmount();
    const replay=render(<TableCheckFloatingDice session={session} world={world} views={firstViews}/>);
    expect(screen.queryByLabelText("1 条未读房间事件")).toBeNull();
    replay.rerender(<TableCheckFloatingDice session={session} world={world} views={views(dice(1),privateEvent,dice(3))}/>);
    expect(screen.getByLabelText("1 条未读房间事件")).toBeTruthy();
    replay.unmount();
    render(<TableCheckFloatingDice session={session} world={createRoomWorldStateV2("other-room")} views={views(dice(1))}/>);
    expect(screen.getByLabelText("1 条未读房间事件")).toBeTruthy();
  });
  it("selects and drags typed identity-only references from real events",()=>{
    const onReference=vi.fn();const setData=vi.fn();
    render(<TableCheckFloatingDice session={{isHost:true,localSeat:{seatId:"keeper"}} as RoomSessionV2} world={createRoomWorldStateV2("room")} views={views(dice(1))} onReference={onReference}/>);
    fireEvent.click(screen.getByRole("button",{name:"展开骰子，0 条待批准检定"}));
    fireEvent.click(screen.getByRole("button",{name:"引用掷骰：森川 · 4"}));
    expect(onReference).toHaveBeenCalledWith({kind:"dice",eventId:id(1)});
    fireEvent.dragStart(screen.getByRole("button",{name:"引用掷骰：森川 · 4"}).closest("article")!,{dataTransfer:{setData}});
    expect(setData).toHaveBeenCalledWith(ROOM_EVENT_REFERENCE_MIME,JSON.stringify({kind:"dice",eventId:id(1)}));
  });
  it("lets KP inspect a privately addressed event but forbids public selection and drag",()=>{
    const privateEvent={...dice(1),audience:{kind:"seats" as const,seatIds:["player"]}};
    const onReference=vi.fn();const setData=vi.fn();const preventDefault=vi.fn();
    render(<TableCheckFloatingDice session={{isHost:true,localSeat:{seatId:"keeper"}} as RoomSessionV2} world={createRoomWorldStateV2("room")} views={views(privateEvent)} onReference={onReference}/>);
    fireEvent.click(screen.getByRole("button",{name:"展开骰子，0 条待批准检定"}));
    expect(screen.getByText("私密，仅限获准成员",{exact:false})).toBeTruthy();
    expect(screen.queryByRole("button",{name:"引用掷骰：森川 · 4"})).toBeNull();
    const disclosure=screen.getByRole("button",{name:"掷骰 · 森川 · 4 · 查看"});
    expect(disclosure.closest("article")).toHaveProperty("draggable",false);
    fireEvent.dragStart(disclosure.closest("article")!,{dataTransfer:{setData},preventDefault});expect(setData).not.toHaveBeenCalled();
    fireEvent.click(disclosure);expect(screen.getByLabelText("私密事件：森川 · 4").textContent).toContain("检查足迹");
    expect(onReference).not.toHaveBeenCalled();expect(resolvePublicEventReference({kind:"dice",eventId:id(1)},views(privateEvent))).toBeUndefined();
  });
  it.each([
    {kind:"activity.entry.ready",activityId:"a",tableSeatId:"t",ready:true},
    {kind:"activity.entry.start",activityId:"a"},
    {kind:"activity.investigation.start",activityId:"a"},
    {kind:"checkTable.ready",id:"c"},
    {kind:"checkTable.choose",id:"c",position:2},
    {kind:"checkTable.advance",id:"c",lottery:["p"]},
    {kind:"activity.day.set",day:3},
    {kind:"activity.canvas.stroke.remove",strokeId:"stroke"},
    {kind:"story.npc.place",npcId:"npc",locationId:null},
  ])("has an explicit safe read-only presentation for $kind",action=>{
    const entry=event(1,"table.action",{action});const reference=publicReferenceForEvent(entry)!;
    expect(reference).toBeTruthy();expect(resolvePublicEventReference(reference,views(entry))?.title).toBeTruthy();
    render(<PublicEventReferenceV2 reference={reference} views={views(entry)}/>);fireEvent.click(screen.getByRole("button"));
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });
  it("renders actual approved public card attributes and skills without private fields or controls",()=>{
    const cardEvent=event(2,"table.seat.character.assigned",{tableSeatId:"table",character:character()});
    const reference=publicReferenceForEvent(cardEvent)!;
    const resolved=resolvePublicEventReference(reference,views(cardEvent));
    expect(JSON.stringify(resolved)).not.toMatch(/KP 秘密|私人|私藏|秘密信仰/);
    render(<PublicEventReferenceV2 reference={reference} views={views(cardEvent)}/>);
    expect(screen.getByText("记者 · HP 10/10 · SAN 50 · 1 项技能")).toBeTruthy();
    fireEvent.click(screen.getByRole("button",{name:"角色卡 · 森川 · 查看"}));
    expect(screen.getByLabelText("公开引用：森川").textContent).toContain("侦查 70");
    expect(screen.getByText("HP 10/10 · MP 10/10 · SAN 50/99")).toBeTruthy();
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });
  it("rejects kind spoofing, private/redacted/missing events and embedded payloads",()=>{
    expect(resolvePublicEventReference({kind:"character",eventId:id(1)},views(dice(1)))).toBeUndefined();
    expect(resolvePublicEventReference({kind:"dice",eventId:id(1)},views({...dice(1),audience:{kind:"host"}}))).toBeUndefined();
    expect(resolvePublicEventReference({kind:"dice",eventId:id(1)},[])).toBeUndefined();
    expect(readPublicEventReferenceDrop({getData:()=>JSON.stringify({kind:"dice",eventId:id(1),payload:{secret:"hidden"}})})).toBeUndefined();
    expect(readPublicEventReferenceDrop({getData:()=>"not-json"})).toBeUndefined();
  });
  it("persists typed references with commentary and replays a viewable check rather than an action",()=>{
    const request=event(1,"check.requested",{requestId:"check",characterId:"character",characterName:"森川",skillName:"侦查",proposedTarget:70,suggestedDifficulty:"hard",reason:"观察脚印"});
    const reference: ChatEventReferenceV2={kind:"check",eventId:request.eventId};
    const chat=roomEventV2Schema.parse(event(2,"chat.message",{message:"请看这次检定",format:"plain",references:[reference]}));
    const replay=roomEventV2Schema.parse(JSON.parse(JSON.stringify(chat)));
    expect(replay.type === "chat.message" && replay.payload.references).toEqual([reference]);
    render(<PublicEventReferenceV2 reference={reference} views={views(request,replay)}/>);
    expect(screen.getByText(/建议目标值 70.*建议难度 困难/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button",{name:"检定 · 森川 · 侦查 · 查看"}));
    expect(screen.getByLabelText("公开引用：森川 · 侦查").textContent).toContain("观察脚印");
    expect(screen.getByLabelText("公开引用：森川 · 侦查").textContent).toContain("困难");
    expect(screen.queryByRole("button",{name:/批准|掷骰|裁定/})).toBeNull();
  });
  it("resolves only public presentation fields for every other supported kind",()=>{
    const entity = {entityId:"npc",kind:"npc",name:"门房",description:"他倚着门。",audience:{kind:"room"},archived:false,data:{secret:"幕后真相"},extensions:{secret:"秘密"}};
    const npc=event(1,"entity.upserted",{entity});
    const scene=event(2,"entity.upserted",{entity:{...entity,entityId:"scene",kind:"scene",name:"大厅"}});
    const focused=event(3,"scene.focused",{sceneEntityId:"scene"});
    const clue=event(4,"table.action",{action:{kind:"story.clue.publish",artifactId:"clue",title:"票根",body:"背面有编号。",characterIds:[]}});
    const story=event(5,"table.action",{action:{kind:"story.incident",text:"灯突然灭了。"}});
    const log=views(npc,scene,focused,clue,story);
    for(const entry of [npc,focused,clue,story]){
      const presentation=resolvePublicEventReference(publicReferenceForEvent(entry)!,log);
      expect(presentation).toBeTruthy(); expect(JSON.stringify(presentation)).not.toMatch(/幕后真相|秘密/);
      const ui=render(<PublicEventReferenceV2 reference={publicReferenceForEvent(entry)!} views={log}/>);
      fireEvent.click(ui.getByRole("button")); expect(ui.container.querySelector("section")).toBeTruthy();ui.unmount();
    }
  });
});
