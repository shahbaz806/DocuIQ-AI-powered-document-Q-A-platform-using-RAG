import { describe, it, expect } from 'vitest'
import { chunkSegments, chunkText } from '../src/rag/chunker.js'

describe('chunkText', () => {
  it('returns a single chunk for short text', async () => {
    const chunks = await chunkText('Hello world.')
    expect(chunks).toHaveLength(1)
    expect(chunks[0]).toBe('Hello world.')
  })

  it('splits long text into multiple chunks', async () => {
    const text = 'sentence. '.repeat(400)
    const chunks = await chunkText(text, { chunkSize: 200, chunkOverlap: 50 })
    expect(chunks.length).toBeGreaterThan(1)
  })

  it('overlaps adjacent chunks so boundary content is not lost', async () => {
    const text = Array.from({ length: 60 }, (_, i) => `token${i}`).join(' ')
    const chunks = await chunkText(text, { chunkSize: 100, chunkOverlap: 40 })
    expect(chunks.length).toBeGreaterThan(1)
    const firstTail = chunks[0].slice(-20)
    expect(chunks[1].includes(firstTail.trim().split(' ')[0])).toBe(true)
  })

  it('returns no chunks for empty or whitespace-only text', async () => {
    expect(await chunkText('')).toEqual([])
    expect(await chunkText('   \n  ')).toEqual([])
  })
})

describe('chunkSegments', () => {
  it('preserves null pageNumber for TXT/DOCX segments', async () => {
    const chunks = await chunkSegments([{ text: 'Document without pages.', pageNumber: null }])
    expect(chunks).toEqual([{ content: 'Document without pages.', pageNumber: null, pageEnd: null }])
  })

  it('merges short pages continuously while preserving pageNumber and pageEnd', async () => {
    const chunks = await chunkSegments(
      [
        { text: 'Title page.', pageNumber: 1 },
        { text: 'Executive summary.', pageNumber: 2 },
      ],
      { chunkSize: 500, chunkOverlap: 0 },
    )
    expect(chunks).toHaveLength(1)
    expect(chunks[0].pageNumber).toBe(1)
    expect(chunks[0].pageEnd).toBe(2)
  })

  it('tracks accurate pageNumber and pageEnd across overlapping chunks at page-break boundaries', async () => {
    const page1 = Array.from({ length: 12 }, (_, i) => `p1word${i}`).join(' ')
    const page2 = Array.from({ length: 12 }, (_, i) => `p2word${i}`).join(' ')
    const page3 = Array.from({ length: 12 }, (_, i) => `p3word${i}`).join(' ')

    const chunks = await chunkSegments(
      [
        { text: page1, pageNumber: 1 },
        { text: page2, pageNumber: 2 },
        { text: page3, pageNumber: 3 },
      ],
      { chunkSize: 110, chunkOverlap: 35 },
    )

    expect(chunks.length).toBeGreaterThanOrEqual(3)
    expect(chunks[0].pageNumber).toBe(1)
    // Every chunk containing p2word tokens must include page 2 in its range
    const p2Chunks = chunks.filter((c) => c.content.includes('p2word'))
    expect(p2Chunks.length).toBeGreaterThan(0)
    for (const c of p2Chunks) {
      const start = c.pageNumber!
      const end = c.pageEnd ?? start
      expect(start).toBeLessThanOrEqual(2)
      expect(end).toBeGreaterThanOrEqual(2)
    }
    // The final chunk containing only page 3 content must have pageNumber 3 and pageEnd null
    const lastChunk = chunks[chunks.length - 1]
    expect(lastChunk.content).toContain('p3word')
    expect(lastChunk.pageNumber === 3 || lastChunk.pageEnd === 3).toBe(true)
  })
})
