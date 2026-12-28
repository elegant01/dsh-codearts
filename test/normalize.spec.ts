import { describe, expect, it } from 'vitest'
import { normalizeOpenAIChatBody } from '../src/normalize.ts'

describe('OpenAI request normalisation', () => {
  it('downgrades the developer role to system', () => {
    const { body, changed } = normalizeOpenAIChatBody({
      messages: [
        { role: 'developer', content: 'sys' },
        { role: 'user', content: 'hi' },
      ],
    })
    expect(changed).toBe(true)
    expect(body.messages).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
    ])
  })

  it('translates max_completion_tokens to max_tokens', () => {
    const { body } = normalizeOpenAIChatBody({ max_completion_tokens: 1234 })
    expect(body.max_tokens).toBe(1234)
    expect(body.max_completion_tokens).toBeUndefined()
  })

  it('keeps an existing max_tokens over max_completion_tokens', () => {
    const { body } = normalizeOpenAIChatBody({ max_completion_tokens: 1234, max_tokens: 512 })
    expect(body.max_tokens).toBe(512)
    expect(body.max_completion_tokens).toBeUndefined()
  })

  it('snaps reasoning_effort aliases onto low|high|max', () => {
    const map: Record<string, string> = {
      none: 'low',
      minimal: 'low',
      low: 'low',
      medium: 'high',
      high: 'high',
      xhigh: 'high',
      max: 'max',
    }
    for (const [input, expected] of Object.entries(map)) {
      expect(normalizeOpenAIChatBody({ reasoning_effort: input }).body.reasoning_effort).toBe(expected)
    }
  })

  it('rewrites tool_choice objects into the enum the gateway accepts', () => {
    expect(normalizeOpenAIChatBody({ tool_choice: { type: 'auto' } }).body.tool_choice).toBe('auto')
    expect(normalizeOpenAIChatBody({ tool_choice: { type: 'required' } }).body.tool_choice).toBe('required')
    expect(normalizeOpenAIChatBody({ tool_choice: { type: 'none' } }).body.tool_choice).toBe('none')
    expect(normalizeOpenAIChatBody({ tool_choice: 42 }).body.tool_choice).toBeUndefined()
  })

  it('narrows tools and requires a call for a forced tool', () => {
    const { body } = normalizeOpenAIChatBody({
      tool_choice: { type: 'function', function: { name: 'read_file' } },
      tools: [
        { type: 'function', function: { name: 'read_file' } },
        { type: 'function', function: { name: 'shell' } },
      ],
    })
    expect(body.tool_choice).toBe('required')
    expect(body.tools).toEqual([{ type: 'function', function: { name: 'read_file' } }])
  })

  it('falls back to auto when the forced tool is not in tools', () => {
    const { body } = normalizeOpenAIChatBody({
      tool_choice: { type: 'function', function: { name: 'missing' } },
      tools: [{ type: 'function', function: { name: 'shell' } }],
    })
    expect(body.tool_choice).toBe('auto')
  })

  it('leaves enum and missing tool_choice untouched', () => {
    expect(normalizeOpenAIChatBody({ tool_choice: 'auto' }).changed).toBe(false)
    expect(normalizeOpenAIChatBody({ messages: [] }).changed).toBe(false)
  })
})
