import { coc7CharacterSchema, modulePackageSchema, type Coc7Character, type KeeperGuideNoteV1, type ModulePackageV1 } from "@coc-room/protocol";
import type { LocalRepository, PersonalCharacterV2, StoredModule } from "../data/repository";
import { deriveCoc7Stats } from "./character-derivation";

export const WEB_TRIAL_SAMPLE_TITLE = "潮汐馆的第十三声";
export const WEB_TRIAL_SAMPLE_MODULE_ID = "org.coc-room.web-trial.tide-bell.v1";

const sampleExtension = "org.coc-room.web-trial.sample";
const sampleVersion = "tide-bell-v1";
const timestamp = "2026-11-15T00:00:00.000Z";
const sourceId = "tide-bell-source";
const sceneId = "tide-bell-recording-room";
const locationId = "tide-bell-tide-house";
const npcId = "tide-bell-lu";
const clueId = "tide-bell-back-of-toll-sheet";
const checkId = "tide-bell-spot-hidden-sheet";

const briefing = "1931 年，岬湾镇。你们是受镇报委托、来潮汐馆核对异常钟声的调查员。";
const opening = "风暴将至，潮汐馆的窗玻璃已经泛白。闭馆铃照例响了十二下。你们走进记录室时，锁好的壁柜里又传来一下，只有贴近门板才听得见。值夜的卢弦递过一条擦手巾：‘我都记在桌上了。麻烦你们看看，是我数错了吗？’";
const truth = "三十年前，上一任值夜人把溺亡船工的名字压在闭馆铃的铜片下面，让本该送往海上的第十三声困在柜中。今晚同样的潮位再次出现。念出那个名字，再打开窗，把扣住铃舌的铜片掀起，声音会顺着风回到海上。";
const npcPublic = "卢弦是潮汐馆的值夜员。她把钥匙放在桌上，希望你们帮她核对钟声。";
const npcPrivate = "卢弦小时候随母亲学过听潮。她害怕镇里把异响归咎于她，起初只谈值夜规矩。被问及旧记录时，她会指向桌上的点钟表。";
const locationPublic = "记录室的壁柜上着锁。桌上的点钟表沾了几滴水，临海窗被插销锁住。";
const revealText = "点钟表背面抄着一行旧字：‘第十三声留给海上没回来的人。念沈澄的名字，开窗，掀起铃舌上的铜片。’";
const failure = "你们没找到点钟表的夹层，柜门里又响了一下。若向卢弦问起旧纸，她会想起这张点钟表曾经装裱过，帮你们揭起表纸的一角。";
const closing = "窗被推开，调查员念出沈澄的名字。铜片掀起的那一刻，铃没再响。过了一会儿，海上很远的地方才传来一声钟。";
const sourceText = [briefing, opening, truth, npcPublic, npcPrivate, locationPublic, revealText, failure, closing].join("\n\n");

function sourceRef(excerpt: string) {
  const start = sourceText.indexOf(excerpt);
  return { sourceId, start, end: start + excerpt.length, excerpt };
}

function sourceNote(title: string, text: string): KeeperGuideNoteV1 {
  return { title, text, kind: "source", sources: [{ sourceId, excerpt: text }] };
}

function advice(title: string, text: string): KeeperGuideNoteV1 {
  return { title, text, kind: "advice", sources: [] };
}

const clueWhen = advice("何时揭示", "调查员翻查点钟表、透光找到夹层，或请卢弦帮忙揭开表纸时，可以发出这条线索。");
const onArrival = advice("登场时机", "读过开场后，调查员在记录室看到的人与物。");

const sampleModule: ModulePackageV1 = {
  schemaVersion: 1,
  moduleId: WEB_TRIAL_SAMPLE_MODULE_ID,
  revision: 1,
  metadata: {
    title: WEB_TRIAL_SAMPLE_TITLE,
    language: "zh-CN",
    authors: [],
    source: "CoC Room 原创浏览器试玩样例",
    summary: "风暴抵达岬湾镇前，潮汐馆的壁柜传来一声多余的闭馆铃。",
    createdAt: timestamp,
    updatedAt: timestamp,
  },
  overview: briefing,
  sourceDocuments: [{ id: sourceId, name: `${WEB_TRIAL_SAMPLE_TITLE}.txt`, mediaType: "text/plain" }],
  chapters: [{ id: "tide-bell-night-watch", title: "闭馆以后", order: 0, sceneIds: [sceneId], notes: "" }],
  scenes: [{
    id: sceneId,
    name: "潮汐馆记录室",
    description: "调查一声多出来的闭馆铃，决定如何处理记录室壁柜里的旧铃。",
    synopsis: "先问卢弦，再查点钟表背面的旧字。获得线索后，调查员可以按旧字行动。",
    playerDescription: opening,
    locationIds: [locationId],
    npcIds: [npcId],
    clueIds: [clueId],
    handoutIds: [],
    suggestedCheckIds: [checkId],
    keeperNotes: "直接翻查点钟表就能发现旧字。若选择迎光查看夹层，可用一次普通侦查检定试玩。失败后仍可向卢弦求助。",
    sourceRefs: [sourceRef(opening), sourceRef(truth)],
  }],
  locations: [{ id: locationId, name: "潮汐馆", description: "今晚的潮位与旧事发生当晚相同。", playerDescription: locationPublic, aliases: [], sourceRefs: [sourceRef(locationPublic)] }],
  npcs: [{ id: npcId, name: "卢弦", description: npcPrivate, playerDescription: npcPublic, role: "潮汐馆值夜员", motivation: "查清异常钟声，保住值夜工作。", traits: ["先确认门窗都锁好，才肯坐下来讲话。"], sourceRefs: [sourceRef(npcPrivate)] }],
  clues: [{ id: clueId, name: "点钟表背面的旧字", description: "旧字留下让第十三声回到海上的做法。卢弦不知道上面写了什么。", revealText, isCore: true, sourceRefs: [sourceRef(revealText)] }],
  handouts: [],
  suggestedChecks: [{ id: checkId, skill: "侦查", difficulty: "regular", purpose: "迎着窗光查看点钟表是否有夹层。", onSuccess: "你发现了点钟表的夹层。揭开表纸，公开「点钟表背面的旧字」。", onFailure: failure, sourceRefs: [sourceRef(failure)] }],
  keeperNotes: [{ id: "tide-bell-private-truth", title: "第十三声从哪里来", content: truth, relatedEntityIds: [sceneId, clueId], sourceRefs: [sourceRef(truth)] }],
  relations: [],
  keeperGuide: {
    schemaVersion: 1,
    truth,
    hook: briefing,
    clueTrail: [],
    timeline: [],
    endings: [],
    pacing: "公开旧字后，把是否依照它行动交给调查员。",
    preparation: {
      truth: sourceNote("主持人知道的真相", truth),
      hook: sourceNote("如何介入", briefing),
      essentials: [advice("先记住这件事", "调查只需找到点钟表背面的旧字。让线索推动故事，检定决定调查员是否要多问卢弦一句。")],
      playerBriefing: sourceNote("调查员开场前知道什么", briefing),
      publicClues: [{ clueId, text: revealText, when: clueWhen }],
      timeline: [advice("闭馆后", "若大家犹豫，可以再响一次第十三声，让他们注意壁柜或继续查纸。")],
      endings: [sourceNote("把最后一声送回海上", closing), advice("暂时离开", "调查员可以记下这次异常再离开。下一个相同潮位，第十三声仍会响起。")],
      cast: [{ npcId, notes: [sourceNote("卢弦怎么说、知道多少", npcPrivate)] }],
      scenes: [{
        sceneId,
        purpose: advice("这一幕要发生什么", "从异常钟声问到桌上的点钟表，把处理旧铃的决定留给调查员。"),
        openingDraft: opening,
        publicEntities: [
          { kind: "npc", entityId: npcId, text: npcPublic, when: onArrival },
          { kind: "location", entityId: locationId, text: locationPublic, when: onArrival },
        ],
        actions: [{ intent: "把点钟表举起来，对着窗光看。", response: advice("给一次侦查机会", "成功就发现夹层。失败后，卢弦仍可帮忙揭开表纸。"), checkId }],
        exits: [advice("拿到旧字之后", "让调查员决定是否打开窗、掀铜片，或者先追问这是谁的名字。")],
        pitfalls: [],
      }],
    },
  },
  extensions: { [sampleExtension]: sampleVersion },
};

function trialSkill(id: string, name: string, baseValue: number, value: number): Coc7Character["skills"][number] {
  return { id, name, baseValue, value, checked: false };
}

function starterCard(input: Pick<Coc7Character, "id" | "name" | "occupation" | "age" | "characteristics" | "skills">, description: string): PersonalCharacterV2 {
  const character = coc7CharacterSchema.parse({
    ...input,
    schemaVersion: 1,
    ownerPeerId: "web-trial-local",
    playerName: "试玩调查员",
    residence: "岬湾镇",
    birthplace: "",
    derived: deriveCoc7Stats(input),
    status: { temporaryInsanity: false, indefiniteInsanity: false, majorWound: false, dying: false, unconscious: false },
    inventory: [],
    background: {
      personalDescription: description,
      ideologyAndBeliefs: "",
      significantPeople: "",
      meaningfulLocations: "",
      treasuredPossessions: "",
      traits: "",
      injuriesAndScars: "",
      phobiasAndManias: "",
      arcaneTomesSpellsAndArtifacts: "",
      encountersWithStrangeEntities: "",
    },
    notes: "",
    updatedAt: timestamp,
    extensions: { [sampleExtension]: sampleVersion },
  });
  return { characterId: character.id, revision: 1, character, privateNotes: "", createdAt: timestamp, updatedAt: timestamp };
}

const starterCards = [
  starterCard({
    id: `${WEB_TRIAL_SAMPLE_MODULE_ID}.reporter`, name: "姜弥", occupation: "镇报记者", age: 28,
    characteristics: { str: 45, con: 55, siz: 50, dex: 60, app: 55, int: 70, pow: 55, edu: 65, luck: 50 },
    skills: [trialSkill("spot-hidden", "侦查", 25, 65), trialSkill("listen", "聆听", 20, 55), trialSkill("library-use", "图书馆使用", 20, 60), trialSkill("persuade", "说服", 10, 55)],
  }, "常替镇报核对旧照片和事故档案。上次来潮汐馆是为了借一张旧海图。"),
  starterCard({
    id: `${WEB_TRIAL_SAMPLE_MODULE_ID}.repairer`, name: "何照", occupation: "仪表修理员", age: 34,
    characteristics: { str: 60, con: 60, siz: 55, dex: 65, app: 45, int: 65, pow: 50, edu: 55, luck: 55 },
    skills: [trialSkill("spot-hidden", "侦查", 25, 55), trialSkill("listen", "聆听", 20, 45), trialSkill("mechanical-repair", "机械维修", 10, 70), trialSkill("locksmith", "锁匠", 1, 45)],
  }, "负责修理港口的潮汐仪和雾钟。今早来过潮汐馆，闭馆铃当时运转正常。"),
];

export function isWebTrialSample(item: Pick<ModulePackageV1, "extensions"> | Pick<Coc7Character, "extensions">): boolean {
  return item.extensions[sampleExtension] === sampleVersion;
}

export async function loadWebTrialSample(repository: LocalRepository): Promise<StoredModule> {
  let stored = await repository.getModule(WEB_TRIAL_SAMPLE_MODULE_ID);
  if (!stored) {
    const initial = { package: modulePackageSchema.parse(sampleModule), sourceText };
    try {
      await repository.saveModule(initial);
      stored = initial;
    } catch (cause) {
      // Another tab may have loaded the same fixture while the initial revision was being saved.
      stored = await repository.getModule(WEB_TRIAL_SAMPLE_MODULE_ID);
      if (!stored || !isWebTrialSample(stored.package)) throw cause;
    }
  }
  if (!isWebTrialSample(stored.package)) throw new Error("此样例的标识已被其他备团资料使用。");

  const existingIds = new Set((await repository.listPersonalCharactersV2()).map(({ characterId }) => characterId));
  for (const card of starterCards) {
    if (!existingIds.has(card.characterId)) await repository.savePersonalCharacterV2(card);
  }
  return stored;
}

export async function removeWebTrialSample(repository: LocalRepository): Promise<void> {
  const revisions = await repository.listModules({ moduleId: WEB_TRIAL_SAMPLE_MODULE_ID, latestOnly: false });
  const cards = await repository.listPersonalCharactersV2();
  for (const card of cards) {
    if (starterCards.some((sample) => sample.characterId === card.characterId) && isWebTrialSample(card.character)) {
      await repository.deletePersonalCharacterV2(card.characterId);
    }
  }
  for (const { package: modulePackage } of revisions) {
    if (isWebTrialSample(modulePackage)) await repository.deleteModuleRevision(modulePackage.moduleId, modulePackage.revision);
  }
}
