import { Types } from 'mongoose'
import { ChunkModel } from '../models/Chunk.js'
import { keywordSearch, reciprocalRankFusion } from './keywordSearch.js'
import { getEmbeddingProvider } from './provider.js'
import { rerankChunks } from './reranker.js'
import type {
  EmbeddingProvider,
  LlmProvider,
  RerankStrategy,
  RetrievalMode,
  RetrievedChunk,
} from './types.js'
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

async function runVectorBranch(
  question: string,
  opts: {
    totalLimit: number
    embeddings: EmbeddingProvider
    scopeKeys?: string[]
    uniqueDocIds: string[]
    runAggregate: (pipeline: Record<string, unknown>[]) => Promise<any[]>
  },
): Promise<RetrievedChunk[]> {
  const queryVector = await opts.embeddings.embedOne(question)

  if (opts.uniqueDocIds.length <= 1) {
    const rows = await opts.runAggregate(
      buildVectorPipeline(queryVector, opts.totalLimit, opts.scopeKeys, opts.uniqueDocIds),
    )
    return rows.map(mapAggregateRow)
  }

  // Query each selected document independently so one dense document cannot
  // crowd out relevant evidence from the other selected documents.
  const perDocK = Math.max(2, Math.ceil(opts.totalLimit / opts.uniqueDocIds.length))
  const perDocResults = await Promise.all(
    opts.uniqueDocIds.map(async (docId) => {
      const rows = await opts.runAggregate(buildVectorPipeline(queryVector, perDocK, opts.scopeKeys, [docId]))
      return rows.map(mapAggregateRow)
    }),
  )

  return mergeAndRankChunks(perDocResults.flat(), opts.totalLimit)
}

async function runKeywordBranch(
  question: string,
  opts: {
    totalLimit: number
    scopeKeys?: string[]
    uniqueDocIds: string[]
    keywordFn: typeof keywordSearch
  },
): Promise<RetrievedChunk[]> {
  if (opts.uniqueDocIds.length <= 1) {
    return opts.keywordFn(question, {
      k: opts.totalLimit,
      scopeKeys: opts.scopeKeys,
      documentIds: opts.uniqueDocIds,
    })
  }

  const perDocK = Math.max(2, Math.ceil(opts.totalLimit / opts.uniqueDocIds.length))
  const perDocResults = await Promise.all(
    opts.uniqueDocIds.map((docId) =>
      opts.keywordFn(question, {
        k: perDocK,
        scopeKeys: opts.scopeKeys,
        documentIds: [docId],
      }),
    ),
  )

  return mergeAndRankChunks(perDocResults.flat(), opts.totalLimit)
}

export async function retrieve(
  question: string,
  opts: {
    k?: number
    mode?: RetrievalMode
    rerank?: RerankStrategy
    embeddings?: EmbeddingProvider
    llm?: LlmProvider
    scopeKeys?: string[]
    documentIds?: string[]
    aggregateFn?: (pipeline: Record<string, unknown>[]) => Promise<any[]>
    keywordFn?: typeof keywordSearch
  } = {},
): Promise<RetrievedChunk[]> {
  const uniqueDocIds = Array.from(new Set(opts.documentIds ?? []))
  const mode: RetrievalMode = opts.mode ?? 'hybrid'
  const rerank: RerankStrategy = opts.rerank ?? 'heuristic'
  const totalLimit = opts.k ?? (
    uniqueDocIds.length > 1
      ? Math.min(uniqueDocIds.length * 3, MAX_MULTI_DOC_CHUNKS)
      : DEFAULT_K
  )

  const runAggregate = opts.aggregateFn ?? ((pipeline) => ChunkModel.aggregate(pipeline as any[]))
  const keywordFn = opts.keywordFn ?? keywordSearch
  const embeddings = opts.embeddings ?? getEmbeddingProvider()

  if (mode === 'vector') {
    const vectorResults = await runVectorBranch(question, {
      totalLimit,
      embeddings,
      scopeKeys: opts.scopeKeys,
      uniqueDocIds,
      runAggregate,
    })
    return rerankChunks(question, vectorResults, { strategy: rerank, llm: opts.llm })
  }

  if (mode === 'keyword') {
    const keywordResults = await runKeywordBranch(question, {
      totalLimit,
      scopeKeys: opts.scopeKeys,
      uniqueDocIds,
      keywordFn,
    })
    return rerankChunks(question, keywordResults, { strategy: rerank, llm: opts.llm })
  }

  // Hybrid mode: run vector and keyword branches in parallel, degrading
  // gracefully to the surviving branch if either one fails.
  const [vectorSettled, keywordSettled] = await Promise.allSettled([
    runVectorBranch(question, {
      totalLimit: Math.min(totalLimit * 2, MAX_MULTI_DOC_CHUNKS),
      embeddings,
      scopeKeys: opts.scopeKeys,
      uniqueDocIds,
      runAggregate,
    }),
    runKeywordBranch(question, {
      totalLimit: Math.min(totalLimit * 2, MAX_MULTI_DOC_CHUNKS),
      scopeKeys: opts.scopeKeys,
      uniqueDocIds,
      keywordFn,
    }),
  ])

  const vectorChunks = vectorSettled.status === 'fulfilled' ? vectorSettled.value : []
  const keywordChunks = keywordSettled.status === 'fulfilled' ? keywordSettled.value : []

  if (vectorSettled.status === 'rejected') {
    console.warn(
      '[rag] vector search failed in hybrid mode; falling back to keyword:',
      vectorSettled.reason instanceof Error ? vectorSettled.reason.message : String(vectorSettled.reason),
    )
  }
  if (keywordSettled.status === 'rejected') {
    console.warn(
      '[rag] keyword search failed in hybrid mode; falling back to vector:',
      keywordSettled.reason instanceof Error ? keywordSettled.reason.message : String(keywordSettled.reason),
    )
  }

  if (vectorSettled.status === 'rejected' && keywordSettled.status === 'rejected') {
    throw vectorSettled.reason
  }

  const fused = reciprocalRankFusion(
    [
      { chunks: vectorChunks, weight: 1 },
      { chunks: keywordChunks, weight: 1 },
    ],
    { limit: Math.min(totalLimit * 2, MAX_MULTI_DOC_CHUNKS) },
  )

  const reranked = await rerankChunks(question, fused, { strategy: rerank, llm: opts.llm })
  return reranked.slice(0, totalLimit)
}
