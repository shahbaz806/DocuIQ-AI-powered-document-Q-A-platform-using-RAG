import { Types } from 'mongoose'
import { ChunkModel } from '../models/Chunk.js'
import { DocumentModel } from '../models/Document.js'
import type { RetrievedChunk } from './types.js'

export const MAX_KEYWORD_CANDIDATES = 40
export const DEFAULT_RRF_K = 60

const BM25_K1 = 1.5
const BM25_B = 0.75

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from',
  'how', 'in', 'is', 'it', 'of', 'on', 'or', 'that', 'the', 'this',
  'to', 'was', 'what', 'when', 'where', 'which', 'who', 'why', 'with',
  'do', 'does', 'did', 'can', 'could', 'should', 'would', 'will', 'have',
  'has', 'had', 'not', 'no', 'yes', 'my', 'your', 'our', 'their', 'about',
])

export function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function tokenizeQuery(text: string): string[] {
  const raw = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 2 && !STOPWORDS.has(token))

  // Cap query tokens to keep MongoDB $or regex queries bounded.
  return Array.from(new Set(raw)).slice(0, 12)
}

function countTermOccurrences(lowerText: string, term: string): number {
  if (!term) return 0
  let count = 0
  let idx = 0
  while ((idx = lowerText.indexOf(term, idx)) !== -1) {
    count += 1
    idx += term.length
  }
  return count
}

/**
 * Computes BM25 scores (k1 = 1.5, b = 0.75) over the bounded candidate pool
 * returned by MongoDB (up to MAX_KEYWORD_CANDIDATES).
 *
 * Limitation: IDF and average document length are estimated over the matched
 * candidate subset rather than the full corpus, keeping memory and query cost
 * predictable without requiring a separate full-text search index.
 */
export function scoreCandidatesBm25(
  queryTokens: string[],
  candidates: RetrievedChunk[],
): RetrievedChunk[] {
  if (queryTokens.length === 0 || candidates.length === 0) return []

  const lowerContents = candidates.map((c) => c.content.toLowerCase())
  const docLengths = lowerContents.map((t) => Math.max(1, t.split(/\s+/).length))
  const avgDocLen = docLengths.reduce((sum, len) => sum + len, 0) / docLengths.length
  const totalDocs = candidates.length

  const docFreq = new Map<string, number>()
  for (const term of queryTokens) {
    let df = 0
    for (const lower of lowerContents) {
      if (lower.includes(term)) df += 1
    }
    docFreq.set(term, df)
  }

  return candidates
    .map((candidate, idx) => {
      const lower = lowerContents[idx]
      const dl = docLengths[idx]
      let score = 0

      for (const term of queryTokens) {
        const tf = countTermOccurrences(lower, term)
        if (tf === 0) continue
        const df = docFreq.get(term) ?? 0
        const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5))
        const denom = tf + BM25_K1 * (1 - BM25_B + BM25_B * (dl / avgDocLen))
        score += idf * ((tf * (BM25_K1 + 1)) / denom)
      }

      return { ...candidate, score }
    })
    .filter((c) => c.score > 0)
    .sort((a, b) => b.score - a.score)
}

function toObjectIdIfValid(id: string): Types.ObjectId | string {
  return Types.ObjectId.isValid(id) ? new Types.ObjectId(id) : id
}

export function buildKeywordFilter(
  queryTokens: string[],
  scopeKeys: string[] = [],
  documentIds: string[] = [],
): Record<string, unknown> {
  const scopeFilter = scopeKeys.length === 1
    ? { scopeKey: scopeKeys[0] }
    : { scopeKey: { $in: scopeKeys } }

  const filter: Record<string, unknown> = { ...scopeFilter }
  if (documentIds.length === 1) {
    filter.documentId = toObjectIdIfValid(documentIds[0])
  } else if (documentIds.length > 1) {
    filter.documentId = { $in: documentIds.map(toObjectIdIfValid) }
  }

  filter.$or = queryTokens.map((token) => ({
    content: { $regex: escapeRegex(token), $options: 'i' },
  }))

  return filter
}

export async function keywordSearch(
  question: string,
  opts: {
    k?: number
    scopeKeys?: string[]
    documentIds?: string[]
    candidateLimit?: number
    findChunksFn?: (filter: Record<string, unknown>, limit: number) => Promise<any[]>
    findDocumentsFn?: (docIds: string[], scopeKeys: string[]) => Promise<Array<{ _id: unknown; filename: string }>>
  } = {},
): Promise<RetrievedChunk[]> {
  const scopeKeys = opts.scopeKeys ?? []
  if (scopeKeys.length === 0) return []

  const queryTokens = tokenizeQuery(question)
  if (queryTokens.length === 0) return []

  const limit = opts.k ?? 5
  const candidateLimit = Math.min(opts.candidateLimit ?? Math.max(limit * 4, 20), MAX_KEYWORD_CANDIDATES)
  const filter = buildKeywordFilter(queryTokens, scopeKeys, opts.documentIds ?? [])

  const findChunks = opts.findChunksFn ?? (async (f, lim) =>
    ChunkModel.find(f as any)
      .select({ _id: 1, documentId: 1, content: 1, position: 1, pageNumber: 1, pageEnd: 1 })
      .limit(lim)
      .lean())

  const rawChunks = await findChunks(filter, candidateLimit)
  if (rawChunks.length === 0) return []

  const uniqueDocIds = Array.from(new Set(rawChunks.map((c) => String(c.documentId))))
  const findDocuments = opts.findDocumentsFn ?? (async (ids, scopes) =>
    DocumentModel.find({
      _id: { $in: ids },
      scopeKey: { $in: scopes },
    } as any)
      .select({ _id: 1, filename: 1 })
      .lean())

  const docs = await findDocuments(uniqueDocIds, scopeKeys)
  const filenameById = new Map(docs.map((d) => [String(d._id), d.filename]))

  const candidates: RetrievedChunk[] = rawChunks.map((row) => ({
    chunkId: String(row._id),
    documentId: String(row.documentId),
    filename: filenameById.get(String(row.documentId)) ?? 'Unknown document',
    content: row.content,
    score: 0,
    pageNumber: row.pageNumber ?? null,
    pageEnd: row.pageEnd ?? null,
    position: row.position ?? null,
  }))

  return scoreCandidatesBm25(queryTokens, candidates).slice(0, limit)
}

/**
 * Reciprocal Rank Fusion (RRF) merges ranked lists whose raw scores live on
 * incomparable scales (cosine similarity vs BM25), deduplicating by chunkId.
 */
export function reciprocalRankFusion(
  lists: Array<{ chunks: RetrievedChunk[]; weight?: number }>,
  opts: { rrfK?: number; limit?: number } = {},
): RetrievedChunk[] {
  const rrfK = opts.rrfK ?? DEFAULT_RRF_K
  const scores = new Map<string, { chunk: RetrievedChunk; score: number }>()

  for (const list of lists) {
    const weight = list.weight ?? 1
    const seenInList = new Set<string>()
    let rank = 0

    for (const chunk of list.chunks) {
      if (seenInList.has(chunk.chunkId)) continue
      seenInList.add(chunk.chunkId)
      rank += 1

      const contribution = weight / (rrfK + rank)
      const existing = scores.get(chunk.chunkId)
      if (existing) {
        existing.score += contribution
      } else {
        scores.set(chunk.chunkId, { chunk, score: contribution })
      }
    }
  }

  const fused = Array.from(scores.values())
    .sort((a, b) => b.score - a.score)
    .map(({ chunk, score }) => ({ ...chunk, score }))

  return typeof opts.limit === 'number' ? fused.slice(0, opts.limit) : fused
}
