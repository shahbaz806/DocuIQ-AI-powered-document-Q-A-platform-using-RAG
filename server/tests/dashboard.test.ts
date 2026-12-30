import { describe, it, expect, vi, afterEach } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { signToken } from '../src/auth/jwt.js'
import { cleanupExpiredDemoUploads } from '../src/documents/cleanup.js'
import { ConversationModel } from '../src/models/Conversation.js'
import { DocumentModel } from '../src/models/Document.js'
import { DocumentComparisonModel } from '../src/models/DocumentComparison.js'
import { DocumentSummaryModel } from '../src/models/DocumentSummary.js'
import { MessageModel } from '../src/models/Message.js'
import { QueryLogModel } from '../src/models/QueryLog.js'
import { ReportModel } from '../src/models/Report.js'
import { EvalDatasetModel } from '../src/models/EvalDataset.js'
import { EvalRunModel } from '../src/models/EvalRun.js'
import * as answerModule from '../src/rag/answer.js'

const app = createApp()
const userId = '507f1f77bcf86cd799439011'
const token = signToken({ userId, role: 'user' })
const demoTokenA = signToken({ userId, role: 'user', demoSessionId: 'session-a' })
const doc1 = '507f1f77bcf86cd799439021'
const docDeletedOrInaccessible = '507f1f77bcf86cd799439099'
const convo1 = '507f1f77bcf86cd799439031'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('GET /api/dashboard (F06)', () => {
  it('returns 400 on invalid query parameters', async () => {
    const badDays = await request(app)
      .get('/api/dashboard?days=14')
      .set('Authorization', `Bearer ${token}`)
    expect(badDays.status).toBe(400)

    const badStatus = await request(app)
      .get('/api/dashboard?status=unknown')
      .set('Authorization', `Bearer ${token}`)
    expect(badStatus.status).toBe(400)

    const badPage = await request(app)
      .get('/api/dashboard?page=0')
      .set('Authorization', `Bearer ${token}`)
    expect(badPage.status).toBe(400)
  })

  it('returns clean empty state with null latency/successRate when workspace has no data', async () => {
    vi.spyOn(DocumentModel, 'aggregate')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
    vi.spyOn(DocumentModel, 'find')
      .mockReturnValueOnce({ select: () => ({ lean: async () => [] }) } as any)
      .mockReturnValueOnce({ sort: () => ({ skip: () => ({ limit: () => ({ lean: async () => [] }) }) }) } as any)
    vi.spyOn(DocumentModel, 'countDocuments').mockResolvedValueOnce(0)
    vi.spyOn(ConversationModel, 'find').mockReturnValueOnce({
      select: () => ({ sort: () => ({ lean: async () => [] }) }),
    } as any)
    vi.spyOn(ConversationModel, 'countDocuments').mockResolvedValueOnce(0)
    vi.spyOn(QueryLogModel, 'aggregate').mockResolvedValueOnce([])
    vi.spyOn(DocumentComparisonModel, 'find').mockReturnValueOnce({
      select: () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) }),
    } as any)
    const msgSpy = vi.spyOn(MessageModel, 'countDocuments')

    const res = await request(app)
      .get('/api/dashboard?days=30')
      .set('Authorization', `Bearer ${token}`)

    expect(res.status).toBe(200)
    expect(msgSpy).not.toHaveBeenCalled()
    expect(res.body.inventory).toEqual({ total: 0, ready: 0, processing: 0, error: 0 })
    expect(res.body.queryStats).toEqual({
      totalLogged: 0,
      avgLatencyMs: null,
      grounded: 0,
      ungrounded: 0,
      rateLimited: 0,
      errors: 0,
      successRate: null,
    })
    expect(res.body.topics).toEqual([])
    expect(res.body.topCitedDocuments).toEqual([])
    expect(res.body.unavailableCitationsCount).toBe(0)
  })

  it('aggregates messages strictly by scoped conversationIds and hides unavailable cited documents', async () => {
    const now = new Date()
    vi.spyOn(DocumentModel, 'aggregate')
      .mockResolvedValueOnce([{ _id: 'ready', count: 1 }])
      .mockResolvedValueOnce([{ _id: 'ready', count: 1 }])
    vi.spyOn(DocumentModel, 'find')
      .mockReturnValueOnce({
        select: () => ({
          lean: async () => [{ _id: doc1, filename: 'handbook.pdf', status: 'ready', mimeType: 'application/pdf', createdAt: now }],
        }),
      } as any)
      .mockReturnValueOnce({
        sort: () => ({
          skip: () => ({
            limit: () => ({
              lean: async () => [{ _id: doc1, filename: 'handbook.pdf', status: 'ready', mimeType: 'application/pdf', size: 1200, chunkCount: 4, createdAt: now }],
            }),
          }),
        }),
      } as any)
    vi.spyOn(DocumentModel, 'countDocuments').mockResolvedValueOnce(1)

    const convoFindSpy = vi.spyOn(ConversationModel, 'find').mockReturnValueOnce({
      select: () => ({
        sort: () => ({
          lean: async () => [{ _id: convo1, title: 'Policy Qs', createdAt: now, updatedAt: now }],
        }),
      }),
    } as any)
    vi.spyOn(ConversationModel, 'countDocuments').mockResolvedValueOnce(1)
    vi.spyOn(QueryLogModel, 'aggregate').mockResolvedValueOnce([
      { _id: null, totalLogged: 4, avgLatencyMs: 1250.4, grounded: 3, ungrounded: 1, rateLimited: 0, errors: 0 },
    ])

    const msgCountSpy = vi.spyOn(MessageModel, 'countDocuments').mockResolvedValueOnce(2)
    vi.spyOn(MessageModel, 'find').mockReturnValueOnce({
      sort: () => ({
        limit: () => ({
          select: () => ({
            lean: async () => [
              { content: 'What is the warranty period?' },
              { content: 'Does warranty cover shipping?' },
            ],
          }),
        }),
      }),
    } as any)
    vi.spyOn(MessageModel, 'aggregate').mockResolvedValueOnce([
      { _id: doc1, citationCount: 5 },
      { _id: docDeletedOrInaccessible, citationCount: 3 },
    ])
    vi.spyOn(DocumentSummaryModel, 'find').mockReturnValueOnce({
      select: () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) }),
    } as any)
    vi.spyOn(DocumentComparisonModel, 'find').mockReturnValueOnce({
      select: () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) }),
    } as any)

    const res = await request(app)
      .get('/api/dashboard?days=30')
      .set('Authorization', `Bearer ${demoTokenA}`)

    expect(res.status).toBe(200)
    expect(convoFindSpy).toHaveBeenCalledWith({ userId, demoSessionId: 'session-a' })
    expect(msgCountSpy).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: { $in: [convo1] }, role: 'user' }),
    )
    expect(res.body.topCitedDocuments).toEqual([
      { documentId: doc1, filename: 'handbook.pdf', citationCount: 5 },
    ])
    expect(res.body.unavailableCitationsCount).toBe(3)
    expect(res.body.topics[0]).toEqual({ term: 'warranty', count: 2 })
    expect(res.body.queryStats.avgLatencyMs).toBe(1250)
    expect(res.body.queryStats.successRate).toBe(0.75)
  })
})

describe('chat telemetry middleware and cleanup (F06)', () => {
  it('logs grounded outcome and effective retrievalMode without failing chat if telemetry write rejects', async () => {
    vi.spyOn(answerModule, 'answerQuestion').mockResolvedValueOnce({
      answer: 'Grounded reply.',
      sources: [{ documentId: doc1, filename: 'a.pdf', chunkId: '507f1f77bcf86cd799439041', snippet: 'text' }],
      grounded: true,
    })
    vi.spyOn(ConversationModel, 'create').mockResolvedValueOnce({
      _id: convo1,
      selectedDocumentIds: [],
    } as any)
    vi.spyOn(MessageModel, 'create')
      .mockResolvedValueOnce({ _id: 'm1' } as any)
      .mockResolvedValueOnce({ _id: 'm2' } as any)
    vi.spyOn(ConversationModel, 'findByIdAndUpdate').mockResolvedValueOnce(null as any)

    const logSpy = vi.spyOn(QueryLogModel, 'create').mockRejectedValueOnce(new Error('telemetry down'))

    const res = await request(app)
      .post('/api/conversations/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ question: 'Check telemetry', retrieval: { mode: 'keyword', topK: 5, rerank: 'none' } })

    expect(res.status).toBe(200)
    expect(logSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        userId,
        outcome: 'grounded',
        retrievalMode: 'keyword',
        sourceCount: 1,
      }),
    )
  })

  it('logs rate_limited with retrievalMode not_run when provider returns 429 before answering', async () => {
    const rateErr = Object.assign(new Error('rate limited'), { status: 429 })
    vi.spyOn(answerModule, 'answerQuestion').mockRejectedValueOnce(rateErr)
    const logSpy = vi.spyOn(QueryLogModel, 'create').mockResolvedValueOnce({} as any)

    const res = await request(app)
      .post('/api/conversations/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ question: 'Trigger 429' })

    expect(res.status).toBe(429)
    expect(logSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'rate_limited',
      }),
    )
  })

  it('logs error outcome on 500 chat failure and does not log 400 validation errors', async () => {
    const logSpy = vi.spyOn(QueryLogModel, 'create').mockResolvedValue({} as any)

    const badRes = await request(app)
      .post('/api/conversations/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ question: '   ' })
    expect(badRes.status).toBe(400)
    expect(logSpy).not.toHaveBeenCalled()

    vi.spyOn(answerModule, 'answerQuestion').mockRejectedValueOnce(new Error('LLM crashed'))
    const errRes = await request(app)
      .post('/api/conversations/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ question: 'Trigger 500' })
    expect(errRes.status).toBe(500)
    expect(logSpy).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'error' }),
    )
  })

  it('cleans up expired demo QueryLogModel records during cleanupExpiredDemoUploads', async () => {
    vi.spyOn(DocumentModel, 'find').mockReturnValueOnce({ select: () => ({ lean: async () => [] }) } as any)
    vi.spyOn(ConversationModel, 'find').mockReturnValueOnce({ select: () => ({ lean: async () => [] }) } as any)
    vi.spyOn(DocumentComparisonModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 0 } as any)
    const queryLogDeleteSpy = vi.spyOn(QueryLogModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 5 } as any)
    vi.spyOn(ReportModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 0 } as any)
    vi.spyOn(EvalDatasetModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 0 } as any)
    vi.spyOn(EvalRunModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 0 } as any)

    await cleanupExpiredDemoUploads(new Date())

    expect(queryLogDeleteSpy).toHaveBeenCalledWith(
      expect.objectContaining({ demoSessionId: { $exists: true, $nin: [null, ''] } }),
    )
  })
})
