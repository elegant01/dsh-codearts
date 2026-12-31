import { describe, expect, it, vi } from 'vitest'
import { applyVisionRouting, stripImages, type VisionModelEntry } from '../src/vision-routing.ts'

const MODELS: VisionModelEntry[] = [
  { id: 'GLM-5.2', supportsImages: true },
  { id: 'glm-5.3-flash', supportsImages: true },
  { id: 'deepseek-v4-flash-0731', supportsImages: false },
]

describe('vision routing', () => {
  it('reroutes a text-only model to the vision model when the newest user turn has an image', () => {
    const body: Record<string, unknown> = {
      model: 'deepseek-v4-flash-0731',
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
          ],
        },
      ],
    }
    const warn = vi.fn()
    const routing = applyVisionRouting(body, { models: MODELS, visionModel: 'glm-5.3-flash', warn })
    expect(routing?.rerouted).toBe(true)
    expect(routing?.upstreamModel).toBe('glm-5.3-flash')
    expect(routing?.body.model).toBe('glm-5.3-flash')
    expect(warn).toHaveBeenCalled()
  })

  it('reroutes when the latest tool_result carries an image after the user turn', () => {
    const body: Record<string, unknown> = {
      model: 'deepseek-v4-flash-0731',
      messages: [
        { role: 'user', content: 'take a screenshot' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_1', name: 'screenshot', input: {} }],
        },
        {
          role: 'tool',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_1', content: [
              { type: 'text', text: 'screen' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
            ] },
          ],
        },
      ],
    }
    const routing = applyVisionRouting(body, { models: MODELS, visionModel: 'glm-5.3-flash' })
    expect(routing?.rerouted).toBe(true)
    expect(routing?.upstreamModel).toBe('glm-5.3-flash')
  })

  it('strips historical images into text placeholders when the newest user turn is text-only', () => {
    const body: Record<string, unknown> = {
      model: 'deepseek-v4-flash-0731',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'first' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
          ],
        },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'now answer in text' },
      ],
    }
    const routing = applyVisionRouting(body, { models: MODELS, visionModel: 'glm-5.3-flash' })
    expect(routing?.rerouted).toBe(false)
    expect(routing?.imagesStripped).toBe(true)
    expect(routing?.body.model).toBe('deepseek-v4-flash-0731')
    expect(routing?.body.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'first' },
          { type: 'text', text: '[image omitted: model does not support image input]' },
        ],
      },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'now answer in text' },
    ])
  })

  it('does nothing for a vision-capable model', () => {
    const body = {
      model: 'GLM-5.2',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }] }],
    }
    expect(applyVisionRouting(body, { models: MODELS, visionModel: 'glm-5.3-flash' })).toBeNull()
  })

  it('does nothing for an unknown model', () => {
    const body = {
      model: 'custom-model',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }] }],
    }
    expect(applyVisionRouting(body, { models: MODELS, visionModel: 'glm-5.3-flash' })).toBeNull()
  })

  it('does nothing when there are no images', () => {
    const body = {
      model: 'deepseek-v4-flash-0731',
      messages: [{ role: 'user', content: 'hello' }],
    }
    expect(applyVisionRouting(body, { models: MODELS, visionModel: 'glm-5.3-flash' })).toBeNull()
  })

  it('leaves the request alone when no vision model is available in the catalog', () => {
    const warn = vi.fn()
    const body = {
      model: 'deepseek-v4-flash-0731',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }] }],
    }
    expect(applyVisionRouting(body, {
      models: MODELS.filter(entry => entry.id !== 'glm-5.3-flash'),
      visionModel: 'glm-5.3-flash',
      warn,
    })).toBeNull()
    expect(warn).toHaveBeenCalled()
  })

  it('strips image and input_image blocks from history content arrays', () => {
    const stripped = stripImages([
      {
        role: 'user',
        content: [
          { type: 'input_image', image_url: 'x' },
          { type: 'text', text: 'keep' },
        ],
      },
    ]) as Array<{ content: unknown[] }>
    expect(stripped[0]?.content).toEqual([
      { type: 'text', text: '[image omitted: model does not support image input]' },
      { type: 'text', text: 'keep' },
    ])
  })

  it('recursively removes nested historical tool_result images', () => {
    const body: Record<string, unknown> = {
      model: 'deepseek-v4-flash-0731',
      messages: [
        {
          role: 'tool',
          content: [{
            type: 'tool_result',
            tool_use_id: 'outer',
            content: [
              { type: 'text', text: 'keep outer' },
              {
                type: 'tool_result',
                tool_use_id: 'inner',
                content: [
                  { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
                  { type: 'text', text: 'keep inner' },
                ],
              },
            ],
          }],
        },
        { role: 'assistant', content: 'done' },
        { role: 'user', content: 'text only now' },
      ],
    }
    const routing = applyVisionRouting(body, { models: MODELS, visionModel: 'glm-5.3-flash' })
    expect(routing?.imagesStripped).toBe(true)
    const messages = routing?.body.messages as Array<{ content: Array<Record<string, unknown>> }>
    const outer = messages[0]?.content[0]
    const nested = (outer?.content as Array<Record<string, unknown>>)[1]
    expect(outer?.content).toEqual([
      { type: 'text', text: 'keep outer' },
      {
        type: 'tool_result',
        tool_use_id: 'inner',
        content: [
          { type: 'text', text: '[image omitted: model does not support image input]' },
          { type: 'text', text: 'keep inner' },
        ],
      },
    ])
    expect(nested).toBeDefined()
  })

  it('rejects a configured fallback model that does not support images', () => {
    const warn = vi.fn()
    const body = {
      model: 'deepseek-v4-flash-0731',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }] }],
    }
    expect(applyVisionRouting(body, {
      models: [...MODELS, { id: 'text-fallback', supportsImages: false }],
      visionModel: 'text-fallback',
      warn,
    })).toBeNull()
    expect(body.model).toBe('deepseek-v4-flash-0731')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no vision model'))
  })
})
