import { describe, it, expect } from 'vitest'
import { readSlidesInput, MAX_QBR_SLIDES, MAX_QBR_BODY_BYTES } from '@/lib/qbr-slides-input'

const request = (body: string, headers: Record<string, string> = {}) =>
  new Request('https://app.test/api/qbrs/q1', { method: 'PATCH', body, headers })
const read = (value: unknown) => readSlidesInput(request(JSON.stringify(value)))

// The shapes the generator writes, including nested metrics and priorities.
const deck = Array.from({ length: 7 }, (_, i) => ({
  id: i + 1, type: 'roadmap', title: `Slide ${i + 1}`, content: 'Résumé des services — 3 000 F CFA. '.repeat(40),
  metrics: [{ label: 'Uptime', value: '99.9%', status: 'good' }],
  priorities: { high: ['Patch servers'], medium: [], low: [] }, recommendations: ['Renew firewall'],
}))

describe('readSlidesInput — legitimate decks', () => {
  it('returns a generated deck unchanged', async () => {
    expect(await read({ slides: deck })).toEqual({ ok: true, slides: deck })
  })
  it('accepts an empty deck, older slide shapes and exactly the maximum', async () => {
    expect(await read({ slides: [] })).toEqual({ ok: true, slides: [] })
    expect(await read({ slides: [{ heading: 'v1 shape', legacy: { nested: [1, null] } }] })).toMatchObject({ ok: true })
    expect(await read({ slides: Array(MAX_QBR_SLIDES).fill({ title: 'x' }) })).toMatchObject({ ok: true })
  })
})

describe('readSlidesInput — rejected input', () => {
  it.each([
    ['malformed JSON', '{"slides":['], ['null', 'null'], ['no slides', '{}'], ['slides not an array', '{"slides":{}}'],
    ['a non-object slide', '{"slides":[{"title":"ok"},"text"]}'], ['a null slide', '{"slides":[null]}'],
  ])('%s → 400', async (_label, body) => {
    expect(await readSlidesInput(request(body))).toEqual({ ok: false, status: 400, error: 'Invalid request body' })
  })

  it('one slide over the maximum → 400 that names the limit', async () => {
    expect(await read({ slides: Array(MAX_QBR_SLIDES + 1).fill({}) }))
      .toEqual({ ok: false, status: 400, error: 'A QBR can have at most 50 slides.' })
  })

  it('GHSA-mrhx-c7xc-m3w5: a huge array of invalid elements is refused without validating each one', async () => {
    const body = `{"slides":[${'1,'.repeat(400_000)}1]}`
    expect(body.length).toBeLessThan(MAX_QBR_BODY_BYTES)
    const started = performance.now()
    expect(await readSlidesInput(request(body))).toMatchObject({ ok: false, status: 400 })
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  it('too many bytes → 413, counted in bytes and not trusting content-length', async () => {
    const big = JSON.stringify({ slides: [{ content: 'é'.repeat(MAX_QBR_BODY_BYTES / 2) }] })
    expect(big.length).toBeLessThan(MAX_QBR_BODY_BYTES)
    expect(await readSlidesInput(request(big))).toMatchObject({ ok: false, status: 413 })
    const lying = { headers: new Headers({ 'content-length': '10' }), text: async () => big } as unknown as Request
    expect(await readSlidesInput(lying)).toMatchObject({ ok: false, status: 413 })
  })

  it('a declared oversized body is refused before it is read', async () => {
    let read = false
    const req = { headers: new Headers({ 'content-length': String(MAX_QBR_BODY_BYTES + 1) }), text: async () => { read = true; return '{}' } } as unknown as Request
    expect(await readSlidesInput(req)).toMatchObject({ ok: false, status: 413 })
    expect(read).toBe(false)
  })
})
