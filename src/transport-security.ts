/**
 * 可选的 CodeArts 传输加密：P-256 ECDH 协商会话密钥，SM4-GCM 加密聊天
 * 请求体并逐帧认证、解密 SSE 响应。密钥只存在于内存，过期与登出时清理。
 *
 * @module dsh-codearts/transport-security
 */

import { createECDH, createHash, randomBytes } from 'node:crypto'
import { sm4 } from 'sm-crypto-v2'
import { signRequest, type SignCredential } from './signer.ts'

export const KEY_EXCHANGE_PATH = '/api/v1/security/key-exchange'
export const ENCRYPT_ALGO = 'sm4-gcm'

const KEY_BYTES = 16
const IV_BYTES = 12
export const KEY_REFRESH_MARGIN_MS = 5 * 60_000
const DEFAULT_KEY_TTL_MS = 60 * 60_000
const KEY_EXCHANGE_TIMEOUT_MS = 30_000
const SSE_SEPARATOR = '\n\n'
const SSE_BOUNDARIES: ReadonlyArray<{ text: string; length: number }> = [
  { text: '\r\n\r\n', length: 4 },
  { text: '\n\n', length: 2 },
  { text: '\r\r', length: 2 },
]

function nextSseBoundary(buffer: string): { index: number; length: number } | undefined {
  let best: { index: number; length: number } | undefined
  for (const boundary of SSE_BOUNDARIES) {
    const index = buffer.indexOf(boundary.text)
    if (index === -1) continue
    if (best === undefined || index < best.index) best = { index, length: boundary.length }
  }
  return best
}

export type TransportDispatch = (
  req: Request,
  body?: BodyInit,
  signal?: AbortSignal,
) => Promise<Response>

export interface SessionKey {
  keyId: string
  key: Uint8Array
  expiresAt: number
}

interface CachedSessionKey extends SessionKey {
  accountId?: string
  cleanup: ReturnType<typeof setTimeout>
}

interface KeyCredential extends SignCredential {
  accountId?: string
}

const keyCache = new Map<string, CachedSessionKey>()
const keyInflight = new Map<string, Promise<SessionKey>>()
let cacheEpoch = 0

function cacheFingerprint(credential: KeyCredential): string {
  // map 的键也不保留 security token / SK 原文。
  return createHash('sha256')
    .update(credential.accessKeyId)
    .update('\0')
    .update(credential.secretAccessKey)
    .update('\0')
    .update(credential.securityToken)
    .digest('base64url')
}

function deleteCachedKey(fingerprint: string): void {
  const cached = keyCache.get(fingerprint)
  if (cached === undefined) return
  clearTimeout(cached.cleanup)
  keyCache.delete(fingerprint)
}

function pruneKeyCache(now = Date.now()): void {
  for (const [fingerprint, cached] of keyCache) {
    if (!sessionKeyUsable(cached, now)) deleteCachedKey(fingerprint)
  }
}

/** 缓存中的派生密钥是否足够新鲜（预留五分钟协商窗口）。 */
export function sessionKeyUsable(key: SessionKey | null | undefined, now: number = Date.now()): boolean {
  return Boolean(key && now < key.expiresAt - KEY_REFRESH_MARGIN_MS)
}

/** 删除某个账号或全部账号的传输密钥；在飞协商完成后也不会重新落缓存。 */
export function clearTransportSessionKeys(accountId?: string): void {
  cacheEpoch += 1
  for (const [fingerprint, cached] of keyCache) {
    if (accountId === undefined || cached.accountId === accountId) deleteCachedKey(fingerprint)
  }
}

/** 上游明确判定某份密钥过期时，只丢弃该代凭证对应的缓存。 */
export function discardTransportSessionKey(credential: SignCredential): void {
  deleteCachedKey(cacheFingerprint(credential))
}

/** 测试观测用：只返回条目数，不暴露任何密钥或账号信息。 */
export function transportSessionKeyCacheSize(): number {
  pruneKeyCache()
  return keyCache.size
}

export async function negotiateSessionKey(
  credential: SignCredential,
  send: TransportDispatch,
  baseUrl: string,
  signal?: AbortSignal,
): Promise<SessionKey> {
  const ecdh = createECDH('prime256v1')
  const clientPublicKey = ecdh.generateKeys().toString('base64')
  const sessionId = randomBytes(16).toString('hex')
  const timestamp = Date.now()
  const body = JSON.stringify({ clientPublicKey, sessionId, timestamp })
  const url = `${baseUrl.replace(/\/+$/, '')}${KEY_EXCHANGE_PATH}`
  const req = new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  })
  signRequest(req, Buffer.from(body), credential)
  const timeout = AbortSignal.timeout(KEY_EXCHANGE_TIMEOUT_MS)
  const merged = signal === undefined ? timeout : AbortSignal.any([timeout, signal])
  const response = await send(req, body, merged)
  if (!response.ok) throw new Error(`CodeArts key exchange failed: HTTP ${response.status}`)
  const payload = (await response.json()) as Record<string, unknown>
  const serverPublicKey = typeof payload.serverPublicKey === 'string' ? payload.serverPublicKey : ''
  const keyId = typeof payload.keyId === 'string' ? payload.keyId : ''
  if (!serverPublicKey || !keyId) {
    throw new Error('CodeArts key exchange response missing serverPublicKey/keyId')
  }
  const shared = ecdh.computeSecret(Buffer.from(serverPublicKey, 'base64'))
  const digest = new Uint8Array(createHash('sha256').update(shared).digest())
  const key = digest.slice(0, KEY_BYTES)
  const ttlSeconds = typeof payload.expiresIn === 'number' && payload.expiresIn > 0
    ? payload.expiresIn
    : DEFAULT_KEY_TTL_MS / 1000
  return { keyId, key, expiresAt: Date.now() + ttlSeconds * 1000 }
}

/** 获取可复用密钥；同一代凭证的并发协商单飞，绝不返回过期密钥。 */
export async function obtainTransportSessionKey(
  credential: KeyCredential,
  send: TransportDispatch,
  baseUrl: string,
  signal?: AbortSignal,
): Promise<SessionKey> {
  pruneKeyCache()
  const fingerprint = cacheFingerprint(credential)
  const cached = keyCache.get(fingerprint)
  if (cached !== undefined && sessionKeyUsable(cached)) return cached
  const existing = keyInflight.get(fingerprint)
  if (existing !== undefined) return existing
  const epoch = cacheEpoch
  const pending = negotiateSessionKey(credential, send, baseUrl, signal).then(key => {
    if (epoch === cacheEpoch) {
      // 同一账号换了 token/AKSK 后，旧派生密钥不再保留。
      for (const [otherFingerprint, other] of keyCache) {
        if (other.accountId !== undefined && other.accountId === credential.accountId && otherFingerprint !== fingerprint) {
          deleteCachedKey(otherFingerprint)
        }
      }
      const cleanup = setTimeout(() => {
        if (keyCache.get(fingerprint)?.keyId === key.keyId) deleteCachedKey(fingerprint)
      }, Math.max(0, key.expiresAt - KEY_REFRESH_MARGIN_MS - Date.now()))
      cleanup.unref?.()
      keyCache.set(fingerprint, { ...key, accountId: credential.accountId, cleanup })
    }
    return key
  }).finally(() => {
    keyInflight.delete(fingerprint)
  })
  keyInflight.set(fingerprint, pending)
  return pending
}

/** SM4-GCM 加密一个请求体；AAD = method|pathname|timestamp。 */
export function encryptChatBody(
  body: string,
  key: SessionKey,
  method: string,
  pathname: string,
): { body: string; headers: Record<string, string> } {
  const timestamp = Date.now()
  const iv = new Uint8Array(randomBytes(IV_BYTES))
  const encoder = new TextEncoder()
  const aad = `${method.toUpperCase()}|${pathname}|${timestamp}`
  const result = sm4.encrypt(encoder.encode(body), key.key, {
    mode: 'gcm',
    output: 'array',
    iv,
    associatedData: encoder.encode(aad),
  }) as { output: number[] | Uint8Array; tag: number[] | Uint8Array }
  return {
    body: Buffer.from(result.output).toString('base64'),
    headers: {
      'x-encrypt-algo': ENCRYPT_ALGO,
      'x-encrypt-key-id': key.keyId,
      'x-encrypt-iv': Buffer.from(iv).toString('base64'),
      'x-encrypt-tag': Buffer.from(result.tag).toString('base64'),
      'x-encrypt-ts': String(timestamp),
    },
  }
}

function decryptFrame(frame: string, key: SessionKey, index: number): string {
  const parts = frame.split(':')
  if (parts.length !== 3) throw new Error(`Invalid encrypted SSE frame: expected 3 fields, got ${parts.length}`)
  const iv = Buffer.from(parts[0] as string, 'base64')
  const tag = new Uint8Array(Buffer.from(parts[1] as string, 'base64'))
  const ciphertext = new Uint8Array(Buffer.from(parts[2] as string, 'base64'))
  const aad = new TextEncoder().encode(`${key.keyId}|${index}`)
  const plain = sm4.decrypt(ciphertext, key.key, {
    mode: 'gcm',
    output: 'array',
    iv,
    associatedData: aad,
    tag,
  }) as Uint8Array | number[]
  return new TextDecoder().decode(plain instanceof Uint8Array ? plain : new Uint8Array(plain))
}

export function isEncryptedResponse(response: Response): boolean {
  return response.headers.get('x-encrypt-algo') === ENCRYPT_ALGO
}

/** 每帧独立认证；认证失败直接终止流，不向下游交付损坏的 SSE。 */
export function decryptResponseStream(response: Response, key: SessionKey): Response {
  const source = response.body
  if (!source) return response
  const reader = source.getReader()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buffer = ''
  let index = 0
  const emit = (text: string): Uint8Array => encoder.encode(`${text}${SSE_SEPARATOR}`)
  const drain = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    let separator = nextSseBoundary(buffer)
    while (separator !== undefined) {
      const frame = buffer.slice(0, separator.index).trim()
      buffer = buffer.slice(separator.index + separator.length)
      if (frame) {
        controller.enqueue(emit(decryptFrame(frame, key, index)))
        index++
      }
      separator = nextSseBoundary(buffer)
    }
  }
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        // 一个输入 chunk 不一定含有完整分隔帧。没产出时必须在本次 pull 内继续读，
        // 不能依赖「空 pull 返回后一定还会被调用」，否则 Response.text() 会永久等待。
        for (;;) {
          const { done, value } = await reader.read()
          if (done) {
            buffer += decoder.decode()
            drain(controller)
            // 上游没有认证总帧数或结束帧，但每个正常帧都必须有 SSE 分隔符。
            // 无分隔的尾帧可能是被截断/删除的密文，绝不能解密后当作完整帧交付。
            if (buffer.trim()) {
              throw new Error('Truncated encrypted SSE stream: final frame is missing its delimiter')
            }
            controller.close()
            return
          }
          buffer += decoder.decode(value, { stream: true })
          const before = index
          drain(controller)
          if (index !== before) return
        }
      } catch (error) {
        controller.error(error)
      }
    },
    cancel(reason) {
      void reader.cancel(reason)
    },
  })
  const headers = new Headers(response.headers)
  headers.delete('x-encrypt-algo')
  headers.delete('x-encrypt-key-id')
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
