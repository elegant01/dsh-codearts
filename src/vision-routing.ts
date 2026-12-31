/**
 * Image fallback for text-only CodeArts models.
 *
 * When the current turn carries an image, route only to a catalog model that
 * explicitly supports image input. Images left in history are recursively
 * replaced by text placeholders, including images nested in tool results.
 *
 * @module dsh-codearts/vision-routing
 */

export const DEFAULT_VISION_MODEL = 'glm-5.3-flash'

export interface VisionModelEntry {
  id: string
  supportsImages?: boolean
}

export interface ImageRoutingResult {
  body: Record<string, unknown>
  upstreamModel: string
  rerouted: boolean
  imagesStripped: boolean
}

export interface ImageRoutingOptions {
  /** Known models from the current catalog (id + supportsImages). */
  models: readonly VisionModelEntry[]
  /** Fallback vision model id (trimmed, without provider prefix). */
  visionModel: string
  /** Optional diagnostic sink (warnings only). */
  warn?: (message: string) => void
}

const IMAGE_OMITTED_TEXT = '[image omitted: model does not support image input]'

/** True when the model is known and declares image input. */
export function modelSupportsImages(
  model: string,
  models: readonly VisionModelEntry[],
): boolean {
  return models.find(entry => entry.id === model)?.supportsImages === true
}

function contentHasImage(content: unknown): boolean {
  if (Array.isArray(content)) {
    return content.some(block => {
      if (!block || typeof block !== 'object') return false
      const record = block as Record<string, unknown>
      return isImageBlock(block)
        || (record.type === 'tool_result' && contentHasImage(record.content))
    })
  }
  return isImageBlock(content)
}

function isImageBlock(block: unknown): boolean {
  if (!block || typeof block !== 'object') return false
  const type = (block as Record<string, unknown>).type
  return type === 'image_url' || type === 'image' || type === 'input_image'
}

/** Does one message carry an image part (including nested tool_result images)? */
export function messageHasImage(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false
  return contentHasImage((message as Record<string, unknown>).content)
}

export function anyMessageHasImage(messages: unknown): boolean {
  return Array.isArray(messages) && messages.some(messageHasImage)
}

/**
 * Does the current turn carry an image?
 *
 * A turn ends at the previous assistant message. Everything after it can be
 * `user` or `tool` (Anthropic `tool_result` screenshots are converted to
 * `role: "tool"`). Looking only at the newest `user` message would skip a
 * screenshot returned by the latest tool call and mistakenly treat it as
 * historical, stripping the image instead of routing to a vision model.
 */
export function newestTurnHasImage(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false
  let start = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (!message || typeof message !== 'object') continue
    if ((message as Record<string, unknown>).role === 'assistant') {
      start = i + 1
      break
    }
  }
  for (let i = start; i < messages.length; i++) {
    const message = messages[i]
    if (!message || typeof message !== 'object') continue
    const role = (message as Record<string, unknown>).role
    if ((role === 'user' || role === 'tool') && messageHasImage(message)) return true
  }
  return false
}

/** Backwards-compatible alias: the check is now turn-aware (includes tool results). */
export const newestUserMessageHasImage = newestTurnHasImage

function stripContentImages(content: unknown): unknown {
  if (isImageBlock(content)) return { type: 'text', text: IMAGE_OMITTED_TEXT }
  if (Array.isArray(content)) return content.map(stripContentImages)
  if (!content || typeof content !== 'object') return content
  const record = content as Record<string, unknown>
  if (!('content' in record)) return content
  return { ...record, content: stripContentImages(record.content) }
}

/** Replace image parts with text placeholders at every nesting depth. */
export function stripImages(messages: unknown): unknown[] {
  if (!Array.isArray(messages)) return []
  return messages.map(message => {
    if (!message || typeof message !== 'object') return message
    const record = message as Record<string, unknown>
    if (!('content' in record)) return message
    return { ...record, content: stripContentImages(record.content) }
  })
}

/**
 * Apply the fallback. Returns null when no rewrite is needed (known vision
 * model, unknown model, or no images at all).
 */
export function applyVisionRouting(
  body: Record<string, unknown>,
  options: ImageRoutingOptions,
): ImageRoutingResult | null {
  const model = typeof body.model === 'string' ? body.model : ''
  if (!model) return null
  const models = options.models
  if (models.find(entry => entry.id === model) === undefined) return null
  if (modelSupportsImages(model, models)) return null

  const messages = body.messages
  if (!anyMessageHasImage(messages)) return null

  if (newestTurnHasImage(messages)) {
    const vision = options.visionModel.trim().replace(/^codearts\//, '')
    if (vision === '' || vision === model || !modelSupportsImages(vision, models)) {
      options.warn?.(`text-only model ${model} received an image and no vision model with supportsImages=true is available`)
      return null
    }
    options.warn?.(`text-only model ${model} received an image; rerouting to ${vision}`)
    return {
      body: { ...body, model: vision },
      upstreamModel: vision,
      rerouted: true,
      imagesStripped: false,
    }
  }

  options.warn?.(`text-only model ${model}: dropping historical images`)
  return {
    body: { ...body, messages: stripImages(messages) },
    upstreamModel: model,
    rerouted: false,
    imagesStripped: true,
  }
}
