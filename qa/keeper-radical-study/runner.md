# 运行与数值产物

`run.py --bootstrap --node <Node22路径>` 先运行标准组第 1 次重复的两个交谈现场；`run.py --all --node <Node22路径>` 使用登记的轮换顺序运行其余单元，跳过已完成单元。并发上限为 2，每单元最多 2 次模型调用。未完成但已有调用的单元会停止并要求检查，不会自动覆盖或重新抽样。

只调用现有 Codex CLI，模型为 `gpt-6.2-sol`，命令显式设置 `model_reasoning_effort="low"`。工具限制沿用正常提供器命令，实际工具事件数量另从原生事件记录。临时目录、缓存和全部实验文件使用 F 盘。没有 DeepSeek 请求，也没有向正式房间写入操作。

私有产物位于 `.tmp/keeper-radical-study/arms/<standard|a|b>-r<1|2>/<case>/`：

- `result.json`、`validation.json`：该单元最终结果与真实房间规划器的离线检查。
- `attempts/1/`、`attempts/2/`：每次原始输出、规范结果、校验报告、原生回执及调用元数据，失败同样保留。
- `cell.json`：组装耗时、每次模型耗时、路由、升级及最终状态。

每次得到结果后，runner 调用现有 `fixtures.test.ts`，通过 `COC_RADICAL_ARM_DIR` 和 `COC_RADICAL_CASES` 检查。规范结果被规划器拒绝后，唯一一次重试使用标准请求及实际错误和前次结果；显式升级或没有规范结果时使用完整标准请求。B 在本地直接选择标准的单元独立调用模型，绝不复用标准组回答。

`summarize.py` 读取已完成回执，生成 [数值表](numeric-summary.md)、[详细数值](numeric-summary.json)、[逐单元 CSV](cells.csv)和[逐调用 CSV](calls.csv)。等待取逐单元各次模型耗时之和及其中位数，不使用并行批次结束时间。输入含缓存，另列缓存与未缓存量。费用是统一单价的 API 折算，实际账单、缓存写入及服务档位未知。

源文件冻结散列见 [runner-source-manifest.json](runner-source-manifest.json)。公开产物不包含模组、完整提示、模型剧情、连接凭据或密钥；质量由已登记的独立评阅完成，结构通过不等于主持质量通过。
