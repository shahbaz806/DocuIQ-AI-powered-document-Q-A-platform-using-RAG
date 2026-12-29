import { describe, it, expect, vi, afterEach } from 'vitest'
import request from 'supertest'
import { Types } from 'mongoose'
import { createApp } from '../src/app.js'
import { signToken } from '../src/auth/jwt.js'
import * as answerModule from '../src/rag/answer.js'
import { ConversationModel } from '../src/models/Conversation.js'
import { MessageModel } from '../src/models/Message.js'
import {
  buildKeywordFilter,
  keywordSearch,
  MAX_KEYWORD_CANDIDATES,
  reciprocalRankFusion,
  scoreCandidatesBm25,
  tokenizeQuery,
} from '../src/rag/keywordSearch.js'
import { heuristicRerank, llmRerank, rerankChunks } from '../src/rag/reranker.js'
import { retrieve } from '../src/rag/retriever.js'
import type { EmbeddingProvider, LlmProvider, RetrievedChunk } from '../src/rag/types.js'

const app = createApp()
const userId = '507f1f77bcf86cd799439011'
const token = signToken({ userId, role: 'user' })
const doc1 = '507f1f77bcf86cd799439021'
const doc2 = '507f1f77bcf86cd799439022'
const doc3 = '507f1f77bcf86cd799439023'

const stubEmbeddings: EmbeddingProvider = {
  embed: async (texts) => texts.map(() => [0.1, 0.2]),
  embedOne: async () => [0.1, 0.2],
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('keywordSearch and BM25 scoring (F04)', () => {
  it('tokenizes query text, removes stopwords, and escapes regex metacharacters', () => {
    const tokens = tokenizeQuery('What is the warranty policy for C++ units?')
    expect(tokens).toContain('warranty')
    expect(tokens).toContain('policy')
    expect(tokens).toContain('units')
    expect(tokens).not.toContain('what')
    expect(tokens).not.toContain('the')
  })

  it('builds scoped MongoDB keyword filters with scopeKey and documentId', () => {
    const filter = buildKeywordFilter(['warranty', 'period'], [userId], [doc1, doc2])
    expect(filter.scopeKey).toBe(userId)
    expect(filter.documentId).toEqual({
      $in: [new Types.ObjectId(doc1), new Types.ObjectId(doc2)],
    })
    expect(filter.$or).toEqual([
      { content: { $regex: 'warranty', $options: 'i' } },
      { content: { $regex: 'period', $options: 'i' } },
    ])
  })

  it('scores candidates using BM25 and ranks stronger term matches higher', () => {
    const candidates: RetrievedChunk[] = [
      { chunkId: 'c1', documentId: doc1, filename: 'a.pdf', content: 'General overview of shipping times and returns.', score: 0 },
      { chunkId: 'c2', documentId: doc1, filename: 'a.pdf', content: 'Standard warranty warranty period covers robotics defects.', score: 0 },
    ]
    const ranked = scoreCandidatesBm25(['warranty', 'robotics'], candidates)
    expect(ranked).toHaveLength(1)
    expect(ranked[0].chunkId).toBe('c2')
    expect(ranked[0].score).toBeGreaterThan(0)
  })

  it('caps candidateLimit at MAX_KEYWORD_CANDIDATES and preserves F01 page metadata', async () => {
    const findChunksFn = vi.fn().mockResolvedValue([
      { _id: 'k1', documentId: doc1, content: 'Warranty period is 24 months.', position: 2, pageNumber: 3, pageEnd: 4 },
    ])
    const findDocumentsFn = vi.fn().mockResolvedValue([{ _id: doc1, filename: 'manual.pdf' }])

    const results = await keywordSearch('warranty period', {
      k: 5,
      candidateLimit: 999,
      scopeKeys: [userId],
      documentIds: [doc1],
      findChunksFn,
      findDocumentsFn,
    })

    expect(findChunksFn).toHaveBeenCalledWith(expect.any(Object), MAX_KEYWORD_CANDIDATES)
    expect(results[0]).toMatchObject({
      chunkId: 'k1',
      documentId: doc1,
      filename: 'manual.pdf',
      pageNumber: 3,
      pageEnd: 4,
      position: 2,
    })
  })
})

describe('reciprocalRankFusion and reranking (F04)', () => {
  it('merges vector and keyword ranks, boosts shared chunks, and deduplicates', () => {
    const a: RetrievedChunk = { chunkId: 'a', documentId: doc1, filename: 'a.pdf', content: 'A', score: 0.9 }
    const b: RetrievedChunk = { chunkId: 'b', documentId: doc1, filename: 'a.pdf', content: 'B', score: 0.8 }
    const c: RetrievedChunk = { chunkId: 'c', documentId: doc2, filename: 'b.pdf', content: 'C', score: 5.0 }

    const fused = reciprocalRankFusion([
      { chunks: [a, b, a] },
      { chunks: [b, c] },
    ])

    // Chunk 'b' appears in both lists so its RRF sum exceeds 'a' and 'c'
    expect(fused.map((x) => x.chunkId)).toEqual(['b', 'a', 'c'])
  })

  it('heuristicRerank boosts exact phrase and higher token coverage matches', () => {
    const candidates: RetrievedChunk[] = [
      { chunkId: 'c1', documentId: doc1, filename: 'a.pdf', content: 'Policy covers various general items.', score: 0.016 },
      { chunkId: 'c2', documentId: doc1, filename: 'a.pdf', content: 'The legal hold policy overrides standard deletion.', score: 0.015 },
    ]
    const ranked = heuristicRerank('legal hold policy', candidates)
    expect(ranked[0].chunkId).toBe('c2')
  })

  it('llmRerank ignores invented IDs and appends unranked valid candidates', async () => {
    const candidates: RetrievedChunk[] = [
      { chunkId: 'c1', documentId: doc1, filename: 'a.pdf', content: 'First', score: 0.9 },
      { chunkId: 'c2', documentId: doc1, filename: 'a.pdf', content: 'Second', score: 0.8 },
    ]
    const llm: LlmProvider = {
      generate: vi.fn().mockResolvedValue('{"rankedIds":["invented-id","c2","c2"]}'),
    }

    const ranked = await llmRerank('q', candidates, llm)
    expect(ranked.map((c) => c.chunkId)).toEqual(['c2', 'c1'])
  })

  it('rerankChunks falls back to heuristic order when LLM reranker fails or rate limits', async () => {
    const candidates: RetrievedChunk[] = [
      { chunkId: 'c1', documentId: doc1, filename: 'a.pdf', content: 'Unrelated content', score: 0.5 },
      { chunkId: 'c2', documentId: doc1, filename: 'a.pdf', content: 'Exact target phrase here', score: 0.5 },
    ]
    const llm: LlmProvider = {
      generate: vi.fn().mockRejectedValue(Object.assign(new Error('rate limit'), { status: 429 })),
    }

    const ranked = await rerankChunks('exact target phrase', candidates, { strategy: 'llm', llm })
    expect(ranked[0].chunkId).toBe('c2')
  })
})

describe('retrieve modes, fallbacks, and multi-doc hybrid (F04)', () => {
  it('supports keyword-only mode without calling embeddings', async () => {
    const embedSpy = vi.spyOn(stubEmbeddings, 'embedOne')
    const keywordFn = vi.fn().mockResolvedValue([
      { chunkId: 'k1', documentId: doc1, filename: 'a.pdf', content: 'Keyword match', score: 2.5 },
    ])

    const results = await retrieve('keyword match', {
      mode: 'keyword',
      rerank: 'none',
      embeddings: stubEmbeddings,
      scopeKeys: [userId],
      keywordFn,
    })

    expect(embedSpy).not.toHaveBeenCalled()
    expect(results).toHaveLength(1)
    expect(results[0].chunkId).toBe('k1')
  })

  it('falls back to vector results when keyword search fails in hybrid mode', async () => {
    const aggregateFn = vi.fn().mockResolvedValue([
      { _id: 'v1', documentId: doc1, content: 'Vector hit', score: 0.9, document: [{ filename: 'a.pdf' }] },
    ])
    const keywordFn = vi.fn().mockRejectedValue(new Error('keyword DB timeout'))

    const results = await retrieve('vector hit', {
      mode: 'hybrid',
      embeddings: stubEmbeddings,
      scopeKeys: [userId],
      aggregateFn,
      keywordFn,
    })

    expect(results.map((r) => r.chunkId)).toEqual(['v1'])
  })

  it('falls back to keyword results when vector search fails in hybrid mode', async () => {
    const aggregateFn = vi.fn().mockRejectedValue(new Error('vector index error'))
    const keywordFn = vi.fn().mockResolvedValue([
      { chunkId: 'k1', documentId: doc1, filename: 'a.pdf', content: 'Keyword hit', score: 3.1 },
    ])

    const results = await retrieve('keyword hit', {
      mode: 'hybrid',
      embeddings: stubEmbeddings,
      scopeKeys: [userId],
      aggregateFn,
      keywordFn,
    })

    expect(results.map((r) => r.chunkId)).toEqual(['k1'])
  })

  it('runs balanced hybrid retrieval across multiple selected documents (F03 + F04)', async () => {
    const aggregateFn = vi.fn().mockImplementation(async (pipeline: any[]) => {
      const id = String(pipeline[0].$vectorSearch.filter.documentId)
      return [{ _id: `v-${id}`, documentId: id, content: `Vec ${id}`, score: 0.9, document: [{ filename: 'f.pdf' }] }]
    })
    const keywordFn = vi.fn().mockImplementation(async (_q: string, opts: any) => {
      const id = opts.documentIds[0]
      return [{ chunkId: `k-${id}`, documentId: id, filename: 'f.pdf', content: `Key ${id}`, score: 2.0 }]
    })

    const results = await retrieve('policy terms', {
      mode: 'hybrid',
      rerank: 'none',
      k: 6,
      embeddings: stubEmbeddings,
      scopeKeys: [userId],
      documentIds: [doc1, doc2, doc3],
      aggregateFn,
      keywordFn,
    })

    expect(aggregateFn).toHaveBeenCalledTimes(3)
    expect(keywordFn).toHaveBeenCalledTimes(3)
    expect(results).toHaveLength(6)
    expect(new Set(results.map((r) => r.documentId))).toEqual(new Set([doc1, doc2, doc3]))
  })
})

describe('chat API retrieval options validation (F04)', () => {
  it('returns 400 for invalid mode, topK out of range, or invalid rerank', async () => {
    const badMode = await request(app)
      .post('/api/conversations/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ question: 'Hi', retrieval: { mode: 'magic' } })
    expect(badMode.status).toBe(400)

    const badTopK = await request(app)
      .post('/api/conversations/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ question: 'Hi', retrieval: { topK: 99 } })
    expect(badTopK.status).toBe(400)

    const badRerank = await request(app)
      .post('/api/conversations/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ question: 'Hi', retrieval: { rerank: 'cross-encoder' } })
    expect(badRerank.status).toBe(400)
  })

  it('forwards validated retrieval options to answerQuestion', async () => {
    const answerSpy = vi.spyOn(answerModule, 'answerQuestion').mockResolvedValueOnce({
      answer: 'Grounded answer.',
      sources: [],
      grounded: false,
    })
    vi.spyOn(ConversationModel, 'create').mockResolvedValueOnce({
      _id: '507f1f77bcf86cd799439099',
      selectedDocumentIds: [],
    } as any)
    vi.spyOn(MessageModel, 'create')
      .mockResolvedValueOnce({ _id: 'm1' } as any)
      .mockResolvedValueOnce({ _id: 'm2' } as any)
    vi.spyOn(ConversationModel, 'findByIdAndUpdate').mockResolvedValueOnce(null as any)

    const res = await request(app)
      .post('/api/conversations/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({
        question: 'Policy check?',
        retrieval: { mode: 'keyword', topK: 8, rerank: 'none' },
      })

    expect(res.status).toBe(200)
    expect(answerSpy).toHaveBeenCalledWith('Policy check?', {
      scopeKeys: [userId],
      documentIds: undefined,
      retrieval: { mode: 'keyword', topK: 8, rerank: 'none' },
    })
  })
})
