# 保留未采用的实现

两份补丁仅含生产 TypeScript/TSX/Python 的 UTF-8 源码变化；没有测试、生成文件、模组、提示输入、模型回答或凭据。

- `new-to-revised.patch`：冻结第一轮 → 第二轮，5 个文件。
- `revised-to-scoped.patch`：冻结第二轮 → 最后一轮，4 个文件。

两份均已在对应冻结目录通过 `git apply --check`。回放时应使用可丢弃的源码副本，依次应用；不要直接修改正在使用的生产工作树。补丁采用 LF，完整原文件及补丁 SHA256 见 [manifest.json](manifest.json)。完整快照散列保留在上一级的三个 source-manifest 文件中；比较确认未遗漏发生变化的其他生产资源。

这些实现因真实模型表现未被采用，结果和失败仍见 [实验报告](../README.md)。补丁可恢复源码差异，不承诺非确定性的模型会再次返回相同回答。
