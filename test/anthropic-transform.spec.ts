import { describe, expect, it } from 'vitest'
import {
  AnthropicStreamEncoder,
  anthropicToOpenaiChat,
  convertToolChoice,
  forcedToolName,
  mapFinishReason,
  mapUsage,
  openaiChatStreamToAnthropic,
  openaiChatToAnthropic,
  type AnthropicRequest,
  type OpenAIChatStreamChunk,
} from '../src/anthropic-transform.ts'
import { normalizeOpenAIChatBody } from '../src/normalize.ts'

function baseRequest(patch: Partial<AnthropicRequest> = {}): AnthropicRequest {
  return {
    model: 'GLM-5.2',
    max_tokens: 1024,
    messages: [{ role: 'user', content: 'hi' }],
    ...patch,
  }
}

function parseSse(text: string): Array<{ event: string; data: Record<string, unknown> }> {
  return text
    .split('\n\n')
    .filter(part => part.trim() !== '')
    .map(part => {
      const lines = part.split('\n')
      const event = (lines.find(line => line.startsWith('event:')) ?? 'event:').slice(6).trim()
      const dataLine = lines.find(line => line.startsWith('data:')) ?? 'data:'
      return { event, data: JSON.parse(dataLine.slice(5).trim()) as Record<string, unknown> }
    })
}

describe('anthropicToOpenaiChat', () => {
  it('maps system, messages, max_tokens, stop_sequences and stream_options', () => {
    const req = anthropicToOpenaiChat(baseRequest({
      system: [{ type: 'text', text: 'sys-a' }, { type: 'text', text: 'sys-b' }],
      max_tokens: 2048,
      temperature: 0.2,
      top_p: 0.9,
      stop_sequences: ['STOP'],
      stream: true,
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: [{ type: 'text', text: 'world' }] },
      ],
    }))
    expect(req.model).toBe('GLM-5.2')
    expect(req.messages).toEqual([
      { role: 'system', content: 'sys-a\nsys-b' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'world' },
    ])
    expect(req.max_tokens).toBe(2048)
    expect(req.temperature).toBe(0.2)
    expect(req.top_p).toBe(0.9)
    expect(req.stop).toEqual(['STOP'])
    expect(req.stream).toBe(true)
    expect(req.stream_options).toEqual({ include_usage: true })
  })

  it('converts images, tool_result text/images and assistant tool_use', () => {
    const req = anthropicToOpenaiChat(baseRequest({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'see' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hmm', signature: 'sig' },
            { type: 'text', text: 'calling' },
            { type: 'tool_use', id: 'tu_1', name: 'read', input: { path: 'a' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu_1', content: 'file body' },
            {
              type: 'tool_result',
              tool_use_id: 'tu_2',
              content: [
                { type: 'text', text: 'shot' },
                { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BBB' } },
              ],
            },
          ],
        },
      ],
    }))
    expect(req.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'see' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
        ],
      },
      {
        role: 'assistant',
        content: 'calling',
        tool_calls: [{
          id: 'tu_1',
          type: 'function',
          function: { name: 'read', arguments: '{"path":"a"}' },
        }],
      },
      { role: 'tool', tool_call_id: 'tu_1', content: 'file body' },
      {
        role: 'tool',
        tool_call_id: 'tu_2',
        content: [
          { type: 'text', text: 'shot' },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BBB' } },
        ],
      },
    ])
  })

  it('maps tools and narrows them for forced tool_choice', () => {
    const req = anthropicToOpenaiChat(baseRequest({
      tools: [
        { name: 'BatchTool', input_schema: { type: 'object' } },
        { name: 'read', description: 'r', input_schema: { type: 'object', properties: { path: { type: 'string' } } } },
        { name: 'shell', input_schema: { type: 'object' } },
      ],
      tool_choice: { type: 'tool', name: 'read' },
    }))
    expect(req.tool_choice).toBe('required')
    expect(req.tools?.map(tool => tool.function.name)).toEqual(['read'])
    expect(req.tools?.[0]?.function.parameters).toEqual({ type: 'object', properties: { path: { type: 'string' } } })
  })

  it('drops required tool_choice when no tools remain', () => {
    const req = anthropicToOpenaiChat(baseRequest({
      tools: [{ name: 'BatchTool', input_schema: { type: 'object' } }],
      tool_choice: { type: 'any' },
    }))
    expect(req.tool_choice).toBeUndefined()
  })

  it('maps tool_choice variants', () => {
    expect(forcedToolName({ type: 'tool', name: 'x' })).toBe('x')
    expect(convertToolChoice({ type: 'auto' })).toBe('auto')
    expect(convertToolChoice({ type: 'any' })).toBe('required')
    expect(convertToolChoice({ type: 'none' })).toBe('none')
    expect(convertToolChoice({ type: 'tool', name: 'x' })).toBe('required')
    expect(convertToolChoice('auto')).toBe('auto')
  })

  it('maps thinking budgets to reasoning_effort (then normalized by the shared normalizer)', () => {
    const effortOf = (thinking: AnthropicRequest['thinking'], output_config?: AnthropicRequest['output_config']) =>
      normalizeOpenAIChatBody(anthropicToOpenaiChat(baseRequest({ thinking, ...(output_config ? { output_config } : {}) })) as unknown as Record<string, unknown>).body.reasoning_effort
    expect(effortOf({ type: 'enabled', budget_tokens: 512 })).toBe('low')
    expect(effortOf({ type: 'enabled', budget_tokens: 4096 })).toBe('high')
    expect(effortOf({ type: 'enabled', budget_tokens: 16384 })).toBe('high')
    expect(effortOf({ type: 'enabled' })).toBe('high')
    expect(effortOf({ type: 'adaptive' })).toBe('high')
    expect(effortOf({ type: 'adaptive' }, { effort: 'max' })).toBe('max')
    expect(effortOf({ type: 'adaptive' }, { effort: 'medium' })).toBe('high')
    expect(effortOf({ type: 'disabled' })).toBeUndefined()
  })
})

describe('openaiChatToAnthropic', () => {
  it('maps thinking, text, tool_use, finish reason and usage', () => {
    const res = openaiChatToAnthropic({
      id: 'c1',
      model: 'glm-5.2-internal',
      choices: [{
        message: {
          role: 'assistant',
          content: 'answer',
          reasoning_content: 'reasoning',
          tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } }],
        },
        finish_reason: 'tool_calls',
      }],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        prompt_tokens_details: { cached_tokens: 30 },
      },
    }, 'GLM-5.2')
    expect(res).toMatchObject({
      id: 'c1',
      type: 'message',
      role: 'assistant',
      model: 'glm-5.2-internal',
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: { input_tokens: 70, output_tokens: 20, cache_read_input_tokens: 30 },
    })
    expect(res.content).toEqual([
      { type: 'thinking', thinking: 'reasoning' },
      { type: 'text', text: 'answer' },
      { type: 'tool_use', id: 'tc1', name: 'read', input: { path: 'a' } },
    ])
  })

  it('handles reasoning field, invalid tool arguments, empty responses and stop mapping', () => {
    const res = openaiChatToAnthropic({
      choices: [{
        message: { reasoning: 'glm5.1', tool_calls: [{ id: 't', function: { name: 'n', arguments: '{bad' } }] },
        finish_reason: 'length',
      }],
    }, 'GLM-5.1')
    expect(res.content).toEqual([
      { type: 'thinking', thinking: 'glm5.1' },
      { type: 'tool_use', id: 't', name: 'n', input: { raw: '{bad' } },
    ])
    expect(res.stop_reason).toBe('max_tokens')
    expect(res.model).toBe('GLM-5.1')
    expect(mapFinishReason('stop')).toBe('end_turn')
    expect(mapFinishReason('tool_calls')).toBe('tool_use')
    expect(mapFinishReason('content_filter')).toBe('end_turn')
    expect(mapFinishReason('unknown')).toBe('end_turn')
    expect(mapUsage(undefined)).toEqual({ input_tokens: 0, output_tokens: 0 })
    expect(openaiChatToAnthropic({}, 'M').content).toEqual([{ type: 'text', text: '' }])
  })
})

describe('AnthropicStreamEncoder', () => {
  const chunk = (patch: Partial<OpenAIChatStreamChunk>): OpenAIChatStreamChunk => ({
    id: 'c1',
    model: 'GLM-5.2',
    choices: [{ delta: {}, finish_reason: null }],
    ...patch,
  })

  it('encodes a text stream with usage in the finish chunk', () => {
    const encoder = new AnthropicStreamEncoder('GLM-5.2')
    let out = ''
    out += encoder.pushChunk(chunk({ choices: [{ delta: { role: 'assistant', content: '' }, finish_reason: null }] }))
    out += encoder.pushChunk(chunk({ choices: [{ delta: { content: '你好' }, finish_reason: null }] }))
    out += encoder.pushChunk(chunk({ choices: [{ delta: { content: '，世界' }, finish_reason: null }] }))
    out += encoder.pushChunk(chunk({
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 4 },
    }))
    out += encoder.finalize()
    const events = parseSse(out)
    expect(events.map(e => e.event)).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ])
    expect((events[0]?.data.message as Record<string, unknown>).model).toBe('GLM-5.2')
    expect(events[1]?.data).toMatchObject({ index: 0, content_block: { type: 'text', text: '' } })
    expect(events[2]?.data).toMatchObject({ index: 0, delta: { type: 'text_delta', text: '你好' } })
    expect(events[5]?.data).toMatchObject({
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 4, input_tokens: 10 },
    })
  })

  it('holds message_delta until a trailing usage frame arrives and backfills input/cache tokens', () => {
    const encoder = new AnthropicStreamEncoder('GLM-5.2')
    let out = ''
    out += encoder.pushChunk(chunk({ choices: [{ delta: { content: 'hi' }, finish_reason: null }] }))
    out += encoder.pushChunk(chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] }))
    // message_delta must not have been emitted without usage yet
    expect(out).not.toContain('message_delta')
    out += encoder.pushChunk({
      id: 'c1',
      choices: [],
      usage: {
        prompt_tokens: 50,
        completion_tokens: 7,
        prompt_tokens_details: { cached_tokens: 20 },
      },
    })
    out += encoder.pushSseFrame('data: [DONE]')
    const events = parseSse(out)
    const delta = events.find(e => e.event === 'message_delta')
    expect(delta?.data.usage).toEqual({
      output_tokens: 7,
      input_tokens: 30,
      cache_read_input_tokens: 20,
    })
    expect(events[events.length - 1]?.event).toBe('message_stop')
  })

  it('encodes thinking and tool_use blocks with argument deltas', () => {
    const encoder = new AnthropicStreamEncoder('GLM-5.2')
    let out = ''
    out += encoder.pushChunk(chunk({ choices: [{ delta: { reasoning_content: 'hmm' }, finish_reason: null }] }))
    out += encoder.pushChunk(chunk({ choices: [{ delta: { content: 'ok ' }, finish_reason: null }] }))
    out += encoder.pushChunk(chunk({
      choices: [{
        delta: {
          tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"pa' } }],
        },
        finish_reason: null,
      }],
    }))
    out += encoder.pushChunk(chunk({
      choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }] }, finish_reason: null }],
    }))
    out += encoder.pushChunk(chunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }))
    out += encoder.pushSseFrame('data:[DONE]')
    const events = parseSse(out)
    const starts = events.filter(e => e.event === 'content_block_start').map(e => e.data)
    expect(starts).toEqual([
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'call_1', name: 'read', input: {} } },
    ])
    const deltas = events.filter(e => e.event === 'content_block_delta').map(e => e.data)
    expect(deltas).toContainEqual({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } })
    expect(deltas).toContainEqual({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"pa' } })
    expect(deltas).toContainEqual({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: 'th":"a"}' } })
    const stops = events.filter(e => e.event === 'content_block_stop').map(e => e.data.index)
    expect(stops).toEqual([0, 1, 2])
    const messageDelta = events.find(e => e.event === 'message_delta')
    expect(messageDelta?.data.delta).toEqual({ stop_reason: 'tool_use', stop_sequence: null })
  })

  it('keeps reasoning, text and tool calls from the same delta', () => {
    const encoder = new AnthropicStreamEncoder('GLM-5.2')
    let out = ''
    out += encoder.pushChunk(chunk({
      choices: [{
        delta: {
          reasoning_content: 'think',
          content: 'answer',
          tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } }],
        },
        finish_reason: null,
      }],
    }))
    out += encoder.finalize()
    const events = parseSse(out)
    const starts = events.filter(e => e.event === 'content_block_start').map(e => e.data)
    expect(starts.map(block => (block.content_block as Record<string, unknown>).type)).toEqual([
      'thinking',
      'text',
      'tool_use',
    ])
    const deltas = events.filter(e => e.event === 'content_block_delta').map(e => e.data)
    expect(deltas).toContainEqual({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'think' } })
    expect(deltas).toContainEqual({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'answer' } })
    expect(deltas).toContainEqual({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":"a"}' } })
    expect(events.filter(e => e.event === 'content_block_stop').map(e => e.data.index)).toEqual([0, 1, 2])
  })

  it('finalizes a stream with no finish_reason as end_turn', () => {
    const encoder = new AnthropicStreamEncoder('M')
    let out = ''
    out += encoder.pushChunk(chunk({ choices: [{ delta: { content: 'x' }, finish_reason: null }] }))
    out += encoder.finalize()
    const events = parseSse(out)
    expect(events[events.length - 1]?.event).toBe('message_stop')
    const delta = events.find(e => e.event === 'message_delta')
    expect(delta?.data.delta).toEqual({ stop_reason: 'end_turn', stop_sequence: null })
    expect(delta?.data.usage).toEqual({ output_tokens: 0 })
  })

  it('turns an OpenAI error chunk into an Anthropic error event', () => {
    const encoder = new AnthropicStreamEncoder('M')
    const out = encoder.pushChunk({ error: { code: 'boom', message: 'bad thing' } })
    const events = parseSse(out)
    expect(events).toEqual([{
      event: 'error',
      data: { type: 'error', error: { type: 'api_error', message: 'bad thing' } },
    }])
    expect(encoder.finalize()).toBe('')
  })

  it('emits an error event for a mid-stream transport failure', () => {
    const encoder = new AnthropicStreamEncoder('M')
    encoder.pushChunk(chunk({ choices: [{ delta: { content: 'x' }, finish_reason: null }] }))
    const out = encoder.handleStreamError(new Error('socket closed'))
    const events = parseSse(out)
    expect(events[events.length - 1]).toEqual({
      event: 'error',
      data: { type: 'error', error: { type: 'api_error', message: 'Upstream stream ended early: socket closed' } },
    })
  })

  it('openaiChatStreamToAnthropic wraps a raw OpenAI SSE stream and closes on errors', async () => {
    const raw = [
      'data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n',
      'data:[DONE]\n\n',
    ]
    const encoder = new TextEncoder()
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of raw) controller.enqueue(encoder.encode(chunk))
        controller.close()
      },
    })
    const stream = openaiChatStreamToAnthropic(upstream, 'GLM-5.2')
    const text = await new Response(stream).text()
    const events = parseSse(text)
    expect(events[0]?.event).toBe('message_start')
    expect(events.some(e => e.event === 'content_block_delta')).toBe(true)
    expect(events[events.length - 1]?.event).toBe('message_stop')

    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"index":0,"delta":{"content":"x"},"finish_reason":null}]}\n\n'))
        controller.error(new Error('socket closed'))
      },
    })
    const brokenText = await new Response(openaiChatStreamToAnthropic(broken, 'GLM-5.2')).text()
    expect(brokenText).toContain('event: error')
    expect(brokenText).toContain('Upstream stream ended early')
  })

  it('produces a ping event', () => {
    const encoder = new AnthropicStreamEncoder('M')
    expect(parseSse(encoder.ping())).toEqual([{ event: 'ping', data: { type: 'ping' } }])
  })
})
