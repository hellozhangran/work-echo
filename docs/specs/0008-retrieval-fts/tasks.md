# 任务:关键词检索(M2)

> 承接同目录 design.md。完成后同步到 `work/changelog.md`。

- [x] retrieval:`segmentText` / `buildMatchQuery` + 单测
- [x] store:schema v4(`activities_fts` + 回填)、`replaceGroupActivities` 同步索引、`searchActivitiesFts`,删除旧 LIKE 搜索 + 单测
- [x] retrieval:`Retriever` 接口与 `createKeywordRetriever` + 单测
- [x] cli:`search` 改走 Retriever,加 `--from` / `--to` / `--project` + 单测
- [x] 回写 changelog / backlog / AGENTS.md 分层表 / 本 tasks
