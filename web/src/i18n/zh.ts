// 中文文案字典。键是扁平的点分路径;`{name}` 是占位符,`*词*` 在页头标题里表示斜体强调。
// en.ts 的类型由这里推出,缺键或多键都编译不过。
export const zh = {
  'app.title': 'Work Echo',
  'nav.label': '主导航',
  'nav.chat': '对话',
  'nav.timeline': '时间线',
  'nav.status': '状态',
  'lang.label': '界面语言',
  'lang.zh': '中文',
  'lang.en': 'EN',
  'common.loading': '加载中…',
  'common.error': '出错了:{message}',
  'notFound.heading': '*Lost* 页面',
  'notFound.body': '没有这个页面。',
  'notFound.back': '回到对话',
} as const satisfies Record<string, string>

/** 文案键 */
export type MessageKey = keyof typeof zh

/** 一种语言的完整字典:每个键都要有 */
export type Messages = Record<MessageKey, string>
