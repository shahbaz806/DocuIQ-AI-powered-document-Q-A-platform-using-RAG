import { RecursiveCharacterTextSplitter } from '@langchain/textsplitters'
import type { ExtractedSegment } from '../documents/parse.js'

const DEFAULT_CHUNK_SIZE = 1000
const DEFAULT_CHUNK_OVERLAP = 200

export type ChunkWithPage = {
  content: string
  pageNumber: number | null
  pageEnd: number | null
}

export async function chunkText(
  text: string,
  opts: { chunkSize?: number; chunkOverlap?: number } = {},
): Promise<string[]> {
  if (!text.trim()) return []

  const splitter = new RecursiveCharacterTextSplitter({
    chunkSize: opts.chunkSize ?? DEFAULT_CHUNK_SIZE,
    chunkOverlap: opts.chunkOverlap ?? DEFAULT_CHUNK_OVERLAP,
  })

  const docs = await splitter.createDocuments([text])
  return docs.map((d) => d.pageContent).filter((c) => c.trim().length > 0)
}

export async function chunkSegments(
  segments: ExtractedSegment[],
  opts: { chunkSize?: number; chunkOverlap?: number } = {},
): Promise<ChunkWithPage[]> {
  const nonEmpty = segments.filter((s) => s.text.trim().length > 0)
  if (nonEmpty.length === 0) return []

  const spans: Array<{ start: number; end: number; pageNumber: number | null }> = []
  let fullText = ''

  for (const segment of nonEmpty) {
    if (fullText.length > 0) fullText += '\n\n'
    const start = fullText.length
    fullText += segment.text
    spans.push({ start, end: fullText.length, pageNumber: segment.pageNumber })
  }

  const contents = await chunkText(fullText, opts)
  const results: ChunkWithPage[] = []
  let searchFrom = 0

  for (const content of contents) {
    let idx = fullText.indexOf(content, searchFrom)
    if (idx === -1) {
      const prefix = content.slice(0, Math.min(80, content.length))
      idx = fullText.indexOf(prefix, searchFrom)
    }
    if (idx === -1) {
      idx = searchFrom
    }

    const chunkStart = idx
    const chunkEnd = idx + content.length
    searchFrom = chunkStart + 1

    const overlappingPages = spans
      .filter((span) => span.end > chunkStart && span.start < chunkEnd && span.pageNumber !== null)
      .map((span) => span.pageNumber as number)

    const pageNumber = overlappingPages.length > 0 ? overlappingPages[0] : null
    const lastPage = overlappingPages.length > 0 ? overlappingPages[overlappingPages.length - 1] : null
    const pageEnd = pageNumber !== null && lastPage !== null && lastPage !== pageNumber ? lastPage : null

    results.push({ content, pageNumber, pageEnd })
  }

  return results
}
