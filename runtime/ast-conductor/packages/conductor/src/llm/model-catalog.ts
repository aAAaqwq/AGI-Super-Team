// OpenAI-compatible relays often include media and embedding ids alongside chat models.
const NON_CHAT_MODEL_RE =
  /(^|[-_.])(speech|tts|asr|whisper|audio|image|img|video|embedding|embed|rerank|moderation|music|voice)([-_.\d]|$)|seedream|seedance|hailuo|sora|veo|kling|flux|dall-?e|^image-|^speech-|^text-embedding|minimax-h3/i

export function isChatModelId(id: string): boolean {
  return id.trim().length > 0 && !NON_CHAT_MODEL_RE.test(id)
}

export async function fetchRelayModelIds(
  baseURL: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 5_000,
): Promise<{ ids: string[]; warning?: string }> {
  try {
    const response = await fetchImpl(`${baseURL.replace(/\/+$/, '')}/models`, {
      method: 'GET', redirect: 'error',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return { ids: [], warning: `中转 /models 返回 HTTP ${response.status}，仅显示已配置模型` }
    const body: unknown = await response.json()
    const data = body && typeof body === 'object' && 'data' in body && Array.isArray(body.data) ? body.data : []
    const ids = new Set<string>()
    for (const item of data) {
      if (!item || typeof item !== 'object' || !('id' in item) || typeof item.id !== 'string') continue
      const id = item.id.trim()
      if (isChatModelId(id) && !id.includes(apiKey)) ids.add(id)
    }
    return { ids: [...ids].sort((left, right) => left.localeCompare(right)) }
  } catch (error) {
    const reason = error instanceof Error && error.name === 'TimeoutError' ? '超时' : '网络错误'
    return { ids: [], warning: `中转 /models 获取失败（${reason}），仅显示已配置模型` }
  }
}
