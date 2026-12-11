export class ResponseBodyError extends Error {}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export async function readResponseBytes(response: Response, limit: number): Promise<Buffer> {
  const oversize = () => new ResponseBodyError('在线库返回的数据超过大小限制。')
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    throw oversize()
  }
  if (!response.body) throw new ResponseBodyError('下载内容为空。')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) return Buffer.concat(chunks, size)
      size += chunk.value.length
      if (size > limit) throw oversize()
      chunks.push(chunk.value)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

export async function readResponseObject(response: Response, limit: number): Promise<Record<string, unknown>> {
  const bytes = await readResponseBytes(response, limit)
  try {
    const data = record(JSON.parse(bytes.toString('utf8')))
    if (data) return data
  } catch {
    // Keep untrusted response bodies out of errors and logs.
  }
  throw new ResponseBodyError('在线库返回了无法识别的数据。')
}
