import { createHash, randomUUID } from 'node:crypto'
import { Router } from 'express'
import { Types } from 'mongoose'
import { z } from 'zod'
import { requireAuth } from '../auth/middleware.js'
import { reportRateLimiter } from '../config/rateLimit.js'
import { buildConversationScope } from '../conversations/scope.js'
import { buildDocumentScope, buildRetrievalScope, isDemoSession } from '../documents/scope.js'
import { ChunkModel } from '../models/Chunk.js'
import { DocumentModel } from '../models/Document.js'
import { ReportModel } from '../models/Report.js'
import {
  generateReport,
  MAX_REPORT_DOCUMENTS,
  REPORT_STALE_PROCESSING_MS,
} from '../rag/reportGenerator.js'
import { computeChunksFingerprint } from '../rag/summarizer.js'

export const reportsRouter = Router()

const createReportSchema = z.object({
  title: z.string().trim().min(1, 'Please enter a report title.').max(140),
  template: z.enum(['executive', 'analysis', 'compliance', 'custom']).optional().default('executive'),
  focus: z.string().trim().max(240).optional(),
  documentIds: z.array(z.string()).min(1, 'Select at least one document.'),
})

export function computeReportRequestHash(
  userId: string,
  demoSessionId: string | null,
  title: string,
  template: string,
  focus: string | null,
  documentIds: string[],
): string {
  const sortedIds = [...documentIds].sort()
  return createHash('sha256')
    .update(`${userId}\0${demoSessionId ?? ''}\0${title.trim().toLowerCase()}\0${template}\0${(focus ?? '').trim().toLowerCase()}\0${sortedIds.join(',')}`)
    .digest('hex')
}

function formatCitation(c: any) {
  return {
    documentId: String(c.documentId),
    filename: c.filename,
    chunkId: String(c.chunkId),
    snippet: c.snippet,
    pageNumber: c.pageNumber ?? null,
    pageEnd: c.pageEnd ?? null,
    position: c.position ?? null,
  }
}

function formatReportSummary(r: any) {
  return {
    id: String(r._id),
    title: r.title,
    template: r.template,
    focus: r.focus ?? null,
    documentIds: (r.documentIds ?? []).map((id: unknown) => String(id)),
    documentCount: (r.documentIds ?? []).length,
    status: r.status,
    error: r.error ?? null,
    generatedAt: r.generatedAt ?? null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  }
}

function formatReportDetail(
  r: any,
  opts: { stale: boolean; documentStatuses: Array<{ documentId: string; filename: string; status: 'current' | 'modified' | 'deleted' }> },
) {
  const effectiveStatus = r.status === 'ready' && opts.stale ? 'stale' : r.status
  return {
    ...formatReportSummary(r),
    status: effectiveStatus,
    stale: opts.stale,
    documentStatuses: opts.documentStatuses,
    executiveSummary: r.executiveSummary ?? '',
    keyFindings: (r.keyFindings ?? []).map((f: any) => ({
      finding: f.finding,
      detail: f.detail,
      citations: (f.citations ?? []).map(formatCitation),
    })),
    observations: (r.observations ?? []).map((o: any) => ({
      observation: o.observation,
      detail: o.detail,
      citations: (o.citations ?? []).map(formatCitation),
    })),
    sections: (r.sections ?? []).map((s: any) => ({
      heading: s.heading,
      content: s.content,
      citations: (s.citations ?? []).map(formatCitation),
    })),
    sources: (r.sources ?? []).map(formatCitation),
    limitations: r.limitations ?? [],
  }
}

async function evaluateReportFreshness(report: any, user: Express.Request['user']) {
  const snapshots: Array<{ documentId: unknown; filename: string; fingerprint: string }> =
    report.documentSnapshots ?? []
  const documentStatuses: Array<{ documentId: string; filename: string; status: 'current' | 'modified' | 'deleted' }> = []
  let stale = false

  for (const snap of snapshots) {
    const docId = String(snap.documentId)
    const doc = await DocumentModel.findOne({ _id: docId, ...buildDocumentScope(user) } as any)
      .select({ _id: 1, scopeKey: 1, status: 1 })
      .lean()

    if (!doc) {
      documentStatuses.push({ documentId: docId, filename: snap.filename, status: 'deleted' })
      stale = true
      continue
    }
    if (doc.status !== 'ready') {
      documentStatuses.push({ documentId: docId, filename: snap.filename, status: 'modified' })
      stale = true
      continue
    }
    const chunks = await ChunkModel.find({ documentId: doc._id, scopeKey: doc.scopeKey })
      .sort({ position: 1 })
      .select({ position: 1, content: 1, _id: 0 })
      .lean()
    const currentFp = computeChunksFingerprint(chunks)
    if (currentFp !== snap.fingerprint) {
      documentStatuses.push({ documentId: docId, filename: snap.filename, status: 'modified' })
      stale = true
    } else {
      documentStatuses.push({ documentId: docId, filename: snap.filename, status: 'current' })
    }
  }

  return { stale, documentStatuses }
}

reportsRouter.get('/', requireAuth, async (req, res) => {
  const list = await ReportModel.find(buildConversationScope(req.user) as any)
    .sort({ createdAt: -1 })
    .lean()
  res.json(list.map(formatReportSummary))
})

reportsRouter.get('/:id', requireAuth, async (req, res) => {
  if (!Types.ObjectId.isValid(String(req.params.id))) {
    return res.status(400).json({ error: 'Invalid report ID.' })
  }

  const report = await ReportModel.findOne({
    _id: req.params.id,
    ...buildConversationScope(req.user),
  } as any).lean()
  if (!report) return res.status(404).json({ error: 'Report not found.' })

  if (report.status === 'processing') {
    const startedAt = report.processingStartedAt ? new Date(report.processingStartedAt).getTime() : 0
    if (Date.now() - startedAt > REPORT_STALE_PROCESSING_MS) {
      const recovered = await ReportModel.findOneAndUpdate(
        { _id: report._id, status: 'processing', generationId: report.generationId },
        {
          $set: {
            status: 'error',
            generationId: null,
            error: 'Report generation timed out. Please retry.',
          },
        },
        { new: true },
      ).lean()
      if (recovered && recovered.status === 'error') {
        return res.json(formatReportDetail(recovered, { stale: false, documentStatuses: [] }))
      }
    }
    return res.json(formatReportDetail(report, { stale: false, documentStatuses: [] }))
  }

  if (report.status !== 'ready') {
    return res.json(formatReportDetail(report, { stale: false, documentStatuses: [] }))
  }

  const freshness = await evaluateReportFreshness(report, req.user)
  res.json(formatReportDetail(report, freshness))
})

reportsRouter.post('/', requireAuth, reportRateLimiter, async (req, res) => {
  const parsed = createReportSchema.safeParse(req.body ?? {})
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid report request.' })
  }

  const { title, template, focus } = parsed.data
  if (parsed.data.documentIds.some((id) => !Types.ObjectId.isValid(id))) {
    return res.status(400).json({ error: 'One or more document IDs are invalid.' })
  }
  const uniqueDocIds = Array.from(new Set(parsed.data.documentIds))
  if (uniqueDocIds.length > MAX_REPORT_DOCUMENTS) {
    return res.status(400).json({ error: `You can select up to ${MAX_REPORT_DOCUMENTS} documents per report.` })
  }

  const docs = await DocumentModel.find({
    _id: { $in: uniqueDocIds },
    ...buildDocumentScope(req.user),
  } as any)
    .select({ _id: 1, filename: 1, status: 1 })
    .lean()

  if (docs.length !== uniqueDocIds.length) {
    return res.status(404).json({ error: 'One or more selected documents were not found.' })
  }
  if (docs.some((d) => d.status !== 'ready')) {
    return res.status(409).json({ error: 'All selected documents must finish processing before generating a report.' })
  }

  const user = req.user!
  const demoSessionId = isDemoSession(user) ? user.demoSessionId : null
  const scopeKey = isDemoSession(user) ? user.demoSessionId : user.userId
  const requestHash = computeReportRequestHash(user.userId, demoSessionId, title, template, focus ?? null, uniqueDocIds)
  const convoScope = buildConversationScope(user)
  const now = new Date()
  const staleCutoff = new Date(now.getTime() - REPORT_STALE_PROCESSING_MS)

  // Step 1: Atomically expire any stale processing report for this requestHash
  // so the partial unique index slot is released cleanly.
  await ReportModel.updateMany(
    {
      ...convoScope,
      requestHash,
      status: 'processing',
      $or: [{ processingStartedAt: { $lt: staleCutoff } }, { processingStartedAt: null }],
    } as any,
    {
      $set: {
        status: 'error',
        generationId: null,
        error: 'Report generation timed out. Please retry.',
      },
    },
  )

  // Step 2: Check for an active processing report.
  const activeExisting = await ReportModel.findOne({
    ...convoScope,
    requestHash,
    status: 'processing',
  } as any).lean()
  if (activeExisting) {
    return res.status(202).json(formatReportSummary(activeExisting))
  }

  const createPayload = {
    userId: user.userId,
    demoSessionId,
    scopeKey,
    requestHash,
    title,
    template,
    focus: focus || null,
    documentIds: uniqueDocIds,
    documentSnapshots: docs.map((d) => ({ documentId: d._id, filename: d.filename, fingerprint: '' })),
    status: 'processing' as const,
    error: null,
    generationId: randomUUID(),
    processingStartedAt: now,
  }

  const tryCreate = async () => ReportModel.create(createPayload)

  let created: any
  try {
    created = await tryCreate()
  } catch (err: any) {
    if (err?.code !== 11000) throw err

    const conflicting = await ReportModel.findOne({
      ...convoScope,
      requestHash,
      status: 'processing',
    } as any).lean()

    if (!conflicting) {
      return res.status(409).json({ error: 'Could not start report generation. Please try again.' })
    }

    const startedAt = conflicting.processingStartedAt ? new Date(conflicting.processingStartedAt).getTime() : 0
    if (startedAt >= staleCutoff.getTime()) {
      return res.status(202).json(formatReportSummary(conflicting))
    }

    // Conflicting report is stale: invalidate its generationId and retry create once.
    await ReportModel.findOneAndUpdate(
      { _id: conflicting._id, status: 'processing', generationId: conflicting.generationId },
      {
        $set: {
          status: 'error',
          generationId: null,
          error: 'Report generation timed out. Please retry.',
        },
      },
    )

    try {
      createPayload.generationId = randomUUID()
      created = await tryCreate()
    } catch (retryErr: any) {
      if (retryErr?.code === 11000) {
        const winner = await ReportModel.findOne({
          ...convoScope,
          requestHash,
          status: 'processing',
        } as any).lean()
        if (winner) return res.status(202).json(formatReportSummary(winner))
      }
      throw retryErr
    }
  }

  void generateReport(String(created._id), created.generationId, buildRetrievalScope(user))

  res.status(202).json(formatReportSummary(created))
})

reportsRouter.post('/:id/retry', requireAuth, reportRateLimiter, async (req, res) => {
  if (!Types.ObjectId.isValid(String(req.params.id))) {
    return res.status(400).json({ error: 'Invalid report ID.' })
  }

  const convoScope = buildConversationScope(req.user)
  const existing = await ReportModel.findOne({ _id: req.params.id, ...convoScope } as any).lean()
  if (!existing) return res.status(404).json({ error: 'Report not found.' })

  const docIds = existing.documentIds.map((id: unknown) => String(id))
  const docs = await DocumentModel.find({
    _id: { $in: docIds },
    ...buildDocumentScope(req.user),
  } as any)
    .select({ _id: 1, filename: 1, status: 1 })
    .lean()

  if (docs.length !== docIds.length) {
    return res.status(404).json({ error: 'One or more source documents are no longer available.' })
  }
  if (docs.some((d) => d.status !== 'ready')) {
    return res.status(409).json({ error: 'All source documents must finish processing before retrying.' })
  }

  const generationId = randomUUID()
  const now = new Date()
  const staleCutoff = new Date(now.getTime() - REPORT_STALE_PROCESSING_MS)

  const locked = await ReportModel.findOneAndUpdate(
    {
      _id: existing._id,
      ...convoScope,
      $or: [
        { status: { $ne: 'processing' } },
        { processingStartedAt: { $lt: staleCutoff } },
        { processingStartedAt: null },
      ],
    } as any,
    {
      $set: {
        status: 'processing',
        error: null,
        generationId,
        processingStartedAt: now,
      },
    },
    { new: true },
  )

  if (!locked) {
    return res.status(202).json(formatReportSummary(existing))
  }

  void generateReport(String(locked._id), generationId, buildRetrievalScope(req.user))

  res.status(202).json(formatReportSummary(locked))
})

reportsRouter.delete('/:id', requireAuth, async (req, res) => {
  if (!Types.ObjectId.isValid(String(req.params.id))) {
    return res.status(400).json({ error: 'Invalid report ID.' })
  }
  const report = await ReportModel.findOne({
    _id: req.params.id,
    ...buildConversationScope(req.user),
  } as any)
  if (!report) return res.status(404).json({ error: 'Report not found.' })

  await report.deleteOne()
  res.json({ ok: true })
})
