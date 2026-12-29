import { describe, it, expect, vi, afterEach } from 'vitest'
import request from 'supertest'
import { Types } from 'mongoose'
import { createApp } from '../src/app.js'
import { signToken } from '../src/auth/jwt.js'
import { DocumentModel } from '../src/models/Document.js'
import { ConversationModel } from '../src/models/Conversation.js'
import { ChunkModel } from '../src/models/Chunk.js'
import { MessageModel } from '../src/models/Message.js'
import * as answerModule from '../src/rag/answer.js'
import { buildVectorPipeline, mergeAndRankChunks, retrieve } from '../src/rag/retriever.js'
import { buildGroundedPrompt, NO_CONTEXT_RESPONSE } from '../src/rag/prompt.js'
import type { EmbeddingProvider, LlmProvider, RetrievedChunk } from '../src/rag/types.js'

const app = createApp()
const userId = '507f1f77bcf86cd799439011'
const token = signToken({ userId, role: 'user' })
const demoTokenA = signToken({ userId, role: 'user', demoSessionId: 'session-a' })

const doc1 = '507f1f77bcf86cd799439021'
const doc2 = '507f1f77bcf86cd799439022'
const doc3 = '507f1f77bcf86cd799439023'
const doc4 = '507f1f77bcf86cd799439024'
const doc5 = '507f1f77bcf86cd799439025'
const doc6 = '507f1f77bcf86cd799439026'

const stubEmbeddings: EmbeddingProvider = {
  embed: async (texts) => texts.map(() => [0.1, 0.2]),
  embedOne: async () => [0.1, 0.2],
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('multi-document retrieval (F03)', () => {
  it('filters $vectorSearch by both scopeKey and documentId', () => {
    const pipeline = buildVectorPipeline([0.1, 0.2], 4, ['user-a'], [doc1])
    const stage = pipeline[0] as any
    expect(stage.$vectorSearch.filter).toEqual({
      scopeKey: 'user-a',
      documentId: new Types.ObjectId(doc1),
    })
  })

  it('runs balanced per-document retrieval and deduplicates/ranks chunks', async () => {
    const aggregateFn = vi.fn().mockImplementation(async (pipeline: any[]) => {
      const targetDocId = String(pipeline[0].$vectorSearch.filter.documentId)
      if (targetDocId === doc1) {
        return [
          { _id: 'c1', documentId: doc1, content: 'Doc 1 fact A', score: 0.92, document: [{ filename: 'a.pdf' }] },
          { _id: 'c-dup', documentId: doc1, content: 'Shared chunk', score: 0.7, document: [{ filename: 'a.pdf' }] },
        ]
      }
      return [
        { _id: 'c2', documentId: doc2, content: 'Doc 2 fact B', score: 0.89, document: [{ filename: 'b.pdf' }] },
        { _id: 'c-dup', documentId: doc2, content: 'Shared chunk', score: 0.85, document: [{ filename: 'b.pdf' }] },
      ]
    })

    const results = await retrieve('Compare policies', {
      mode: 'vector',
      rerank: 'none',
      embeddings: stubEmbeddings,
      scopeKeys: [userId],
      documentIds: [doc1, doc2],
      aggregateFn,
    })

    expect(aggregateFn).toHaveBeenCalledTimes(2)
    expect(results.map((r) => r.chunkId)).toEqual(['c1', 'c2', 'c-dup'])
    expect(results.find((r) => r.chunkId === 'c-dup')?.score).toBe(0.85)
  })

  it('deduplicates and limits merged chunks', () => {
    const chunks: RetrievedChunk[] = [
      { chunkId: 'c1', documentId: doc1, filename: 'a.pdf', content: 'A', score: 0.5 },
      { chunkId: 'c1', documentId: doc1, filename: 'a.pdf', content: 'A', score: 0.9 },
      { chunkId: 'c2', documentId: doc2, filename: 'b.pdf', content: 'B', score: 0.8 },
      { chunkId: 'c3', documentId: doc3, filename: 'c.pdf', content: 'C', score: 0.7 },
    ]
    const merged = mergeAndRankChunks(chunks, 2)
    expect(merged.map((c) => c.chunkId)).toEqual(['c1', 'c2'])
    expect(merged[0].score).toBe(0.9)
  })
})

describe('multi-document prompt and citation enforcement (F03)', () => {
  it('adds source-attribution and conflict-surfacing rules for multiple documents', () => {
    const prompt = buildGroundedPrompt(
      'What is the warranty period?',
      [
        { chunkId: 'c1', documentId: doc1, filename: 'manual-v1.pdf', content: 'Warranty is 1 year.', score: 0.9, pageNumber: 2 },
        { chunkId: 'c2', documentId: doc2, filename: 'manual-v2.pdf', content: 'Warranty is 2 years.', score: 0.88, pageNumber: 4 },
      ],
      { multiDoc: true },
    )
    expect(prompt).toContain('[Source 1: manual-v1.pdf, p. 2]')
    expect(prompt).toContain('[Source 2: manual-v2.pdf, p. 4]')
    expect(prompt).toMatch(/conflicting information/i)
    expect(prompt).toMatch(/attribute each claim/i)
  })

  it('rejects citations belonging to documents outside allowedDocumentIds', async () => {
    vi.spyOn(ChunkModel, 'find').mockReturnValueOnce({
      select: () => ({
        lean: async () => [
          { _id: '507f1f77bcf86cd799439031', documentId: doc1, pageNumber: 1, pageEnd: null, position: 0 },
          { _id: '507f1f77bcf86cd799439032', documentId: doc2, pageNumber: 2, pageEnd: null, position: 1 },
        ],
      }),
    } as any)

    const verified = await answerModule.verifyCitationsInDb(
      [
        { documentId: doc1, filename: 'a.pdf', chunkId: '507f1f77bcf86cd799439031', snippet: 'A' },
        { documentId: doc2, filename: 'b.pdf', chunkId: '507f1f77bcf86cd799439032', snippet: 'B' },
      ],
      [userId],
      [doc1],
    )

    expect(verified).toHaveLength(1)
    expect(verified[0].documentId).toBe(doc1)
  })

  it('returns NO_CONTEXT_RESPONSE when retrieval across selected documents is empty', async () => {
    const llm: LlmProvider = { generate: vi.fn() }
    const result = await answerModule.answerQuestion('Missing info?', {
      retrieveFn: async () => [],
      llm,
      scopeKeys: [userId],
      documentIds: [doc1, doc2],
    })
    expect(llm.generate).not.toHaveBeenCalled()
    expect(result).toEqual({ answer: NO_CONTEXT_RESPONSE, sources: [], grounded: false })
  })
})

describe('multi-document chat API validation and persistence (F03)', () => {
  it('returns 400 when more than 5 unique documentIds are provided', async () => {
    const res = await request(app)
      .post('/api/conversations/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ question: 'Compare', documentIds: [doc1, doc2, doc3, doc4, doc5, doc6] })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/5/)
  })

  it('returns 400 when any documentId is not a valid ObjectId', async () => {
    const res = await request(app)
      .post('/api/conversations/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ question: 'Compare', documentIds: [doc1, 'not-an-id'] })
    expect(res.status).toBe(400)
  })

  it('deduplicates duplicate documentIds and persists selectedDocumentIds on new conversation', async () => {
    vi.spyOn(DocumentModel, 'find').mockReturnValueOnce({
      select: () => ({
        lean: async () => [
          { _id: doc1, status: 'ready' },
          { _id: doc2, status: 'ready' },
        ],
      }),
    } as any)
    vi.spyOn(answerModule, 'answerQuestion').mockResolvedValueOnce({
      answer: 'Both documents agree.',
      sources: [{ documentId: doc1, filename: 'a.pdf', chunkId: '507f1f77bcf86cd799439031', snippet: 'Agreed' }],
      grounded: true,
    })
    const createConvoSpy = vi.spyOn(ConversationModel, 'create').mockResolvedValueOnce({
      _id: '507f1f77bcf86cd799439099',
      selectedDocumentIds: [doc1, doc2],
    } as any)
    vi.spyOn(MessageModel, 'create')
      .mockResolvedValueOnce({ _id: 'm1' } as any)
      .mockResolvedValueOnce({ _id: 'm2' } as any)
    vi.spyOn(ConversationModel, 'findByIdAndUpdate').mockResolvedValueOnce(null as any)

    const res = await request(app)
      .post('/api/conversations/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ question: 'Compare', documentIds: [doc1, doc1, doc2, doc2, doc1, doc2] })

    expect(res.status).toBe(200)
    expect(res.body.selectedDocumentIds).toEqual([doc1, doc2])
    expect(createConvoSpy).toHaveBeenCalledWith(
      expect.objectContaining({ selectedDocumentIds: [doc1, doc2] }),
    )
  })

  it('returns 404 when a selected document is outside user or demo-session scope', async () => {
    const docFindSpy = vi.spyOn(DocumentModel, 'find').mockReturnValueOnce({
      select: () => ({
        lean: async () => [{ _id: doc1, status: 'ready' }],
      }),
    } as any)

    const res = await request(app)
      .post('/api/conversations/chat')
      .set('Authorization', `Bearer ${demoTokenA}`)
      .send({ question: 'Secret?', documentIds: [doc1, doc2] })

    expect(res.status).toBe(404)
    expect(docFindSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        $or: expect.arrayContaining([
          { isSeed: { $ne: true }, demoSessionId: 'session-a', scopeKey: 'session-a' },
        ]),
      }),
    )
  })

  it('returns 409 when any selected document is still processing or in error state', async () => {
    vi.spyOn(DocumentModel, 'find').mockReturnValueOnce({
      select: () => ({
        lean: async () => [
          { _id: doc1, status: 'ready' },
          { _id: doc2, status: 'processing' },
        ],
      }),
    } as any)

    const res = await request(app)
      .post('/api/conversations/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ question: 'Compare', documentIds: [doc1, doc2] })
    expect(res.status).toBe(409)
  })

  it('restores selectedDocumentIds on GET /api/conversations/:id and defaults legacy chats to []', async () => {
    vi.spyOn(ConversationModel, 'findOne').mockReturnValueOnce({
      lean: async () => ({
        _id: '507f1f77bcf86cd799439099',
        title: 'Multi-doc',
        selectedDocumentIds: [doc1, doc2],
      }),
    } as any)
    vi.spyOn(MessageModel, 'find').mockReturnValueOnce({
      sort: () => ({ lean: async () => [] }),
    } as any)

    const res = await request(app)
      .get('/api/conversations/507f1f77bcf86cd799439099')
      .set('Authorization', `Bearer ${token}`)
    expect(res.status).toBe(200)
    expect(res.body.selectedDocumentIds).toEqual([doc1, doc2])

    vi.spyOn(ConversationModel, 'findOne').mockReturnValueOnce({
      lean: async () => ({
        _id: '507f1f77bcf86cd799439098',
        title: 'Legacy',
      }),
    } as any)
    vi.spyOn(MessageModel, 'find').mockReturnValueOnce({
      sort: () => ({ lean: async () => [] }),
    } as any)

    const legacyRes = await request(app)
      .get('/api/conversations/507f1f77bcf86cd799439098')
      .set('Authorization', `Bearer ${token}`)
    expect(legacyRes.status).toBe(200)
    expect(legacyRes.body.selectedDocumentIds).toEqual([])
  })

  it('preserves unfiltered chat regression when documentIds is omitted', async () => {
    const docFindSpy = vi.spyOn(DocumentModel, 'find')
    const answerSpy = vi.spyOn(answerModule, 'answerQuestion').mockResolvedValueOnce({
      answer: 'Normal answer.',
      sources: [],
      grounded: false,
    })
    vi.spyOn(ConversationModel, 'create').mockResolvedValueOnce({
      _id: '507f1f77bcf86cd799439097',
      selectedDocumentIds: [],
    } as any)
    vi.spyOn(MessageModel, 'create')
      .mockResolvedValueOnce({ _id: 'm1' } as any)
      .mockResolvedValueOnce({ _id: 'm2' } as any)
    vi.spyOn(ConversationModel, 'findByIdAndUpdate').mockResolvedValueOnce(null as any)

    const res = await request(app)
      .post('/api/conversations/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ question: 'Normal question?' })

    expect(res.status).toBe(200)
    expect(docFindSpy).not.toHaveBeenCalled()
    expect(answerSpy).toHaveBeenCalledWith('Normal question?', {
      scopeKeys: [userId],
      documentIds: undefined,
    })
    expect(res.body.selectedDocumentIds).toEqual([])
  })
})
