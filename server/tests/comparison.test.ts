import { describe, it, expect, vi, afterEach } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { signToken } from '../src/auth/jwt.js'
import { ChunkModel } from '../src/models/Chunk.js'
import { ConversationModel } from '../src/models/Conversation.js'
import { DocumentModel } from '../src/models/Document.js'
import { DocumentComparisonModel } from '../src/models/DocumentComparison.js'
import { QueryLogModel } from '../src/models/QueryLog.js'
import { ReportModel } from '../src/models/Report.js'
import { EvalDatasetModel } from '../src/models/EvalDataset.js'
import { EvalRunModel } from '../src/models/EvalRun.js'
import { cleanupExpiredDemoUploads } from '../src/documents/cleanup.js'
import {
  COMPARISON_STALE_PROCESSING_MS,
  compareChunkSets,
  generateDocumentComparison,
  groundComparisonOutput,
  parseComparisonJson,
  type ChunkRecord,
} from '../src/rag/comparator.js'
import { computeChunksFingerprint } from '../src/rag/summarizer.js'
import type { LlmProvider } from '../src/rag/types.js'

const app = createApp()
const userId = '507f1f77bcf86cd799439011'
const token = signToken({ userId, role: 'user' })
const demoTokenA = signToken({ userId, role: 'user', demoSessionId: 'session-a' })

const leftDocId = '507f1f77bcf86cd799439021'
const rightDocId = '507f1f77bcf86cd799439022'
const leftChunkId = '507f1f77bcf86cd799439031'
const rightChunkId = '507f1f77bcf86cd799439032'
const compId = '507f1f77bcf86cd799439099'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('comparator parsing & strict evidence grounding (F05)', () => {
  it('parses valid 7-section JSON wrapped in markdown fences and rejects invalid JSON', () => {
    const parsed = parseComparisonJson(
      '```json\n{"overview":"Both describe leave policy.","importantChanges":[],"added":[],"removed":[],"modified":[],"limitations":[]}\n```',
    )
    expect(parsed.overview).toBe('Both describe leave policy.')
    expect(() => parseComparisonJson('not json')).toThrow()
    expect(() => parseComparisonJson('{"overview":""}')).toThrow()
  })

  it('rejects cross-document evidence and moves unverified findings into limitations', () => {
    const chunks = new Map<string, ChunkRecord>([
      [leftChunkId, { _id: leftChunkId, documentId: leftDocId, content: 'Old 1-year warranty.', position: 0, pageNumber: 2 }],
      [rightChunkId, { _id: rightChunkId, documentId: rightDocId, content: 'New 2-year warranty.', position: 0, pageNumber: 4 }],
    ])

    const grounded = groundComparisonOutput(
      {
        overview: 'Warranty changed.',
        importantChanges: [
          {
            title: 'Unverified change',
            category: 'policy',
            description: 'No real citation.',
            impact: 'Low',
            leftChunkIds: ['invented'],
            rightChunkIds: [],
          },
        ],
        added: [
          { item: 'Wrong-side addition', description: 'Cited Doc A instead of Doc B.', rightChunkIds: [leftChunkId] },
          { item: 'Valid addition', description: 'Backed by Doc B.', rightChunkIds: [rightChunkId] },
        ],
        removed: [
          { item: 'Valid removal', description: 'Backed by Doc A.', leftChunkIds: [leftChunkId] },
        ],
        modified: [
          {
            topic: 'Missing right citation',
            leftValue: '1 year',
            rightValue: '2 years',
            summary: 'Incomplete.',
            leftChunkIds: [leftChunkId],
            rightChunkIds: [leftChunkId], // cross-doc citation must be rejected
          },
          {
            topic: 'Warranty duration',
            leftValue: '1 year',
            rightValue: '2 years',
            summary: 'Extended from 1 to 2 years.',
            leftChunkIds: [leftChunkId],
            rightChunkIds: [rightChunkId],
          },
        ],
        limitations: [],
      },
      { id: leftDocId, filename: 'v1.pdf' },
      { id: rightDocId, filename: 'v2.pdf' },
      chunks,
    )

    expect(grounded.importantChanges).toHaveLength(0)
    expect(grounded.added.map((a) => a.item)).toEqual(['Valid addition'])
    expect(grounded.removed.map((r) => r.item)).toEqual(['Valid removal'])
    expect(grounded.modified.map((m) => m.topic)).toEqual(['Warranty duration'])
    expect(grounded.modified[0].leftEvidence[0].pageNumber).toBe(2)
    expect(grounded.modified[0].rightEvidence[0].pageNumber).toBe(4)
    expect(grounded.supportingEvidence).toHaveLength(2)
    expect(grounded.limitations.length).toBeGreaterThanOrEqual(3)
  })

  it('uses bounded sequential map-reduce for large documents', async () => {
    const llm: LlmProvider = {
      generate: vi
        .fn()
        .mockResolvedValueOnce(JSON.stringify({ facts: [{ topic: 'Warranty', category: 'number', value: '1 yr', chunkId: leftChunkId }] }))
        .mockResolvedValueOnce(JSON.stringify({ facts: [{ topic: 'Price', category: 'number', value: '$100', chunkId: leftChunkId }] }))
        .mockResolvedValueOnce(JSON.stringify({ facts: [{ topic: 'Warranty', category: 'number', value: '2 yr', chunkId: rightChunkId }] }))
        .mockResolvedValueOnce(JSON.stringify({
          overview: 'Large doc diff.',
          importantChanges: [],
          added: [],
          removed: [],
          modified: [],
          limitations: [],
        })),
    }

    const result = await compareChunkSets(
      {
        id: leftDocId,
        filename: 'a.pdf',
        chunks: [
          { _id: leftChunkId, documentId: leftDocId, content: 'A'.repeat(120), position: 0 },
          { _id: 'c2', documentId: leftDocId, content: 'B'.repeat(120), position: 1 },
        ],
      },
      {
        id: rightDocId,
        filename: 'b.pdf',
        chunks: [{ _id: rightChunkId, documentId: rightDocId, content: 'C'.repeat(80), position: 0 }],
      },
      { llm, maxBatchChars: 150 },
    )

    expect(llm.generate).toHaveBeenCalledTimes(4)
    expect(result.overview).toBe('Large doc diff.')
  })
})

describe('generateDocumentComparison safeguards (F05)', () => {
  it('refuses to save as ready if either document fingerprint changes during processing', async () => {
    vi.spyOn(DocumentComparisonModel, 'findOne').mockReturnValueOnce({
      lean: async () => ({
        _id: compId,
        leftDocumentId: leftDocId,
        rightDocumentId: rightDocId,
        focus: null,
      }),
    } as any)
    vi.spyOn(DocumentModel, 'findOne')
      .mockReturnValueOnce({ select: () => ({ lean: async () => ({ _id: leftDocId, filename: 'a.pdf', status: 'ready', scopeKey: userId }) }) } as any)
      .mockReturnValueOnce({ select: () => ({ lean: async () => ({ _id: rightDocId, filename: 'b.pdf', status: 'ready', scopeKey: userId }) }) } as any)

    vi.spyOn(ChunkModel, 'find')
      // Before
      .mockReturnValueOnce({ sort: () => ({ select: () => ({ lean: async () => [{ _id: leftChunkId, documentId: leftDocId, content: 'Policy 30 days', position: 0 }] }) }) } as any)
      .mockReturnValueOnce({ sort: () => ({ select: () => ({ lean: async () => [{ _id: rightChunkId, documentId: rightDocId, content: 'Policy 60 days', position: 0 }] }) }) } as any)
      // After (left doc changed mid-flight; rawOutput had no chunkIds so fetchVerifiedChunksMap skips DB)
      .mockReturnValueOnce({ sort: () => ({ select: () => ({ lean: async () => [{ position: 0, content: 'Policy 90 days' }] }) }) } as any)
      .mockReturnValueOnce({ sort: () => ({ select: () => ({ lean: async () => [{ position: 0, content: 'Policy 60 days' }] }) }) } as any)

    const updateSpy = vi.spyOn(DocumentComparisonModel, 'findOneAndUpdate').mockResolvedValueOnce(null as any)
    const llm: LlmProvider = {
      generate: vi.fn().mockResolvedValue(JSON.stringify({
        overview: 'Changed.',
        importantChanges: [],
        added: [],
        removed: [],
        modified: [],
        limitations: [],
      })),
    }

    await generateDocumentComparison(compId, 'gen-1', [userId], { llm })

    expect(updateSpy).toHaveBeenCalledWith(
      { _id: compId, generationId: 'gen-1' },
      expect.objectContaining({
        status: 'error',
        error: expect.stringMatching(/changed while the comparison was running/i),
      }),
    )
  })
})

describe('comparisons API routes, security, stale & cleanup (F05)', () => {
  it('returns 400 on invalid or identical document IDs', async () => {
    const invalid = await request(app)
      .post('/api/comparisons')
      .set('Authorization', `Bearer ${token}`)
      .send({ leftDocumentId: 'bad-id', rightDocumentId: rightDocId })
    expect(invalid.status).toBe(400)

    const same = await request(app)
      .post('/api/comparisons')
      .set('Authorization', `Bearer ${token}`)
      .send({ leftDocumentId: leftDocId, rightDocumentId: leftDocId })
    expect(same.status).toBe(400)
  })

  it('returns 404 on cross-user or cross-demo-session document selection', async () => {
    const findSpy = vi.spyOn(DocumentModel, 'findOne')
      .mockReturnValueOnce({ select: () => ({ lean: async () => ({ _id: leftDocId, filename: 'a.pdf', status: 'ready' }) }) } as any)
      .mockReturnValueOnce({ select: () => ({ lean: async () => null }) } as any)

    const res = await request(app)
      .post('/api/comparisons')
      .set('Authorization', `Bearer ${demoTokenA}`)
      .send({ leftDocumentId: leftDocId, rightDocumentId: rightDocId })

    expect(res.status).toBe(404)
    expect(findSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        $or: expect.arrayContaining([
          { isSeed: { $ne: true }, demoSessionId: 'session-a', scopeKey: 'session-a' },
        ]),
      }),
    )
  })

  it('returns 409 when either document is not ready', async () => {
    vi.spyOn(DocumentModel, 'findOne')
      .mockReturnValueOnce({ select: () => ({ lean: async () => ({ _id: leftDocId, filename: 'a.pdf', status: 'ready' }) }) } as any)
      .mockReturnValueOnce({ select: () => ({ lean: async () => ({ _id: rightDocId, filename: 'b.pdf', status: 'processing' }) }) } as any)

    const res = await request(app)
      .post('/api/comparisons')
      .set('Authorization', `Bearer ${token}`)
      .send({ leftDocumentId: leftDocId, rightDocumentId: rightDocId })
    expect(res.status).toBe(409)
  })

  it('distinguishes deleted documents from modified documents on GET /api/comparisons/:id', async () => {
    const rightFp = computeChunksFingerprint([{ position: 0, content: 'Same right doc' }])
    vi.spyOn(DocumentComparisonModel, 'findOne').mockReturnValueOnce({
      lean: async () => ({
        _id: compId,
        leftDocumentId: leftDocId,
        rightDocumentId: rightDocId,
        leftFilename: 'old-a.pdf',
        rightFilename: 'b.pdf',
        leftFingerprint: 'fp-left',
        rightFingerprint: rightFp,
        status: 'ready',
        overview: 'Old overview',
        importantChanges: [],
        added: [],
        removed: [],
        modified: [],
        supportingEvidence: [],
        limitations: [],
      }),
    } as any)
    vi.spyOn(DocumentModel, 'findOne')
      .mockReturnValueOnce({ select: () => ({ lean: async () => null }) } as any) // left deleted
      .mockReturnValueOnce({ select: () => ({ lean: async () => ({ _id: rightDocId, scopeKey: userId, status: 'ready' }) }) } as any)
    vi.spyOn(ChunkModel, 'find').mockReturnValueOnce({
      sort: () => ({ select: () => ({ lean: async () => [{ position: 0, content: 'Same right doc' }] }) }),
    } as any)

    const res = await request(app)
      .get(`/api/comparisons/${compId}`)
      .set('Authorization', `Bearer ${token}`)

    expect(res.status).toBe(200)
    expect(res.body.status).toBe('stale')
    expect(res.body.stale).toBe(true)
    expect(res.body.documentStatus).toEqual({ left: 'deleted', right: 'current' })
  })

  it('recovers timed-out processing comparisons to error on GET', async () => {
    vi.spyOn(DocumentComparisonModel, 'findOne').mockReturnValueOnce({
      lean: async () => ({
        _id: compId,
        leftDocumentId: leftDocId,
        rightDocumentId: rightDocId,
        leftFilename: 'a.pdf',
        rightFilename: 'b.pdf',
        status: 'processing',
        generationId: 'gen-old',
        processingStartedAt: new Date(Date.now() - COMPARISON_STALE_PROCESSING_MS - 10_000),
      }),
    } as any)
    vi.spyOn(DocumentComparisonModel, 'findOneAndUpdate').mockReturnValueOnce({
      lean: async () => ({
        _id: compId,
        leftDocumentId: leftDocId,
        rightDocumentId: rightDocId,
        leftFilename: 'a.pdf',
        rightFilename: 'b.pdf',
        status: 'error',
        error: 'Document comparison timed out. Please retry.',
      }),
    } as any)

    const res = await request(app)
      .get(`/api/comparisons/${compId}`)
      .set('Authorization', `Bearer ${token}`)

    expect(res.status).toBe(200)
    expect(res.body.status).toBe('error')
    expect(res.body.error).toMatch(/timed out/i)
  })

  it('deletes expired demo comparisons during cleanupExpiredDemoUploads', async () => {
    vi.spyOn(DocumentModel, 'find').mockReturnValueOnce({ select: () => ({ lean: async () => [] }) } as any)
    vi.spyOn(ConversationModel, 'find').mockReturnValueOnce({ select: () => ({ lean: async () => [] }) } as any)
    const compDeleteSpy = vi.spyOn(DocumentComparisonModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 2 } as any)
    vi.spyOn(QueryLogModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 0 } as any)
    vi.spyOn(ReportModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 0 } as any)
    vi.spyOn(EvalDatasetModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 0 } as any)
    vi.spyOn(EvalRunModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 0 } as any)

    await cleanupExpiredDemoUploads(new Date())

    expect(compDeleteSpy).toHaveBeenCalledWith(
      expect.objectContaining({ demoSessionId: { $exists: true, $nin: [null, ''] } }),
    )
  })
})
