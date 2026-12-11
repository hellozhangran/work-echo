// 检索的日期边界:把本地日期换成 epoch 毫秒区间,关键词与向量两路共用。

/** 本地日期 YYYY-MM-DD → 当天 00:00 的 epoch 毫秒;格式不对报错 */
export function localDayStart(date: string, label = '日期'): number {
  const start = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00`) : undefined
  if (start === undefined || Number.isNaN(start.getTime())) {
    throw new Error(`无效${label}: ${date},应为 YYYY-MM-DD`)
  }
  return start.getTime()
}

/** 本地日期 YYYY-MM-DD → 次日 00:00 的 epoch 毫秒(用作不含上界,实现「含当天」) */
export function localDayEnd(date: string, label = '日期'): number {
  const start = new Date(localDayStart(date, label))
  // 用日历加一天而不是 +24h,避开夏令时切换日
  return new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1).getTime()
}
