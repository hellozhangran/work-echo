# 0005. 服务化 + 统一事件协议,UI 可替换

- 状态: accepted
- 日期: 2026-12-11

## 背景

Agent 运行是长时、流式、多步的(模型流式输出、工具调用、熔断、中断),
同时要支持 Web、CLI、未来的 mygo 原生壳等多个客户端。TUI 直接调各层,无法复用到其他界面。

## 决策

1. `wecho serve` 启动本地 Node 服务(Hono),编排(ingest / agent)下沉到服务层。
2. 所有客户端只消费同一套 **HTTP + SSE 事件协议**:
   `run.started · text.delta · tool.call · tool.result · step.usage · run.completed · run.failed · job.progress`,
   P1 加 `approval.required`。SSE 断线可从落库的 steps 回放。
3. 渲染层可替换:P0 Web(React + Vite),P2 mygo webview 壳复用 Web 前端;不做 SwiftUI。
4. MCP(P1)走 stdio,直接复用只读工具,不经 HTTP。

## 备选方案

- Unix socket + JSON-RPC(原阶段二方案)— 浏览器不能直连,Web 需再包一层;否决。
- WebSocket — 双向能力用不上,SSE 更简单且天然支持断线重连;否决。
- 继续 TUI — 不消费事件协议,演示效果差;否决。

## 后果

- 正面:一套协议多端复用;事件流天然就是 trace 的展示源;UI 随时可换。
- 负面 / 代价:多一个常驻进程与端口;协议演进要兼顾各客户端。
