import { readResponseBytes, readResponseObject, ResponseBodyError } from '../http-response.ts'

export { record } from '../http-response.ts'

export class OnlineSkillError extends Error {}

export function isVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128
    && /^\d+\.\d+\.\d+(?:-[a-z\d.-]+)?(?:\+[a-z\d.-]+)?$/i.test(value)
}

async function skillResponse<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (error instanceof ResponseBodyError) throw new OnlineSkillError(error.message)
    throw error
  }
}

export function responseBytes(response: Response, limit: number): Promise<Buffer> {
  return skillResponse(() => readResponseBytes(response, limit))
}

export function responseObject(response: Response): Promise<Record<string, unknown>> {
  return skillResponse(() => readResponseObject(response, 512 * 1024))
}

export function retryAfter(response: Response): number {
  const retry = response.headers.get('retry-after') ?? ''
  const until = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry)
  return Number.isFinite(until) ? until : Date.now() + 30_000
}
