# 任务:MCP server(P1)

> 承接同目录 design.md。完成后同步到 `work/changelog.md`。

- [x] 加依赖 `@modelcontextprotocol/sdk`,按装上的版本核对低层 `Server` / stdio 传输 / 内存传输的导入路径与签名
- [x] mcp/server:`createMcpServer`(tools/list、tools/call、instructions、取消)+ 单测(内存传输)
- [x] cli/mcp:启动与退出编排(stdout 只走协议、空库提示、信号与 stdin 关闭)+ 单测
- [x] index / args:`mcp` 子命令与 HELP + 单测
- [x] stdio 冒烟测试(子进程 + SDK 客户端,断言 stdout 纯协议、退出码 0)
- [x] 真机验收:演示数据目录,SDK 客户端经 stdio 连构建产物;与 `serve` 并存
- [x] 回写 changelog / backlog / AGENTS.md(状态、命令表、分层表)/ README 与 getting-started(客户端配置示例)/ roadmap / 本 tasks

> 2026-12-11 完工。实现期补充的细节与真机验收记录见 design.md 末尾「实现期补充」。
