// 英文文案字典。类型是 Messages:与 zh.ts 的键必须完全一致。
import type { Messages } from './zh.js'

export const en: Messages = {
  'app.title': 'Work Echo',
  'nav.label': 'Primary',
  'nav.chat': 'Chat',
  'nav.timeline': 'Timeline',
  'nav.status': 'Status',
  'lang.label': 'Interface language',
  'lang.zh': '中文',
  'lang.en': 'EN',
  'common.loading': 'Loading…',
  'common.error': 'Something went wrong: {message}',
  'notFound.heading': '*Lost* page',
  'notFound.body': 'There is nothing at this address.',
  'notFound.back': 'Back to chat',
}
