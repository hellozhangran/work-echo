// jsonl 流式读取:逐行 parse,损坏行跳过,不整文件载入内存。
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'

export async function* readJsonLines(file: string): AsyncGenerator<unknown> {
  const rl = createInterface({
    input: createReadStream(file, { encoding: 'utf8' }),
    crlfDelay: Number.POSITIVE_INFINITY,
  })
  for await (const line of rl) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    try {
      yield JSON.parse(trimmed) as unknown
    } catch {
      // 损坏行容错:跳过
    }
  }
}
