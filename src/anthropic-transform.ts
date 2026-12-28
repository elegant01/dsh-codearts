/**
 * Anthropic Messages API ↔ OpenAI Chat Completions bidirectional transform.
 *
 * Protocol decisions are ported from opencode-codearts (MIT), which was
 * exercised against CodeArts in practice. The additions marked "DSH" below
 * cover the request/response shapes emitted and consumed by the pi-ai
 * Anthropic client shipped with DSH:
 *   - `output_config.effort` and `thinking.type === "adaptive"` (adaptive
 *     thinking keeps the high/max reasoning level instead of collapsing it);
 *   - trailing OpenAI usage frames also backfill `input_tokens` and
 *     `cache_read_input_tokens` in `message_delta`;
 *   - stream chunks carrying an `error` object become Anthropic error events.
 *
 * @module dsh-codearts/anthropic-transform
 */

// ─── Anthropic wire types ────────────────────────────────────

export interface AnthropicImageSource {
  type: string
  media_type: string
  data: string
}

export interface AnthropicContentBlock {
  type: string
  text?: string
  thinking?: string
  signature?: string
  id?: string
  name?: string
  input?: unknown
  tool_use_id?: string
  content?: string | AnthropicContentBlock[]
  is_error?: boolean
  source?: AnthropicImageSource
  cache_control?: unknown
  [key: string]: unknown
}

export interface AnthropicMessage {
  role: 'user' | 'assistant'
  content: string | AnthropicContentBlock[]
}

export interface AnthropicTool {
  name: string
  description?: string
  input_schema: Record<string, unknown>
  cache_control?: unknown
  [key: string]: unknown
}

export interface AnthropicRequest {
  model: string
  system?: string | Array<{ type?: string; text?: string; cache_control?: unknown }>
  messages: AnthropicMessage[]
  max_tokens?: number
  temperature?: number
  top_p?: number
  stop_sequences?: string[]
  stream?: boolean
  tools?: AnthropicTool[]
  tool_choice?: unknown
  thinking?: {
    type: string
    budget_tokens?: number
    display?: string
    [key: string]: unknown
  }
  /** DSH / pi-ai adaptive-thinking effort (low|medium|high|max). */
  output_config?: { effort?: string; [key: string]: unknown }
  metadata?: unknown
  [key: string]: unknown
}

export interface AnthropicUsage {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

export interface AnthropicResponse {
  id: string
  type: 'message'
  role: 'assistant'
  content: AnthropicContentBlock[]
  model: string
  stop_reason: string | null
  stop_sequence: string | null
  usage: AnthropicUsage
}

// ─── OpenAI wire types (the shape our shim speaks upstream) ──

export type OpenAIChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

export interface OpenAIChatToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface OpenAIChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content?: string | OpenAIChatContentPart[] | null
  name?: string
  reasoning_content?: string
  tool_calls?: OpenAIChatToolCall[]
  tool_call_id?: string
}

export interface OpenAIChatRequest {
  model: string
  messages: OpenAIChatMessage[]
  stream: boolean
  stream_options?: { include_usage: boolean }
  max_tokens?: number
  temperature?: number
  top_p?: number
  stop?: string | string[]
  tools?: Array<{
    type: 'function'
    function: { name: string; description?: string; parameters?: Record<string, unknown> }
  }>
  tool_choice?: unknown
  reasoning_effort?: string
}

export interface OpenAIChatUsage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
  prompt_tokens_details?: { cached_tokens?: number }
}

export interface OpenAIChatResponse {
  id?: string
  model?: string
  choices?: Array<{
    message: {
      role?: string
      content?: string | null
      reasoning_content?: string
      reasoning?: string
      tool_calls?: Array<{
        id?: string
        type?: string
        function?: { name?: string; arguments?: unknown }
      }>
    }
    finish_reason: string | null
  }>
  usage?: OpenAIChatUsage
}

export interface OpenAIChatToolCallDelta {
  index: number
  id?: string
  type?: string
  function?: { name?: string; arguments?: string }
}

export interface OpenAIChatStreamChunk {
  id?: string
  model?: string
  choices?: Array<{
    delta: {
      role?: string
      content?: string | null
      reasoning_content?: string | null
      reasoning?: string | null
      tool_calls?: OpenAIChatToolCallDelta[]
    }
    finish_reason?: string | null
  }>
  usage?: OpenAIChatUsage
  error?: { code?: string | number; message?: string; type?: string }
}

// ─── Request transform: Anthropic → OpenAI Chat ──────────────

export function anthropicToOpenaiChat(body: AnthropicRequest): OpenAIChatRequest {
  const messages: OpenAIChatMessage[] = []

  // System prompt
  if (body.system) {
    const text = typeof body.system === 'string'
      ? body.system
      : body.system
        .map(block => (typeof block.text === 'string' ? block.text : ''))
        .filter(Boolean)
        .join('\n')
    if (text) {
      messages.push({ role: 'system', content: text })
    }
  }

  // Messages
  for (const msg of Array.isArray(body.messages) ? body.messages : []) {
    convertMessage(msg, messages)
  }

  const result: OpenAIChatRequest = {
    model: typeof body.model === 'string' ? body.model : '',
    messages,
    stream: body.stream === true,
  }

  if (result.stream) {
    result.stream_options = { include_usage: true }
  }

  if (body.max_tokens !== undefined) result.max_tokens = body.max_tokens
  if (body.temperature !== undefined) result.temperature = body.temperature
  if (body.top_p !== undefined) result.top_p = body.top_p

  if (body.stop_sequences?.length) {
    result.stop = body.stop_sequences
  }

  // Tools. CodeArts' gateway only accepts enum-shaped tool_choice values, so
  // "use exactly this tool" is emulated by requiring a call and offering only
  // that tool (same decision as opencode-codearts).
  const forcedTool = forcedToolName(body.tool_choice)

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    result.tools = body.tools
      .filter(tool => tool.name !== 'BatchTool')
      .filter(tool => !forcedTool || tool.name === forcedTool)
      .map(tool => ({
        type: 'function' as const,
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.input_schema,
        },
      }))
  }

  if (body.tool_choice !== undefined) {
    result.tool_choice = convertToolChoice(body.tool_choice)
  }

  // A gateway rejects tool_choice:"required" with no tools to call. This can
  // happen when the client forces a tool that isn't in body.tools (or all
  // tools were filtered out) — degrade to no constraint instead of a 400.
  if (result.tool_choice === 'required' && (!result.tools || result.tools.length === 0)) {
    delete result.tool_choice
  }

  // thinking → reasoning_effort.
  // DSH: pi-ai also sends `output_config.effort` (adaptive thinking, keeps
  // high/max) or `thinking: { type: "adaptive" }` (without per-request effort).
  const effort = typeof body.output_config?.effort === 'string' ? body.output_config.effort.trim() : ''
  if (effort !== '') {
    result.reasoning_effort = effort
  } else if (body.thinking?.type === 'adaptive') {
    result.reasoning_effort = 'high'
  } else if (body.thinking) {
    const budget = body.thinking.budget_tokens
    if (typeof budget === 'number') {
      if (budget <= 1024) result.reasoning_effort = 'low'
      else if (budget <= 8192) result.reasoning_effort = 'medium'
      else result.reasoning_effort = 'high'
    } else if (body.thinking.type === 'enabled') {
      result.reasoning_effort = 'high'
    }
  }

  return result
}

function convertMessage(msg: AnthropicMessage, output: OpenAIChatMessage[]): void {
  if (!msg || typeof msg !== 'object') return
  const content = msg.content

  if (typeof content === 'string') {
    output.push({ role: msg.role, content })
    return
  }

  if (!Array.isArray(content) || content.length === 0) {
    output.push({ role: msg.role, content: '' })
    return
  }

  if (msg.role === 'user') {
    convertUserMessage(content, output)
  } else {
    convertAssistantMessage(content, output)
  }
}

function convertUserMessage(
  blocks: AnthropicContentBlock[],
  output: OpenAIChatMessage[],
): void {
  const contentParts: OpenAIChatContentPart[] = []

  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text') {
      contentParts.push({ type: 'text', text: typeof block.text === 'string' ? block.text : '' })
    } else if (block.type === 'image') {
      const source = block.source
      if (source === undefined || typeof source.data !== 'string' || typeof source.media_type !== 'string') continue
      const url = `data:${source.media_type};base64,${source.data}`
      contentParts.push({ type: 'image_url', image_url: { url } })
    } else if (block.type === 'tool_result') {
      // Preserve tool-result images: they may be screenshots the vision model
      // needs to see (e.g. UI verification). Text-only tool results still use
      // a plain string so they stay compatible with strict OpenAI clients.
      const toolParts: OpenAIChatContentPart[] = []
      if (typeof block.content === 'string') {
        if (block.content) toolParts.push({ type: 'text', text: block.content })
      } else if (Array.isArray(block.content)) {
        for (const nested of block.content) {
          if (!nested || typeof nested !== 'object') continue
          if (nested.type === 'text') {
            toolParts.push({ type: 'text', text: typeof nested.text === 'string' ? nested.text : '' })
          } else if (nested.type === 'image') {
            const source = nested.source
            if (source === undefined || typeof source.data !== 'string' || typeof source.media_type !== 'string') continue
            const url = `data:${source.media_type};base64,${source.data}`
            toolParts.push({ type: 'image_url', image_url: { url } })
          }
        }
      }
      const toolContent =
        toolParts.length === 1 && toolParts[0]?.type === 'text'
          ? toolParts[0].text
          : toolParts
      output.push({
        role: 'tool',
        tool_call_id: typeof block.tool_use_id === 'string' ? block.tool_use_id : '',
        content: toolContent,
      })
    }
  }

  if (contentParts.length > 0) {
    output.push({
      role: 'user',
      content: contentParts.length === 1 && contentParts[0]?.type === 'text'
        ? contentParts[0].text
        : contentParts,
    })
  }
}

function convertAssistantMessage(
  blocks: AnthropicContentBlock[],
  output: OpenAIChatMessage[],
): void {
  let textContent = ''
  const toolCalls: OpenAIChatToolCall[] = []

  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text') {
      if (typeof block.text === 'string') textContent += block.text
    } else if (block.type === 'tool_use') {
      toolCalls.push({
        id: typeof block.id === 'string' ? block.id : '',
        type: 'function',
        function: {
          name: typeof block.name === 'string' ? block.name : '',
          arguments: typeof block.input === 'string'
            ? block.input
            : JSON.stringify(block.input ?? {}),
        },
      })
    }
    // thinking blocks are deliberately dropped on replay: CodeArts has no
    // signed-thinking concept, and opencode-codearts makes the same choice.
  }

  const msg: OpenAIChatMessage = {
    role: 'assistant',
    content: textContent || null,
  }

  if (toolCalls.length > 0) {
    msg.tool_calls = toolCalls
  }

  output.push(msg)
}

/** The tool name an Anthropic `{type:"tool"}` choice pins the model to, if any. */
export function forcedToolName(choice: unknown): string | null {
  if (typeof choice !== 'object' || choice === null) return null
  const c = choice as Record<string, unknown>
  return c.type === 'tool' && typeof c.name === 'string' ? c.name : null
}

export function convertToolChoice(choice: unknown): unknown {
  if (typeof choice === 'string') return choice
  if (typeof choice === 'object' && choice !== null) {
    const c = choice as Record<string, unknown>
    if (c.type === 'auto') return 'auto'
    if (c.type === 'any') return 'required'
    if (c.type === 'none') return 'none'
    // Never the OpenAI `{type:"function", ...}` object here: the gateway rejects
    // it. The tools list is narrowed to this one tool instead (see above).
    if (c.type === 'tool' && typeof c.name === 'string') return 'required'
  }
  return 'auto'
}

// ─── Response transform: OpenAI Chat → Anthropic ─────────────

export function openaiChatToAnthropic(response: OpenAIChatResponse, model: string): AnthropicResponse {
  const choice = response.choices?.[0]
  if (!choice) {
    return {
      id: response.id || `msg_${Date.now()}`,
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: '' }],
      model: response.model || model,
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: mapUsage(response.usage),
    }
  }

  const content: AnthropicContentBlock[] = []
  const msg = choice.message as unknown as Record<string, unknown>

  // Reasoning content (GLM-5.1 uses `reasoning` field)
  if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) {
    content.push({ type: 'thinking', thinking: msg.reasoning_content })
  } else if (typeof msg.reasoning === 'string' && msg.reasoning) {
    content.push({ type: 'thinking', thinking: msg.reasoning })
  }

  if (typeof choice.message.content === 'string' && choice.message.content) {
    content.push({ type: 'text', text: choice.message.content })
  }

  if (Array.isArray(choice.message.tool_calls)) {
    for (const tc of choice.message.tool_calls) {
      let input: Record<string, unknown>
      const args = tc.function?.arguments
      if (typeof args === 'string') {
        try {
          const parsed: unknown = JSON.parse(args)
          input = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : { raw: args }
        } catch {
          input = { raw: args }
        }
      } else {
        input = (args as Record<string, unknown> | undefined) ?? {}
      }
      content.push({
        type: 'tool_use',
        id: typeof tc.id === 'string' ? tc.id : `tool_${Date.now()}`,
        name: typeof tc.function?.name === 'string' ? tc.function.name : '',
        input,
      })
    }
  }

  if (content.length === 0) {
    content.push({ type: 'text', text: '' })
  }

  return {
    id: response.id || `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    content,
    model: response.model || model,
    stop_reason: mapFinishReason(choice.finish_reason ?? null),
    stop_sequence: null,
    usage: mapUsage(response.usage),
  }
}

export function mapFinishReason(reason: string | null): string {
  switch (reason) {
    case 'stop': return 'end_turn'
    case 'tool_calls': return 'tool_use'
    case 'length': return 'max_tokens'
    case 'content_filter': return 'end_turn'
    default: return 'end_turn'
  }
}

export function mapUsage(usage: OpenAIChatUsage | undefined): AnthropicUsage {
  if (!usage) return { input_tokens: 0, output_tokens: 0 }
  const input = usage.prompt_tokens ?? 0
  const output = usage.completion_tokens ?? 0
  const cacheRead = usage.prompt_tokens_details?.cached_tokens ?? 0

  const result: AnthropicUsage = {
    input_tokens: cacheRead > 0 ? Math.max(0, input - cacheRead) : input,
    output_tokens: output,
  }
  if (cacheRead > 0) result.cache_read_input_tokens = cacheRead
  return result
}

// ─── Stream transform: OpenAI SSE → Anthropic SSE ────────────

type SseEvent = { event: string; data: unknown }

interface ToolBlockState {
  id: string
  name: string
  argsBuffer: string
  started: boolean
  anthropicIndex: number
}

interface StreamState {
  currentBlockType: 'text' | 'thinking' | 'tool_use'
  currentBlockIndex: number
  nextContentIndex: number
  blockStartSent: boolean
  blockStopSent: boolean
  toolBlocks: Map<number, ToolBlockState>
  model: string
  messageStartSent: boolean
  messageDeltaSent: boolean
  messageStopSent: boolean
  heldMessageDelta: SseEvent | null
}

export function formatSse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function createState(model: string): StreamState {
  return {
    currentBlockType: 'text',
    currentBlockIndex: -1,
    nextContentIndex: 0,
    blockStartSent: false,
    blockStopSent: false,
    toolBlocks: new Map(),
    model,
    messageStartSent: false,
    messageDeltaSent: false,
    messageStopSent: false,
    heldMessageDelta: null,
  }
}

/**
 * Frame-at-a-time OpenAI SSE → Anthropic SSE encoder.
 *
 * The pipeline feeds every complete OpenAI SSE frame (`chat.completion.chunk`
 * payload, or `[DONE]`) to this class and writes the returned text to the
 * response. It is also the state machine behind `openaiChatStreamToAnthropic`.
 */
export class AnthropicStreamEncoder {
  private readonly state: StreamState
  private output: string[] = []

  constructor(model: string) {
    this.state = createState(model)
  }

  /** OpenAI chunk object → Anthropic SSE text ('' when nothing is emitted). */
  pushChunk(chunk: OpenAIChatStreamChunk): string {
    if (chunk.error !== undefined && chunk.error !== null) {
      const message = typeof chunk.error.message === 'string' && chunk.error.message !== ''
        ? chunk.error.message
        : typeof chunk.error.code === 'string' || typeof chunk.error.code === 'number'
          ? String(chunk.error.code)
          : 'upstream error'
      return this.emitError(message, 'api_error')
    }
    const state = this.state
    const choice = chunk.choices?.[0]

    if (!choice) {
      if (chunk.usage && state.heldMessageDelta) {
        this.mergeUsageIntoHeldDelta(chunk.usage)
      }
      return this.flush()
    }

    this.ensureMessageStart(chunk.id, chunk.usage)

    const delta = (choice.delta ?? {}) as Record<string, unknown>

    const toolCalls = delta.tool_calls as OpenAIChatToolCallDelta[] | undefined
    const hasToolCalls = Array.isArray(toolCalls) && toolCalls.length > 0
    const hasText = delta.content != null && delta.content !== ''
    const reasoning = extractReasoning(delta)

    // A single OpenAI delta may carry several content types at once. Process
    // all of them in a deterministic order (thinking → text → tool), closing
    // and switching Anthropic blocks before each type. The old mutually
    // exclusive priority chain silently dropped text/reasoning whenever tool
    // calls shared the same delta.
    if (reasoning) {
      this.prepareBlock('thinking')
      this.handleThinking(reasoning)
    }
    if (hasText) {
      this.prepareBlock('text')
      this.handleText(delta)
    }
    if (hasToolCalls) {
      const isNew = state.currentBlockType !== 'tool_use' || !!(toolCalls[0]?.function?.name)
      if (isNew) this.prepareBlock('tool_use')
      this.handleToolCalls(toolCalls)
    }

    if (choice.finish_reason) {
      this.handleFinishReason(choice.finish_reason, chunk)
    }

    return this.flush()
  }

  /**
   * One raw OpenAI SSE frame text (the `data: ...` line, or `[DONE]`).
   * Returns Anthropic SSE text ('' for `[DONE]` until finalize is called).
   */
  pushSseFrame(frame: string): string {
    const trimmed = frame.trim()
    if (trimmed === '') return ''
    const payload = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed
    if (payload === '[DONE]') return this.finalize()
    if (payload === '') return ''
    let chunk: OpenAIChatStreamChunk
    try {
      chunk = JSON.parse(payload) as OpenAIChatStreamChunk
    } catch {
      return ''
    }
    if (chunk === null || typeof chunk !== 'object') return ''
    return this.pushChunk(chunk)
  }

  /** End of stream. Emits any pending blocks/message_delta/message_stop once. */
  finalize(): string {
    const state = this.state
    if (state.messageStopSent) return this.flush()
    state.messageStopSent = true

    this.ensureMessageStart()
    this.closeAllOpenBlocks()

    if (state.heldMessageDelta && !state.messageDeltaSent) {
      state.messageDeltaSent = true
      this.enqueue(state.heldMessageDelta.event, state.heldMessageDelta.data)
      state.heldMessageDelta = null
    }

    if (!state.messageDeltaSent) {
      state.messageDeltaSent = true
      this.enqueue('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 0 },
      })
    }

    this.enqueue('message_stop', { type: 'message_stop' })
    return this.flush()
  }

  /** Upstream died mid-stream: close blocks and surface an Anthropic `error` event. */
  handleStreamError(err: unknown): string {
    const detail = err instanceof Error ? err.message : String(err)
    return this.emitError(`Upstream stream ended early: ${detail}`, 'api_error')
  }

  /** Emit an Anthropic `error` SSE event and stop emitting anything else. */
  emitError(message: string, type = 'api_error'): string {
    const state = this.state
    if (state.messageStopSent) return this.flush()
    this.closeAllOpenBlocks()
    this.enqueue('error', {
      type: 'error',
      error: { type, message },
    })
    // pi-ai throws on the error event; a later message_stop is neither needed
    // nor valid after an error. Mark the stream closed so finalize() is a no-op.
    state.messageStopSent = true
    return this.flush()
  }

  /** Keepalive event for the host idle watchdog. pi-ai ignores `ping`. */
  ping(): string {
    return formatSse('ping', { type: 'ping' })
  }

  /** True once a message_start event has been emitted. */
  hasStarted(): boolean {
    return this.state.messageStartSent
  }

  // ─── internals ───────────────────────────────────────────

  private flush(): string {
    if (this.output.length === 0) return ''
    const text = this.output.join('')
    this.output = []
    return text
  }

  private enqueue(event: string, data: unknown): void {
    this.output.push(formatSse(event, data))
  }

  private ensureMessageStart(chunkId?: string, usage?: OpenAIChatUsage): void {
    const state = this.state
    if (state.messageStartSent) return
    state.messageStartSent = true
    const promptTokens = usage?.prompt_tokens ?? 0
    const cachedRead = usage?.prompt_tokens_details?.cached_tokens ?? 0
    this.enqueue('message_start', {
      type: 'message_start',
      message: {
        id: chunkId || `msg_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        content: [],
        model: state.model,
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: cachedRead > 0 ? Math.max(0, promptTokens - cachedRead) : promptTokens,
          output_tokens: 0,
          ...(cachedRead > 0 ? { cache_read_input_tokens: cachedRead } : {}),
        },
      },
    })
  }

  private openBlock(
    blockType: StreamState['currentBlockType'],
    block: Record<string, unknown>,
  ): number {
    const state = this.state
    const index = state.nextContentIndex++
    state.currentBlockType = blockType
    state.currentBlockIndex = index
    state.blockStartSent = true
    state.blockStopSent = false
    this.enqueue('content_block_start', {
      type: 'content_block_start',
      index,
      content_block: block,
    })
    return index
  }

  private emitDelta(index: number, delta: Record<string, unknown>): void {
    this.enqueue('content_block_delta', { type: 'content_block_delta', index, delta })
  }

  private closeCurrentBlock(): void {
    const state = this.state
    if (!state.blockStartSent || state.blockStopSent) return
    state.blockStopSent = true
    this.enqueue('content_block_stop', { type: 'content_block_stop', index: state.currentBlockIndex })
  }

  private closeAllToolBlocks(): void {
    const state = this.state
    for (const block of state.toolBlocks.values()) {
      if (block.started) {
        this.enqueue('content_block_stop', { type: 'content_block_stop', index: block.anthropicIndex })
      }
    }
    state.toolBlocks.clear()
    if (state.currentBlockType === 'tool_use') {
      state.blockStopSent = true
    }
  }

  private closeAllOpenBlocks(): void {
    const state = this.state
    if (state.currentBlockType !== 'tool_use') {
      this.closeCurrentBlock()
    }
    this.closeAllToolBlocks()
  }

  /** Close the active block when a delta starts a different content type. */
  private prepareBlock(next: StreamState['currentBlockType']): void {
    const state = this.state
    if (next === 'tool_use') {
      if (state.currentBlockType !== 'tool_use' && state.blockStartSent && !state.blockStopSent) {
        this.closeCurrentBlock()
      }
      return
    }
    if (state.currentBlockType === next && state.blockStartSent) return
    if (state.blockStartSent && !state.blockStopSent) {
      if (state.currentBlockType === 'tool_use') this.closeAllToolBlocks()
      else this.closeCurrentBlock()
    }
  }

  private handleText(delta: Record<string, unknown>): void {
    const state = this.state
    const content = delta.content
    if (content == null || content === '') return
    if (state.currentBlockType !== 'text' || !state.blockStartSent) {
      this.openBlock('text', { type: 'text', text: '' })
    }
    this.emitDelta(state.currentBlockIndex, { type: 'text_delta', text: String(content) })
  }

  private handleThinking(reasoning: { thinking: string }): void {
    const state = this.state
    if (state.currentBlockType !== 'thinking' || !state.blockStartSent) {
      this.openBlock('thinking', { type: 'thinking', thinking: '' })
    }
    this.emitDelta(state.currentBlockIndex, { type: 'thinking_delta', thinking: reasoning.thinking })
  }

  private handleToolCalls(toolCalls: OpenAIChatToolCallDelta[]): void {
    const state = this.state
    for (const tc of toolCalls) {
      if (!tc || typeof tc !== 'object') continue
      const tcIndex = typeof tc.index === 'number' ? tc.index : 0

      if (!state.toolBlocks.has(tcIndex)) {
        state.toolBlocks.set(tcIndex, { id: '', name: '', argsBuffer: '', started: false, anthropicIndex: -1 })
      }

      const block = state.toolBlocks.get(tcIndex) as ToolBlockState
      if (typeof tc.id === 'string' && tc.id !== '') block.id = tc.id
      if (typeof tc.function?.name === 'string' && tc.function.name !== '') block.name += tc.function.name
      if (typeof tc.function?.arguments === 'string' && tc.function.arguments !== '') {
        block.argsBuffer += tc.function.arguments
      }

      if (!block.started && block.id && block.name) {
        block.started = true
        block.anthropicIndex = state.nextContentIndex++
        state.currentBlockType = 'tool_use'
        state.currentBlockIndex = block.anthropicIndex
        state.blockStartSent = true
        state.blockStopSent = false

        this.enqueue('content_block_start', {
          type: 'content_block_start',
          index: block.anthropicIndex,
          content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
        })

        if (block.argsBuffer) {
          this.emitDelta(block.anthropicIndex, { type: 'input_json_delta', partial_json: block.argsBuffer })
        }
      } else if (block.started && typeof tc.function?.arguments === 'string' && tc.function.arguments !== '') {
        this.emitDelta(block.anthropicIndex, { type: 'input_json_delta', partial_json: tc.function.arguments })
      }
    }
  }

  private usageForDelta(usage: OpenAIChatUsage | undefined): Record<string, number> {
    if (!usage) return { output_tokens: 0 }
    const mapped = mapUsage(usage)
    return {
      output_tokens: mapped.output_tokens,
      ...(mapped.input_tokens > 0 ? { input_tokens: mapped.input_tokens } : {}),
      ...(mapped.cache_read_input_tokens !== undefined
        ? { cache_read_input_tokens: mapped.cache_read_input_tokens }
        : {}),
    }
  }

  private handleFinishReason(finishReason: string, chunk: OpenAIChatStreamChunk): void {
    const state = this.state
    if (state.messageDeltaSent) return

    this.closeAllOpenBlocks()

    const stopReason = mapFinishReason(finishReason)
    const usage = chunk.usage ? this.usageForDelta(chunk.usage) : { output_tokens: 0 }

    const messageDelta: SseEvent = {
      event: 'message_delta',
      data: {
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage,
      },
    }

    if (chunk.usage) {
      state.messageDeltaSent = true
      this.enqueue(messageDelta.event, messageDelta.data)
    } else {
      state.heldMessageDelta = messageDelta
    }
  }

  private mergeUsageIntoHeldDelta(usage: OpenAIChatUsage): void {
    const state = this.state
    if (!state.heldMessageDelta) return
    const data = state.heldMessageDelta.data as Record<string, unknown>
    data.usage = this.usageForDelta(usage)
    state.messageDeltaSent = true
    this.enqueue(state.heldMessageDelta.event, state.heldMessageDelta.data)
    state.heldMessageDelta = null
  }
}

function extractReasoning(delta: Record<string, unknown>): { thinking: string } | null {
  if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
    return { thinking: delta.reasoning_content }
  }
  if (typeof delta.reasoning === 'string' && delta.reasoning) {
    return { thinking: delta.reasoning }
  }
  return null
}

/**
 * Convenience stream wrapper matching opencode-codearts' function: consumes a
 * raw OpenAI SSE ReadableStream and yields Anthropic SSE bytes. The shim uses
 * AnthropicStreamEncoder directly so it can share usage accounting; this
 * wrapper keeps the protocol layer testable in isolation.
 */
export function openaiChatStreamToAnthropic(
  upstream: ReadableStream<Uint8Array>,
  model: string,
  onUpstreamChunk?: () => void,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  let buffer = ''
  const sse = new AnthropicStreamEncoder(model)
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null

  const pushText = (controller: ReadableStreamDefaultController<Uint8Array>, text: string): void => {
    if (text !== '') controller.enqueue(encoder.encode(text))
  }

  return new ReadableStream({
    async start(controller) {
      const r = upstream.getReader()
      reader = r
      try {
        while (true) {
          const { done, value } = await r.read()
          if (done) break
          onUpstreamChunk?.()
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''

          for (const line of lines) {
            const trimmed = line.trim()
            if (!trimmed || trimmed.startsWith(':')) continue

            // CodeArts writes `data:{...}` (no space after the colon); other
            // OpenAI-compatible servers write `data: {...}`. Accept both.
            if (trimmed === 'data:[DONE]' || trimmed === 'data: [DONE]') {
              pushText(controller, sse.finalize())
              continue
            }
            if (!trimmed.startsWith('data:')) continue
            const payload = trimmed.slice(5).trim()
            if (!payload) continue
            let chunk: OpenAIChatStreamChunk
            try {
              chunk = JSON.parse(payload) as OpenAIChatStreamChunk
            } catch {
              continue
            }
            pushText(controller, sse.pushChunk(chunk))
          }
        }
      } catch (err) {
        try {
          pushText(controller, sse.handleStreamError(err))
          controller.close()
        } catch {
          /* consumer already gone */
        }
        return
      }

      try {
        pushText(controller, sse.finalize())
        controller.close()
      } catch {
        /* consumer already gone; nothing left to emit */
      }
    },
    cancel() {
      reader?.cancel().catch(() => {})
    },
  })
}
