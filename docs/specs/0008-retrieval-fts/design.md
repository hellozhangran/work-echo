# 设计:关键词检索(M2)

> 承接同目录 requirements.md。分词决策见 ADR 0009。

## 涉及模块

- `src/retrieval/segment.ts`(新):`segmentText(text)` 用于写索引,`buildMatchQuery(query)` 用于查询;纯函数。
- `src/retrieval/index.ts`(新):`Retriever` 接口 `search(query: SearchQuery): Promise<SearchHit[]>`,
  当前实现 `createKeywordRetriever(store)`;P1 的混合检索是同一接口的另一个实现。
- `src/store/`:schema v4,新增 `activities_fts` 与 `searchActivitiesFts`;删除旧的 LIKE 版 `searchActivities`。
- `src/cli/`:`search` 改走 Retriever,增加 `--from` / `--to` / `--project`。

## 关键细节

- 切分规则:文本转小写;连续 CJK 字符(U+3400–U+9FFF)切重叠二元组,单字保留;其余原样交给 unicode61。
- 索引表:`activities_fts(activity_id UNINDEXED, title, summary, detail, tags, project)`,`tokenize='unicode61'`,存切分后的文本。
- 同步:`replaceGroupActivities` 同一事务内先删该组旧活动的索引行,再写新行。迁移 v3 → v4 时为全部现有活动回填。
- 查询构造:按空白拆词;每词切分后用双引号包成短语(内部双引号去掉);单个 CJK 字用 `"字"*`;
  长度 ≥ 3 的拉丁/数字词用 `"word"*`;词之间 `OR`。拆不出任何词(空串或全是符号)时返回空结果,不查库。
- 排序:`bm25(activities_fts, 0, 5, 3, 1, 3, 2)` 升序,相同时按活动时间倒序。
- 过滤:与 `activities` 表 join 后按 `timestamp` 范围(本地日期起止)和 `project LIKE` 过滤。
- 返回 `SearchHit`:`{ activity: Activity, score: number }`,score 取 bm25 的相反数(越大越相关)。

## 实现期补充(2026-12-11)

- `segmentText` 放在 `src/retrieval/segment.ts`(纯函数,不依赖任何层),`store/sqlite.ts` 写索引时引用它;这是 store 对 retrieval 的唯一一处引用。
- 索引行按 `activity_id` 删除(UNINDEXED 列,扫表);活动量在万级以内足够快,真到瓶颈再改用 rowid 对齐。
- CLI `wecho search R2 计费`(不加引号的多个词)按一次检索处理,等同 `"R2 计费"`。

## 测试策略

- segment:中文、单字、中英混合、标识符、符号、空串。
- 检索(内存库):验收标准 1~5 逐条;重提炼后旧标题搜不到、新标题搜得到;v3 库迁移后可搜。
