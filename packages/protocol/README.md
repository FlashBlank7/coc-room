# @coc-room/protocol

Shared, runtime-validated protocol primitives for CoC Room. The package is
environment-neutral and can be used by the Tauri webview, Cloudflare Workers,
and Node-based tooling.

```ts
import {
  EventReplica,
  HostEventSequencer,
  commandToEventDraft,
  exportEventsToHtml,
  roomCommandSchema,
} from "@coc-room/protocol";

const command = roomCommandSchema.parse(untrustedWireValue);
const hostLog = new HostEventSequencer(command.roomId);
const { event } = hostLog.commit(commandToEventDraft(command));

const replica = new EventReplica(event.roomId);
replica.apply(event);
const html = exportEventsToHtml(replica.orderedEvents());
```

The public entry point also exports:

- Zod schemas and inferred types for `RoomEventV1`, `RoomCommandV1`, relay
  envelopes, CoC 7e character sheets, and `ModulePackageV1`.
- Secure, injectable dice helpers (`rollDice`, `rollPercentile`,
  `resolveCheck`).
- Byte-bounded UTF-8 synchronization chunks and an out-of-order collector.
- Markdown and script-free, self-contained HTML transcript exporters.

All wire values must be parsed at the trust boundary. The host is the only
authority that assigns event IDs, timestamps, and monotonically increasing
sequence numbers.

## V2.3 共享契约

模组仍使用 `schemaVersion: 1 | 2`。三个 `build…Extension` 函数各返回一个带命名空间的条目，写入时与原 `extensions` 合并。读取用 `getModuleSessionZero`、`getModuleParserStamp` 和 `getModuleOriginalSource`。无版本戳时只返回 `parserEngineVersion`，其值为 `v1` 或 `v2.0`。原件摘要对应 PDF 字节，原文定位仍使用规范文本和 UTF-16 偏移。

房主以本桌选定的修订构造公开事件。始终用 `viewsAfter` 或 `projectRoomEventFromWorldV2` 按成员投影后再发送、归档或导出。`eventsAfter` 和 `findById` 返回房主权威原件，包含私密正文。协议限制投影范围，持久化层负责本地访问控制和磁盘加密。

| 操作 | 协议约定 |
| --- | --- |
| 切换模组 | 把 `createPublicModuleCatalogV2(pkg)` 的结果合入 `module.switched.payload`。公开目录和入场卷宗在 `world.activeModule`。同模组升级保留现场，换模组或卸载返回 `pre_game`。 |
| 认领与换卡 | 用公开 `chat.message.pregenClaim` 认领。开场前另一位 KP 可公开发送 `system.notice`，附 `payload.pregenRelease = { claimantSeatId, claimEventId }`。解除不会撤回已读秘密。 |
| 交付动机 | 房主以认领事件 ID 为命令 ID 提交 `createPregenSecretNoticeV2(claimEvent, secretHook)`。从 `pregenClaimEventIdsBySeat` 和 `deliveredPregenClaimIds` 可判断有秘密的卡是否待补发。旧版桌上规则通知同样只投给本人。 |
| 登场与退场 | 用 `publicEntityProfileKeyV2(moduleId, kind, sourceId)` 查询 `publicEntityProfiles`。向 `createStagePresenceV2(npc, sceneEntityId, present)` 传最新公开实体。按舞台实例读取 `currentStagePresence`，历史记录只用于回顾。 |
| 发放线索或资料 | `createClueDeliveryV2` 接收新的 `artifactId` 和本次确认的正文、附件。私发时传 `targetSeatIds`，使用成员的 `occupantSeatId`。公开时省略目标并另用新编号。旧的普通 `seats` 资料仍可显式扩权，禁止用它替代定向发行。 |
| 关联行动 | `check.requested` 可带本人公开聊天的 `sourceMessageId` 或稳定的 `actionCorrelationId`。批准时可省略并继承。撤回、免骰和批准后仍保留原行动编号，避免重复裁定。 |

## Development

```sh
pnpm check
pnpm test
pnpm build
```

Licensed under the MIT License.
