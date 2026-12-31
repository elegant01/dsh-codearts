/** 删除 OAuth 账号或本地 AK/SK；非 2xx 必须成为可见的 Error，而非假装成功。 */
export async function deleteCodeArtsCredential(path: string): Promise<void> {
  const response = await fetch(path, { method: 'DELETE' })
  if (response.ok) return
  const data = await response.json().catch(() => undefined) as { error?: unknown } | undefined
  const message = typeof data?.error === 'string' && data.error.trim() !== ''
    ? data.error
    : `HTTP ${response.status}`
  throw new Error(message)
}
