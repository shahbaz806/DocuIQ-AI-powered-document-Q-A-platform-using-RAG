import { randomUUID } from 'node:crypto'
import { Router } from 'express'
import { Types } from 'mongoose'
import multer from 'multer'
import { z } from 'zod'
import { DocumentModel } from '../models/Document.js'
import { DocumentSummaryModel } from '../models/DocumentSummary.js'
import { ChunkModel } from '../models/Chunk.js'
import { requireAuth } from '../auth/middleware.js'
import { ingestDocument } from './ingest.js'
import { SUPPORTED_MIME_TYPES, MAX_FILE_BYTES } from './parse.js'
import {
  buildDocumentScope,
  buildOwnDemoDocumentScope,
  DEMO_MAX_DOCUMENTS,
  DEMO_MAX_FILE_BYTES,
  isDemoSession,
  isOwnedDemoDocument,
  requireUploadAccess,
  DEMO_SEED_SCOPE_KEY,
} from './scope.js'
import { summaryRateLimiter, uploadRateLimiter } from '../config/rateLimit.js'
import {
  computeChunksFingerprint,
  generateDocumentSummary,
  STALE_PROCESSING_MS,
} from '../rag/summarizer.js'

export const documentsRouter = Router()

const MAX_PREVIEW_CHARACTERS = 300_000

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES },
})

function buildPreviewWindow<T extends { _id: unknown; content: string }>(
  chunks: T[],
  targetChunkId?: string,
): { windowChunks: T[]; truncated: boolean; targetChunkFound: boolean } {
  const totalChars = chunks.reduce((sum, c, idx) => sum + c.content.length + (idx > 0 ? 2 : 0), 0)
  const targetIdx = targetChunkId ? chunks.findIndex((c) => String(c._id) === targetChunkId) : -1
  const targetChunkFound = targetChunkId ? targetIdx !== -1 : true

  if (totalChars <= MAX_PREVIEW_CHARACTERS) {
    return { windowChunks: chunks, truncated: false, targetChunkFound }
  }

  if (targetIdx === -1) {
    const windowChunks: T[] = []
    let chars = 0
    for (const chunk of chunks) {
      const added = chunk.content.length + (windowChunks.length > 0 ? 2 : 0)
      if (windowChunks.length > 0 && chars + added > MAX_PREVIEW_CHARACTERS) break
      windowChunks.push(chunk)
      chars += added
    }
    return { windowChunks, truncated: true, targetChunkFound }
  }

  // Center the 300,000-char window around the cited chunk so citations deep
  // inside large documents are always included and highlightable.
  let left = targetIdx
  let right = targetIdx
  let chars = chunks[targetIdx].content.length

  while (left > 0 || right < chunks.length - 1) {
    let expanded = false
    if (left > 0) {
      const nextLeftChars = chunks[left - 1].content.length + 2
      if (chars + nextLeftChars <= MAX_PREVIEW_CHARACTERS) {
        left -= 1
        chars += nextLeftChars
        expanded = true
      }
    }
    if (right < chunks.length - 1) {
      const nextRightChars = chunks[right + 1].content.length + 2
      if (chars + nextRightChars <= MAX_PREVIEW_CHARACTERS) {
        right += 1
        chars += nextRightChars
        expanded = true
      }
    }
    if (!expanded) break
  }

  return {
    windowChunks: chunks.slice(left, right + 1),
    truncated: left > 0 || right < chunks.length - 1,
    targetChunkFound: true,
  }
}

documentsRouter.get('/', requireAuth, async (req, res) => {
  const docs = await DocumentModel.find(buildDocumentScope(req.user) as any).sort({ createdAt: -1 }).lean()
  res.json(docs.map((d) => ({
    id: String(d._id),
    filename: d.filename,
    status: d.status,
    error: d.error ?? null,
    chunkCount: d.chunkCount,
    size: d.size,
    createdAt: d.createdAt,
    owned: isOwnedDemoDocument(d, req.user),
  })))
})

documentsRouter.get('/:id/preview', requireAuth, async (req, res) => {
  if (!Types.ObjectId.isValid(String(req.params.id))) {
    return res.status(400).json({ error: 'Invalid document ID.' })
  }
  const targetChunkId = typeof req.query.chunkId === 'string' && req.query.chunkId.trim()
    ? req.query.chunkId.trim()
    : undefined
  if (targetChunkId && !Types.ObjectId.isValid(targetChunkId)) {
    return res.status(400).json({ error: 'Invalid chunk ID.' })
  }

  const doc = await DocumentModel.findOne({ _id: req.params.id, ...buildDocumentScope(req.user) } as any).lean()
  if (!doc) return res.status(404).json({ error: 'Document not found.' })

  if (doc.status !== 'ready') {
    return res.status(409).json({ error: doc.status === 'processing' ? 'This document is still being processed.' : doc.error ?? 'This document could not be previewed.' })
  }

  const chunks = await ChunkModel.find({ documentId: doc._id, scopeKey: doc.scopeKey })
    .sort({ position: 1 })
    .select({ _id: 1, content: 1, position: 1, pageNumber: 1, pageEnd: 1 })
    .lean()

  const { windowChunks, truncated, targetChunkFound } = buildPreviewWindow(chunks, targetChunkId)
  const text = windowChunks.map((chunk) => chunk.content).join('\n\n').slice(0, MAX_PREVIEW_CHARACTERS)
  const hasPageNumbers = chunks.some((chunk) => typeof chunk.pageNumber === 'number')

  res.json({
    id: String(doc._id),
    filename: doc.filename,
    status: doc.status,
    text,
    truncated,
    hasPageNumbers,
    targetChunkFound,
    chunks: windowChunks.map((chunk) => ({
      chunkId: String(chunk._id),
      position: chunk.position,
      pageNumber: chunk.pageNumber ?? null,
      pageEnd: chunk.pageEnd ?? null,
      content: chunk.content,
    })),
  })
})

documentsRouter.get('/:id/status', requireAuth, async (req, res) => {
  if (!Types.ObjectId.isValid(String(req.params.id))) {
    return res.status(400).json({ error: 'Invalid document ID.' })
  }
  const doc = await DocumentModel.findOne({ _id: req.params.id, ...buildDocumentScope(req.user) } as any).lean()
  if (!doc) return res.status(404).json({ error: 'Document not found.' })
  res.json({ id: String(doc._id), status: doc.status, error: doc.error ?? null, chunkCount: doc.chunkCount })
})

const summaryRequestSchema = z.object({
  regenerate: z.boolean().optional(),
})

function formatSummaryPayload(summary: any) {
  return {
    shortSummary: summary.shortSummary,
    detailedSummary: summary.detailedSummary,
    keyPoints: summary.keyPoints ?? [],
    importantDates: (summary.importantDates ?? []).map((d: any) => ({ date: d.date, context: d.context })),
    entities: (summary.entities ?? []).map((e: any) => ({ name: e.name, type: e.type })),
    terms: (summary.terms ?? []).map((t: any) => ({ term: t.term, definition: t.definition })),
    sourceChunkCount: summary.sourceChunkCount,
    generatedAt: summary.generatedAt,
  }
}

documentsRouter.get('/:id/summary', requireAuth, async (req, res) => {
  if (!Types.ObjectId.isValid(String(req.params.id))) {
    return res.status(400).json({ error: 'Invalid document ID.' })
  }

  const doc = await DocumentModel.findOne({ _id: req.params.id, ...buildDocumentScope(req.user) } as any).lean()
  if (!doc) return res.status(404).json({ error: 'Document not found.' })

  if (doc.status !== 'ready') {
    return res.status(409).json({
      error: doc.status === 'processing'
        ? 'This document is still being processed.'
        : doc.error ?? 'This document could not be summarized.',
    })
  }

  const summary = await DocumentSummaryModel.findOne({ documentId: doc._id }).lean()
  if (!summary) {
    return res.json({
      documentId: String(doc._id),
      filename: doc.filename,
      status: 'not_generated',
      stale: false,
      error: null,
      summary: null,
    })
  }

  if (summary.status === 'processing') {
    const startedAt = summary.processingStartedAt ? new Date(summary.processingStartedAt).getTime() : 0
    if (Date.now() - startedAt > STALE_PROCESSING_MS) {
      const recovered = await DocumentSummaryModel.findOneAndUpdate(
        { _id: summary._id, status: 'processing', generationId: summary.generationId },
        { $set: { status: 'error', error: 'Summary generation timed out. Please retry.' } },
        { new: true },
      ).lean()
      if (recovered && recovered.status === 'error') {
        return res.json({
          documentId: String(doc._id),
          filename: doc.filename,
          status: 'error',
          stale: false,
          error: recovered.error,
          summary: null,
        })
      }
    }
    return res.json({
      documentId: String(doc._id),
      filename: doc.filename,
      status: 'processing',
      stale: false,
      error: null,
      summary: null,
    })
  }

  if (summary.status === 'error') {
    return res.json({
      documentId: String(doc._id),
      filename: doc.filename,
      status: 'error',
      stale: false,
      error: summary.error ?? 'Summary generation failed.',
      summary: null,
    })
  }

  const chunks = await ChunkModel.find({ documentId: doc._id, scopeKey: doc.scopeKey })
    .sort({ position: 1 })
    .select({ position: 1, content: 1, _id: 0 })
    .lean()
  const currentFingerprint = computeChunksFingerprint(chunks)
  const stale = summary.sourceChunkCount !== chunks.length || summary.sourceFingerprint !== currentFingerprint

  res.json({
    documentId: String(doc._id),
    filename: doc.filename,
    status: stale ? 'stale' : 'ready',
    stale,
    error: null,
    summary: formatSummaryPayload(summary),
  })
})

documentsRouter.post('/:id/summary', requireAuth, summaryRateLimiter, async (req, res) => {
  if (!Types.ObjectId.isValid(String(req.params.id))) {
    return res.status(400).json({ error: 'Invalid document ID.' })
  }

  const parsedBody = summaryRequestSchema.safeParse(req.body ?? {})
  if (!parsedBody.success) {
    return res.status(400).json({ error: 'Invalid request body.' })
  }
  const regenerate = parsedBody.data.regenerate === true

  const doc = await DocumentModel.findOne({ _id: req.params.id, ...buildDocumentScope(req.user) } as any).lean()
  if (!doc) return res.status(404).json({ error: 'Document not found.' })

  if (doc.status !== 'ready') {
    return res.status(409).json({
      error: doc.status === 'processing'
        ? 'This document is still being processed.'
        : doc.error ?? 'This document could not be summarized.',
    })
  }

  if (!regenerate) {
    const existing = await DocumentSummaryModel.findOne({ documentId: doc._id }).lean()
    if (existing && existing.status === 'ready') {
      const chunks = await ChunkModel.find({ documentId: doc._id, scopeKey: doc.scopeKey })
        .sort({ position: 1 })
        .select({ position: 1, content: 1, _id: 0 })
        .lean()
      const currentFingerprint = computeChunksFingerprint(chunks)
      const stale = existing.sourceChunkCount !== chunks.length || existing.sourceFingerprint !== currentFingerprint
      if (!stale) {
        return res.json({
          documentId: String(doc._id),
          filename: doc.filename,
          status: 'ready',
          stale: false,
          error: null,
          summary: formatSummaryPayload(existing),
        })
      }
    }
  }

  const generationId = randomUUID()
  const now = new Date()
  const staleCutoff = new Date(now.getTime() - STALE_PROCESSING_MS)

  const lockFields = {
    status: 'processing' as const,
    error: null,
    generationId,
    processingStartedAt: now,
    uploadedBy: doc.uploadedBy,
    demoSessionId: doc.demoSessionId ?? null,
    scopeKey: doc.scopeKey,
  }

  const locked = await DocumentSummaryModel.findOneAndUpdate(
    {
      documentId: doc._id,
      $or: [
        { status: { $ne: 'processing' } },
        { processingStartedAt: { $lt: staleCutoff } },
        { processingStartedAt: null },
      ],
    },
    { $set: lockFields },
    { new: true },
  )

  if (!locked) {
    const existing = await DocumentSummaryModel.findOne({ documentId: doc._id }).lean()
    if (existing) {
      return res.status(202).json({
        documentId: String(doc._id),
        status: 'processing',
        stale: false,
        error: null,
      })
    }

    try {
      await DocumentSummaryModel.create({
        documentId: doc._id,
        ...lockFields,
      })
    } catch (err: any) {
      if (err?.code === 11000) {
        return res.status(202).json({
          documentId: String(doc._id),
          status: 'processing',
          stale: false,
          error: null,
        })
      }
      throw err
    }
  }

  void generateDocumentSummary(String(doc._id), doc.scopeKey, generationId)

  res.status(202).json({
    documentId: String(doc._id),
    status: 'processing',
    stale: false,
    error: null,
  })
})

documentsRouter.post('/', requireAuth, requireUploadAccess, uploadRateLimiter, upload.single('file'), async (req, res) => {
  const file = req.file
  if (!file) return res.status(400).json({ error: 'No file was uploaded.' })

  if (!SUPPORTED_MIME_TYPES.includes(file.mimetype)) {
    return res.status(400).json({ error: 'Only PDF, DOCX, and TXT files are supported.' })
  }

  const user = req.user!
  const demo = isDemoSession(user)
  const seed = user.role === 'admin'
  if (demo && file.size > DEMO_MAX_FILE_BYTES) {
    return res.status(413).json({ error: 'Demo uploads are limited to 2 MB per file.' })
  }

  if (demo) {
    const activeCount = await DocumentModel.countDocuments({
      demoSessionId: user.demoSessionId,
      isSeed: { $ne: true },
      status: { $in: ['processing', 'ready'] },
    })
    if (activeCount >= DEMO_MAX_DOCUMENTS) {
      return res.status(409).json({ error: 'Demo sessions can have up to 3 active documents. Delete one before uploading another.' })
    }
  }

  const scopeKey = seed ? DEMO_SEED_SCOPE_KEY : demo ? user.demoSessionId : user.userId

  const doc = await DocumentModel.create({
    filename: file.originalname,
    mimeType: file.mimetype,
    size: file.size,
    status: 'processing',
    uploadedBy: user.userId,
    isSeed: seed,
    demoSessionId: demo ? user.demoSessionId : null,
    scopeKey,
  })

  // Processing runs after the response so the upload request returns immediately.
  // The client polls GET /:id/status until the document is ready.
  void ingestDocument(String(doc._id), file.buffer, file.mimetype, {
    demoSessionId: demo ? user.demoSessionId : null,
    scopeKey,
  })

  res.status(202).json({ id: String(doc._id), filename: doc.filename, status: doc.status })
})

documentsRouter.delete('/:id', requireAuth, async (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'Authentication required.' })
  if (!Types.ObjectId.isValid(String(req.params.id))) {
    return res.status(400).json({ error: 'Invalid document ID.' })
  }

  const query = req.user.role === 'admin'
    ? { _id: req.params.id, uploadedBy: req.user.userId, isSeed: true }
    : isDemoSession(req.user)
      ? { _id: req.params.id, ...buildOwnDemoDocumentScope(req.user.demoSessionId) }
      : { _id: req.params.id, ...buildDocumentScope(req.user) }
  const doc = await DocumentModel.findOne(query as any)
  if (!doc) return res.status(404).json({ error: 'Document not found.' })

  await ChunkModel.deleteMany({ documentId: doc._id })
  await DocumentSummaryModel.deleteOne({ documentId: doc._id })
  await doc.deleteOne()

  res.json({ ok: true })
})
