import { describe, it, expect, vi, afterEach } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { signToken } from '../src/auth/jwt.js'
import { DocumentModel } from '../src/models/Document.js'
import { DocumentSummaryModel } from '../src/models/DocumentSummary.js'
import { DocumentComparisonModel } from '../src/models/DocumentComparison.js'
import { QueryLogModel } from '../src/models/QueryLog.js'
import { ReportModel } from '../src/models/Report.js'
import { EvalDatasetModel } from '../src/models/EvalDataset.js'
import { EvalRunModel } from '../src/models/EvalRun.js'
import { ChunkModel } from '../src/models/Chunk.js'
import { ConversationModel } from '../src/models/Conversation.js'
import { cleanupExpiredDemoUploads } from '../src/documents/cleanup.js'
import {
  computeChunksFingerprint,
  generateDocumentSummary,
  groupChunksIntoBatches,
  parseSummaryJson,
  STALE_PROCESSING_MS,
  summarizeChunks,
} from '../src/rag/summarizer.js'
import type { LlmProvider } from '../src/rag/types.js'

const app = createApp()
const token = signToken({ userId: '507f1f77bcf86cd799439011', role: 'user' })
const docId = '507f1f77bcf86cd799439022'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('computeChunksFingerprint', () => {
  it('produces the same fingerprint for identical content regardless of input array order', () => {
    const a = computeChunksFingerprint([
      { position: 0, content: 'First chunk' },
      { position: 1, content: 'Second chunk' },
    ])
    const b = computeChunksFingerprint([
      { position: 1, content: 'Second chunk' },
      { position: 0, content: 'First chunk' },
    ])
    expect(a).toBe(b)
    expect(a).toMatch(/^[a-f0-9]{64}$/)
  })

  it('normalizes CRLF and LF line endings to the same fingerprint', () => {
    const a = computeChunksFingerprint([{ position: 0, content: 'Line 1\r\nLine 2' }])
    const b = computeChunksFingerprint([{ position: 0, content: 'Line 1\nLine 2' }])
    expect(a).toBe(b)
  })

  it('detects same-length content changes', () => {
    const a = computeChunksFingerprint([{ position: 0, content: 'Retention period is 30 days.' }])
    const b = computeChunksFingerprint([{ position: 0, content: 'Retention period is 90 days.' }])
    expect(a).not.toBe(b)
  })
})

describe('summarizeChunks & parseSummaryJson', () => {
  it('parses valid JSON wrapped in markdown fences and preserves empty arrays', () => {
    const parsed = parseSummaryJson(
      '```json\n{"shortSummary":"Short.","detailedSummary":"Detailed.","keyPoints":[],"importantDates":[],"entities":[],"terms":[]}\n```',
    )
    expect(parsed.shortSummary).toBe('Short.')
    expect(parsed.importantDates).toEqual([])
  })

  it('throws on malformed JSON or missing required fields', () => {
    expect(() => parseSummaryJson('not json')).toThrow()
    expect(() => parseSummaryJson('{"shortSummary":"Only short"}')).toThrow()
  })

  it('runs single-pass extraction when chunks fit in one batch', async () => {
    const generate = vi.fn().mockResolvedValue(
      JSON.stringify({
        shortSummary: 'Short overview.',
        detailedSummary: 'Detailed overview.',
        keyPoints: ['Point A'],
        importantDates: [],
        entities: [{ name: 'Acme', type: 'Organization' }],
        terms: [],
      }),
    )
    const llm: LlmProvider = { generate }
    const result = await summarizeChunks([{ position: 0, content: 'Acme policy.' }], 'policy.pdf', llm)

    expect(generate).toHaveBeenCalledTimes(1)
    expect(result.keyPoints).toEqual(['Point A'])
    expect(result.entities).toEqual([{ name: 'Acme', type: 'Organization' }])
  })

  it('runs hierarchical map-reduce when chunks exceed maxBatchChars', async () => {
    const chunks = [
      { position: 0, content: 'A'.repeat(100) },
      { position: 1, content: 'B'.repeat(100) },
      { position: 2, content: 'C'.repeat(100) },
    ]
    expect(groupChunksIntoBatches(chunks, 150)).toHaveLength(3)

    const generate = vi
      .fn()
      .mockResolvedValueOnce(
        JSON.stringify({
          shortSummary: 'Part 1.',
          detailedSummary: 'Part 1 detail.',
          keyPoints: ['K1'],
          importantDates: [],
          entities: [],
          terms: [],
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          shortSummary: 'Part 2.',
          detailedSummary: 'Part 2 detail.',
          keyPoints: ['K2'],
          importantDates: [],
          entities: [],
          terms: [],
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          shortSummary: 'Part 3.',
          detailedSummary: 'Part 3 detail.',
          keyPoints: ['K3'],
          importantDates: [],
          entities: [],
          terms: [],
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          shortSummary: 'Combined short.',
          detailedSummary: 'Combined detailed.',
          keyPoints: ['K1', 'K2', 'K3'],
          importantDates: [],
          entities: [],
          terms: [],
        }),
      )

    const result = await summarizeChunks(chunks, 'large.pdf', { generate }, { maxBatchChars: 150 })
    expect(generate).toHaveBeenCalledTimes(4)
    expect(result.shortSummary).toBe('Combined short.')
    expect(result.keyPoints).toEqual(['K1', 'K2', 'K3'])
  })
})

describe('summary API routes', () => {
  it('returns 400 on invalid document ObjectId or invalid POST body', async () => {
    const getRes = await request(app)
      .get('/api/documents/bad-id/summary')
      .set('Authorization', `Bearer ${token}`)
    expect(getRes.status).toBe(400)

    const postRes = await request(app)
      .post('/api/documents/bad-id/summary')
      .set('Authorization', `Bearer ${token}`)
    expect(postRes.status).toBe(400)

    const badBodyRes = await request(app)
      .post(`/api/documents/${docId}/summary`)
      .set('Authorization', `Bearer ${token}`)
      .send({ regenerate: 'yes' })
    expect(badBodyRes.status).toBe(400)
  })

  it('returns 404 when document is outside caller scope and 409 when document is not ready', async () => {
    vi.spyOn(DocumentModel, 'findOne').mockReturnValueOnce({ lean: async () => null } as any)
    const missingRes = await request(app)
      .get(`/api/documents/${docId}/summary`)
      .set('Authorization', `Bearer ${token}`)
    expect(missingRes.status).toBe(404)

    vi.spyOn(DocumentModel, 'findOne').mockReturnValueOnce({
      lean: async () => ({ _id: docId, filename: 'doc.pdf', status: 'processing', scopeKey: '507f1f77bcf86cd799439011' }),
    } as any)
    const processingRes = await request(app)
      .get(`/api/documents/${docId}/summary`)
      .set('Authorization', `Bearer ${token}`)
    expect(processingRes.status).toBe(409)
  })

  it('returns 200 with status not_generated when no summary exists', async () => {
    vi.spyOn(DocumentModel, 'findOne').mockReturnValueOnce({
      lean: async () => ({ _id: docId, filename: 'legacy.pdf', status: 'ready', scopeKey: '507f1f77bcf86cd799439011' }),
    } as any)
    vi.spyOn(DocumentSummaryModel, 'findOne').mockReturnValueOnce({ lean: async () => null } as any)

    const res = await request(app)
      .get(`/api/documents/${docId}/summary`)
      .set('Authorization', `Bearer ${token}`)

    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      documentId: docId,
      filename: 'legacy.pdf',
      status: 'not_generated',
      stale: false,
      error: null,
      summary: null,
    })
  })

  it('marks a ready summary as stale when same-length chunk content changes', async () => {
    const oldFingerprint = computeChunksFingerprint([{ position: 0, content: 'Policy 30 days' }])
    vi.spyOn(DocumentModel, 'findOne').mockReturnValueOnce({
      lean: async () => ({ _id: docId, filename: 'policy.pdf', status: 'ready', scopeKey: '507f1f77bcf86cd799439011' }),
    } as any)
    vi.spyOn(DocumentSummaryModel, 'findOne').mockReturnValueOnce({
      lean: async () => ({
        _id: 'sum1',
        documentId: docId,
        status: 'ready',
        sourceChunkCount: 1,
        sourceFingerprint: oldFingerprint,
        shortSummary: 'Old short.',
        detailedSummary: 'Old detailed.',
        keyPoints: [],
        importantDates: [],
        entities: [],
        terms: [],
        generatedAt: new Date().toISOString(),
      }),
    } as any)
    vi.spyOn(ChunkModel, 'find').mockReturnValueOnce({
      sort: () => ({
        select: () => ({
          lean: async () => [{ position: 0, content: 'Policy 90 days' }],
        }),
      }),
    } as any)

    const res = await request(app)
      .get(`/api/documents/${docId}/summary`)
      .set('Authorization', `Bearer ${token}`)

    expect(res.status).toBe(200)
    expect(res.body.status).toBe('stale')
    expect(res.body.stale).toBe(true)
  })

  it('recovers timed-out processing summaries to error on GET', async () => {
    const timedOutDate = new Date(Date.now() - STALE_PROCESSING_MS - 10_000)
    vi.spyOn(DocumentModel, 'findOne').mockReturnValueOnce({
      lean: async () => ({ _id: docId, filename: 'doc.pdf', status: 'ready', scopeKey: '507f1f77bcf86cd799439011' }),
    } as any)
    vi.spyOn(DocumentSummaryModel, 'findOne').mockReturnValueOnce({
      lean: async () => ({
        _id: 'sum1',
        documentId: docId,
        status: 'processing',
        generationId: 'gen-1',
        processingStartedAt: timedOutDate,
      }),
    } as any)
    vi.spyOn(DocumentSummaryModel, 'findOneAndUpdate').mockReturnValueOnce({
      lean: async () => ({
        _id: 'sum1',
        status: 'error',
        error: 'Summary generation timed out. Please retry.',
      }),
    } as any)

    const res = await request(app)
      .get(`/api/documents/${docId}/summary`)
      .set('Authorization', `Bearer ${token}`)

    expect(res.status).toBe(200)
    expect(res.body.status).toBe('error')
    expect(res.body.error).toMatch(/timed out/i)
  })

  it('prevents duplicate simultaneous generation when a job is already processing', async () => {
    vi.spyOn(DocumentModel, 'findOne').mockReturnValueOnce({
      lean: async () => ({
        _id: docId,
        filename: 'doc.pdf',
        status: 'ready',
        uploadedBy: '507f1f77bcf86cd799439011',
        scopeKey: '507f1f77bcf86cd799439011',
      }),
    } as any)
    vi.spyOn(DocumentSummaryModel, 'findOneAndUpdate').mockResolvedValueOnce(null as any)
    vi.spyOn(DocumentSummaryModel, 'findOne').mockReturnValueOnce({
      lean: async () => ({ _id: 'sum1', status: 'processing' }),
    } as any)

    const res = await request(app)
      .post(`/api/documents/${docId}/summary`)
      .set('Authorization', `Bearer ${token}`)
      .send({ regenerate: true })

    expect(res.status).toBe(202)
    expect(res.body.status).toBe('processing')
  })

  it('prevents late-generation jobs from overwriting a newer summary via generationId filter', async () => {
    vi.spyOn(DocumentModel, 'findOne').mockReturnValueOnce({
      select: () => ({
        lean: async () => ({ _id: docId, filename: 'doc.pdf', status: 'ready' }),
      }),
    } as any)
    vi.spyOn(ChunkModel, 'find').mockReturnValueOnce({
      sort: () => ({
        select: () => ({
          lean: async () => [{ position: 0, content: 'Grounded text.' }],
        }),
      }),
    } as any)
    const updateSpy = vi.spyOn(DocumentSummaryModel, 'findOneAndUpdate').mockResolvedValueOnce(null as any)

    const llm: LlmProvider = {
      generate: vi.fn().mockResolvedValue(
        JSON.stringify({
          shortSummary: 'Late short.',
          detailedSummary: 'Late detailed.',
          keyPoints: [],
          importantDates: [],
          entities: [],
          terms: [],
        }),
      ),
    }

    await generateDocumentSummary(docId, '507f1f77bcf86cd799439011', 'gen-old', { llm })

    expect(updateSpy).toHaveBeenCalledWith(
      { documentId: docId, generationId: 'gen-old' },
      expect.objectContaining({ status: 'ready', shortSummary: 'Late short.' }),
    )
  })

  it('handles concurrent first-time POST E11000 duplicate-key race safely', async () => {
    vi.spyOn(DocumentModel, 'findOne').mockReturnValueOnce({
      lean: async () => ({
        _id: docId,
        filename: 'doc.pdf',
        status: 'ready',
        uploadedBy: '507f1f77bcf86cd799439011',
        scopeKey: '507f1f77bcf86cd799439011',
      }),
    } as any)
    vi.spyOn(DocumentSummaryModel, 'findOneAndUpdate').mockResolvedValueOnce(null as any)
    vi.spyOn(DocumentSummaryModel, 'findOne').mockReturnValue({
      lean: async () => null,
    } as any)
    const dupErr = Object.assign(new Error('E11000 duplicate key'), { code: 11000 })
    vi.spyOn(DocumentSummaryModel, 'create').mockRejectedValueOnce(dupErr)

    const res = await request(app)
      .post(`/api/documents/${docId}/summary`)
      .set('Authorization', `Bearer ${token}`)
      .send({})

    expect(res.status).toBe(202)
    expect(res.body.status).toBe('processing')
  })

  it('deletes associated DocumentSummaryModel when DELETE /api/documents/:id is called', async () => {
    const deleteDocSpy = vi.fn().mockResolvedValue({ deletedCount: 1 })
    vi.spyOn(DocumentModel, 'findOne').mockResolvedValueOnce({
      _id: docId,
      deleteOne: deleteDocSpy,
    } as any)
    const chunkDeleteSpy = vi.spyOn(ChunkModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 2 } as any)
    const summaryDeleteSpy = vi.spyOn(DocumentSummaryModel, 'deleteOne').mockResolvedValueOnce({ deletedCount: 1 } as any)

    const res = await request(app)
      .delete(`/api/documents/${docId}`)
      .set('Authorization', `Bearer ${token}`)

    expect(res.status).toBe(200)
    expect(chunkDeleteSpy).toHaveBeenCalledWith({ documentId: docId })
    expect(summaryDeleteSpy).toHaveBeenCalledWith({ documentId: docId })
    expect(deleteDocSpy).toHaveBeenCalled()
  })

  it('deletes expired demo summaries during cleanupExpiredDemoUploads', async () => {
    vi.spyOn(DocumentModel, 'find').mockReturnValueOnce({
      select: () => ({
        lean: async () => [{ _id: 'expired-doc-1' }],
      }),
    } as any)
    const chunkDeleteSpy = vi.spyOn(ChunkModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 3 } as any)
    const summaryDeleteSpy = vi.spyOn(DocumentSummaryModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 1 } as any)
    vi.spyOn(DocumentModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 1 } as any)
    vi.spyOn(ConversationModel, 'find').mockReturnValueOnce({
      select: () => ({
        lean: async () => [],
      }),
    } as any)
    vi.spyOn(DocumentComparisonModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 0 } as any)
    vi.spyOn(QueryLogModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 0 } as any)
    vi.spyOn(ReportModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 0 } as any)
    vi.spyOn(EvalDatasetModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 0 } as any)
    vi.spyOn(EvalRunModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 0 } as any)

    await cleanupExpiredDemoUploads(new Date())

    expect(chunkDeleteSpy).toHaveBeenCalledWith({ documentId: { $in: ['expired-doc-1'] } })
    expect(summaryDeleteSpy).toHaveBeenCalledWith({ documentId: { $in: ['expired-doc-1'] } })
  })

  it('enforces cross-demo-session isolation on GET and POST summary', async () => {
    const demoTokenA = signToken({
      userId: '507f1f77bcf86cd799439011',
      role: 'user',
      demoSessionId: 'session-a',
    })

    const docFindSpy = vi.spyOn(DocumentModel, 'findOne').mockReturnValue({
      lean: async () => null,
    } as any)

    const getRes = await request(app)
      .get(`/api/documents/${docId}/summary`)
      .set('Authorization', `Bearer ${demoTokenA}`)
    expect(getRes.status).toBe(404)

    const postRes = await request(app)
      .post(`/api/documents/${docId}/summary`)
      .set('Authorization', `Bearer ${demoTokenA}`)
      .send({})
    expect(postRes.status).toBe(404)

    expect(docFindSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: docId,
        $or: expect.arrayContaining([
          { isSeed: { $ne: true }, demoSessionId: 'session-a', scopeKey: 'session-a' },
        ]),
      }),
    )
  })
})
