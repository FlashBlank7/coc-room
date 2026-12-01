import { exportEventsV2ToHtml, exportEventsV2ToMarkdown, projectRoomViewsForSeatV2, type RoomEventViewV2 } from "@coc-room/protocol";
import { getRepository, type LocalRepository, type RoomRecord } from "../data/repository";
import { prepareTranscriptAssetsV2 } from "./transcript-assets-v2";
import { buildSessionSettlementPlaque } from "./rules/session-growth-settlement";

export type PublicRoomRecordPlaque = ReturnType<typeof buildSessionSettlementPlaque>;

/** Project at the boundary, never save table character objects in a public archive. */
export function buildPublicRoomRecordPlaque(...args: Parameters<typeof buildSessionSettlementPlaque>): PublicRoomRecordPlaque {
  return buildSessionSettlementPlaque(...args);
}

function renderPlaque(plaque: PublicRoomRecordPlaque): { html: string; markdown: string } {
  const escape = (text: string) => text.replace(/[&<>"']/gu, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
  const markdown = (text: string) => escape(text).replace(/\r?\n/gu, " ").replace(/[\\|*_`\[\]]/gu, "\\$&");
  const retirement = { deceased: "已故", permanently_insane: "永久疯狂", retired: "退役" };
  const rows = plaque.seats.map(seat => [seat.name, seat.gameRole === "keeper" ? "KP" : "调查员",
    seat.characterName ?? "", seat.title?.label ?? "", seat.retirementKind ? retirement[seat.retirementKind] : ""]);
  const headings = ["席位", "身份", "角色", "称号", "退场状态"];
  return {
    html: `<section class="settlement-plaque"><h2>本团纪念牌</h2><p>${escape(plaque.roomTitle)} · ${escape(plaque.moduleTitle)}</p><table><thead><tr>${headings.map(text => `<th>${text}</th>`).join("")}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(text => `<td>${escape(text)}</td>`).join("")}</tr>`).join("")}</tbody></table></section>`,
    markdown: `\n\n## 本团纪念牌\n\n${markdown(plaque.roomTitle)} · ${markdown(plaque.moduleTitle)}\n\n| ${headings.join(" | ")} |\n| ${headings.map(() => "---").join(" | ")} |\n${rows.map(row => `| ${row.map(markdown).join(" | ")} |`).join("\n")}\n`,
  };
}

const INDEX_KEY = "coc-room:record-archives:v1";
const archiveKey = (id: string) => `${INDEX_KEY}:${id}`;
let indexQueue: Promise<unknown> = Promise.resolve();
async function updateIndex<T>(operation: () => Promise<T>): Promise<T> {
  // Web Locks coordinate independent browser tabs and desktop webviews sharing a repository.
  if (typeof navigator !== "undefined" && navigator.locks) return navigator.locks.request(INDEX_KEY, operation);
  // Non-browser repositories (including tests) still serialize in-process writes.
  const pending = indexQueue.then(operation, operation);
  indexQueue = pending.catch(() => undefined);
  return pending;
}
export interface LocalRecordArchiveSummary {
  id: string;
  roomName: string;
  seatName: string;
  createdAt: string;
  eventCount: number;
}
export interface LocalRecordArchive extends LocalRecordArchiveSummary { html: string; markdown: string; settlementPlaque?: PublicRoomRecordPlaque }

export async function listLocalRecordArchives(repository?: LocalRepository): Promise<LocalRecordArchiveSummary[]> {
  const repo = repository ?? await getRepository();
  return JSON.parse(await repo.getSetting(INDEX_KEY) ?? "[]") as LocalRecordArchiveSummary[];
}

export async function readLocalRecordArchive(id: string, repository?: LocalRepository): Promise<LocalRecordArchive> {
  const repo = repository ?? await getRepository();
  const content = await repo.getSetting(archiveKey(id));
  if (!content) throw new Error("这份归档在本机没有完整保存，请回到房间记录重新归档。");
  return JSON.parse(content) as LocalRecordArchive;
}

/** Freeze only the selected seat's projection; never serialize room credentials or authority events. */
export async function archiveLocalRecord(options: {
  room: RoomRecord;
  views: readonly RoomEventViewV2[];
  seat: { seatId: string; role: "host" | "player"; displayName: string };
  settlementPlaque?: Parameters<typeof buildSessionSettlementPlaque>;
}, repository?: LocalRepository): Promise<LocalRecordArchiveSummary> {
  const repo = repository ?? await getRepository();
  const views = projectRoomViewsForSeatV2(options.views, options.seat);
  const embeddedAssets = await prepareTranscriptAssetsV2(views);
  const summary: LocalRecordArchiveSummary = {
    id: crypto.randomUUID(), roomName: options.room.name, seatName: options.seat.displayName,
    createdAt: new Date().toISOString(), eventCount: views.filter(view => view.view === "full").length,
  };
  const exportOptions = { roomName: summary.roomName, roomId: options.room.id, seatName: summary.seatName, seatId: options.seat.seatId, generatedAt: summary.createdAt, embeddedAssets };
  const settlementPlaque = options.settlementPlaque && buildPublicRoomRecordPlaque(...options.settlementPlaque);
  const plaqueContent = settlementPlaque && renderPlaque(settlementPlaque);
  const transcriptHtml = exportEventsV2ToHtml(views, exportOptions);
  const html = plaqueContent ? transcriptHtml.includes("</body>") ? transcriptHtml.replace("</body>", `${plaqueContent.html}</body>`) : transcriptHtml + plaqueContent.html : transcriptHtml;
  const archive: LocalRecordArchive = { ...summary, html, markdown: exportEventsV2ToMarkdown(views, exportOptions) + (plaqueContent?.markdown ?? ""),
    ...(settlementPlaque ? { settlementPlaque } : {}),
  };
  await repo.setSetting(archiveKey(summary.id), JSON.stringify(archive));
  // Read back the actual stored artifact before advertising a completed archive.
  const stored = await readLocalRecordArchive(summary.id, repo);
  if (stored.html !== archive.html || stored.markdown !== archive.markdown) throw new Error("归档写入不完整，请重试。");
  await updateIndex(async () => {
    const index = await listLocalRecordArchives(repo);
    await repo.setSetting(INDEX_KEY, JSON.stringify([summary, ...index]));
    if (!(await listLocalRecordArchives(repo)).some(item => item.id === summary.id)) throw new Error("归档索引写入失败，请重试。");
  });
  return summary;
}
