import { Types } from 'mongoose'
import { ChunkModel } from '../models/Chunk.js'
import { getEmbeddingProvider } from './provider.js'
import type { EmbeddingProvider, RetrievedChunk } from './types.js'
import { VECTOR_INDEX_NAME } from './vectorIndex.js'

export { VECTOR_INDEX_NAME }

const DEFAULT_K = 5
const MAX_MULTI_DOC_CHUNKS = 12
const CANDIDATE_MULTIPLIER = 20

function toFilterId(id: string): Types.ObjectId | string {
  return Types.ObjectId.isValid(id) ? new Types.ObjectId(id) : id
}

export function buildVectorPipeline(
  queryVector: number[],
  k: number,
  scopeKeys: string[] = [],
  documentIds: string[] = [],
): Record<string, unknown>[] {
  const scopeFilter = scopeKeys.length === 1
    ? { scopeKey: scopeKeys[0] }
    : { scopeKey: { $in: scopeKeys } }

  const filter: Record<string, unknown> = { ...scopeFilter }
  if (documentIds.length === 1) {
    filter.documentId = toFilterId(documentIds[0])
  } else if (documentIds.length > 1) {
    filter.documentId = { $in: documentIds.map(toFilterId) }
  }

  return [
    {
      $vectorSearch: {
        index: VECTOR_INDEX_NAME,
        path: 'embedding',
        queryVector,
        numCandidates: Math.max(k * CANDIDATE_MULTIPLIER, 50),
        limit: k,
        filter,
      },
    },
    {
      $lookup: {
        from: 'documents',
        localField: 'documentId',
        foreignField: '_id',
        as: 'document',
      },
    },
    {
      $project: {
        _id: 1,
        documentId: 1,
        content: 1,
        position: 1,
        pageNumber: 1,
        pageEnd: 1,
        score: { $meta: 'vectorSearchScore' },
        'document.filename': 1,
      },
    },
  ]
}

export function mapAggregateRow(row: any): RetrievedChunk {
  return {
    chunkId: String(row._id),
    documentId: String(row.documentId),
    filename: row.document?.[0]?.filename ?? 'Unknown document',
    content: row.content,
    score: row.score,
    pageNumber: row.pageNumber ?? null,
    pageEnd: row.pageEnd ?? null,
    position: row.position ?? null,
  }
}

export function mergeAndRankChunks(chunks: RetrievedChunk[], limit: number): RetrievedChunk[] {
  const byId = new Map<string, RetrievedChunk>()
  for (const chunk of chunks) {
    const existing = byId.get(chunk.chunkId)
    if (!existing || chunk.score > existing.score) {
      byId.set(chunk.chunkId, chunk)
    }
  }
  return Array.from(byId.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
}

export async function retrieve(
  question: string,
  opts: {
    k?: number
    embeddings?: EmbeddingProvider
    scopeKeys?: string[]
    documentIds?: string[]
    aggregateFn?: (pipeline: Record<string, unknown>[]) => Promise<any[]>
  } = {},
): Promise<RetrievedChunk[]> {
  const embeddings = opts.embeddings ?? getEmbeddingProvider()
  const queryVector = await embeddings.embedOne(question)
  const runAggregate = opts.aggregateFn ?? ((pipeline) => ChunkModel.aggregate(pipeline as any[]))
  const uniqueDocIds = Array.from(new Set(opts.documentIds ?? []))

  if (uniqueDocIds.length <= 1) {
    const k = opts.k ?? DEFAULT_K
    const rows = await runAggregate(buildVectorPipeline(queryVector, k, opts.scopeKeys, uniqueDocIds))
    return rows.map(mapAggregateRow)
  }

  // Query each selected document independently so one dense document cannot
  // crowd out relevant evidence from the other selected documents.
  const totalLimit = opts.k ?? Math.min(uniqueDocIds.length * 3, MAX_MULTI_DOC_CHUNKS)
  const perDocK = Math.max(2, Math.ceil(totalLimit / uniqueDocIds.length))

  const perDocResults = await Promise.all(
    uniqueDocIds.map(async (docId) => {
      const rows = await runAggregate(buildVectorPipeline(queryVector, perDocK, opts.scopeKeys, [docId]))
      return rows.map(mapAggregateRow)
    }),
  )

  return mergeAndRankChunks(perDocResults.flat(), totalLimit)
}
