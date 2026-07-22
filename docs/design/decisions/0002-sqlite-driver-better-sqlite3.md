# 0002. SQLite 驱动选 better-sqlite3

- 状态: accepted
- 日期: 2026-07-22

## 背景

store 层需要一个 SQLite 驱动。候选:better-sqlite3 与 libsql。
场景是本地单进程 CLI(阶段二为本地 daemon),无远程同步需求,数据量在十万行级以下。

## 决策

用 **better-sqlite3**。同步 API 在 CLI 场景反而是优点(无异步开销、事务简单),
生态最成熟。Store 契约保持 Promise 接口,驱动同步实现包在里面——
将来若换 libsql/远程,契约不动。

## 备选方案

- **libsql** — 支持远程副本 / Turso 同步,但本项目纯本地,这些能力用不上;原生模块之外还拖 HTTP 栈。
- **node:sqlite(实验)** — Node 内置无依赖,但 Node 20 尚未稳定,API 仍在变。

## 后果

- 正面:零配置、最快、事务同步、社区久经考验。
- 负面 / 代价:原生模块需编译(pnpm install 时 node-gyp);升级 Node 大版本需 rebuild。
