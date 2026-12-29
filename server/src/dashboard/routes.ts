import { Router } from 'express'
import { z } from 'zod'
import { requireAuth } from '../auth/middleware.js'
import { buildConversationScope } from '../conversations/scope.js'
import { MIME_DOCX, MIME_PDF, MIME_TXT } from '../documents/parse.js'
import { buildDocumentScope, isOwnedDemoDocument } from '../documents/scope.js'
import { ConversationModel } from '../models/Conversation.js'
import { DocumentModel } from '../models/Document.js'
import { DocumentComparisonModel } from '../models/DocumentComparison.js'
import { DocumentSummaryModel } from '../models/DocumentSummary.js'
import { MessageModel } from '../models/Message.js'
import { QueryLogModel } from '../models/QueryLog.js'
import { escapeRegex, tokenizeQuery } from '../rag/keywordSearch.js'

export const dashboardRouter = Router()

const dashboardQuerySchema = z.object({
  days: z.enum(['7', '30', '90']).optional(),
  q: z.string().trim().max(100).optional(),
  status: z.enum(['all', 'ready', 'processing', 'error']).optional().default('all'),
  type: z.enum(['all', 'pdf', 'docx', 'txt']).optional().default('all'),
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(50).optional().default(10),
})

const TYPE_TO_MIME: Record<'pdf' | 'docx' | 'txt', string> = {
  pdf: MIME_PDF,
  docx: MIME_DOCX,
  txt: MIME_TXT,
}

function summarizeStatusRows(rows: Array<{ _id: string; count: number }>) {
  const counts = { total: 0, ready: 0, processing: 0, error: 0 }
  for (const row of rows) {
    if (row._id === 'ready') counts.ready = row.count
    else if (row._id === 'processing') counts.processing = row.count
    else if (row._id === 'error') counts.error = row.count
    counts.total += row.count
  }
  return counts
}

dashboardRouter.get('/', requireAuth, async (req, res) => {
  const parsed = dashboardQuerySchema.safeParse(req.query ?? {})
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid dashboard filter parameters.' })
  }

  const { days, q, status, type, page, limit } = parsed.data
  const daysNum = days ? Number(days) : null
  const cutoff = daysNum ? new Date(Date.now() - daysNum * 86_400_000) : null
  const periodLabel = daysNum ? `Last ${daysNum} days` : 'All time'

  const docScope = buildDocumentScope(req.user)
  const convoScope = buildConversationScope(req.user)

  // Always resolve scoped conversations first; MessageModel has no direct
  // userId/demoSessionId field.
  const [
    inventoryRows,
    periodDocRows,
    accessibleDocs,
    allScopedConvos,
    periodConvoCount,
    queryStatsRows,
  ] = await Promise.all([
    DocumentModel.aggregate([
      { $match: docScope },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ] as any[]),
    DocumentModel.aggregate([
      { $match: cutoff ? { ...docScope, createdAt: { $gte: cutoff } } : docScope },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ] as any[]),
    DocumentModel.find(docScope as any)
      .select({ _id: 1, filename: 1, status: 1, mimeType: 1, createdAt: 1 })
      .lean(),
    ConversationModel.find(convoScope as any)
      .select({ _id: 1, title: 1, updatedAt: 1, createdAt: 1 })
      .sort({ updatedAt: -1 })
      .lean(),
    ConversationModel.countDocuments(
      (cutoff ? { ...convoScope, createdAt: { $gte: cutoff } } : convoScope) as any,
    ),
    QueryLogModel.aggregate([
      { $match: cutoff ? { ...convoScope, createdAt: { $gte: cutoff } } : convoScope },
      {
        $group: {
          _id: null,
          totalLogged: { $sum: 1 },
          avgLatencyMs: { $avg: '$latencyMs' },
          grounded: { $sum: { $cond: [{ $eq: ['$outcome', 'grounded'] }, 1, 0] } },
          ungrounded: { $sum: { $cond: [{ $eq: ['$outcome', 'ungrounded'] }, 1, 0] } },
          rateLimited: { $sum: { $cond: [{ $eq: ['$outcome', 'rate_limited'] }, 1, 0] } },
          errors: { $sum: { $cond: [{ $eq: ['$outcome', 'error'] }, 1, 0] } },
        },
      },
    ] as any[]),
  ])

  const convoIds = allScopedConvos.map((c) => c._id)
  const accessibleDocById = new Map(accessibleDocs.map((d) => [String(d._id), d]))
  const accessibleDocIds = accessibleDocs.map((d) => d._id)

  let questionTotal = 0
  let topics: Array<{ term: string; count: number }> = []
  let topCitedDocuments: Array<{ documentId: string; filename: string; citationCount: number }> = []
  let unavailableCitationsCount = 0

  if (convoIds.length > 0) {
    const msgMatch: Record<string, unknown> = { conversationId: { $in: convoIds } }
    if (cutoff) msgMatch.createdAt = { $gte: cutoff }

    const [qCount, recentUserMessages, citationRows] = await Promise.all([
      MessageModel.countDocuments({ ...msgMatch, role: 'user' } as any),
      MessageModel.find({ ...msgMatch, role: 'user' } as any)
        .sort({ createdAt: -1 })
        .limit(200)
        .select({ content: 1, _id: 0 })
        .lean(),
      MessageModel.aggregate([
        { $match: { ...msgMatch, role: 'assistant' } },
        { $unwind: '$sources' },
        { $group: { _id: '$sources.documentId', citationCount: { $sum: 1 } } },
        { $sort: { citationCount: -1 } },
      ] as any[]),
    ])

    questionTotal = qCount

    const termCounts = new Map<string, number>()
    for (const msg of recentUserMessages) {
      for (const term of tokenizeQuery(msg.content)) {
        termCounts.set(term, (termCounts.get(term) ?? 0) + 1)
      }
    }
    topics = Array.from(termCounts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 10)
      .map(([term, count]) => ({ term, count }))

    for (const row of citationRows) {
      const idStr = String(row._id)
      const doc = accessibleDocById.get(idStr)
      if (!doc) {
        unavailableCitationsCount += row.citationCount
      } else if (topCitedDocuments.length < 5) {
        topCitedDocuments.push({
          documentId: idStr,
          filename: doc.filename,
          citationCount: row.citationCount,
        })
      }
    }
  }

  // Recent activity across accessible documents, conversations, summaries, and comparisons.
  const activityDateFilter = cutoff ? { createdAt: { $gte: cutoff } } : {}
  const [recentSummaries, recentComparisons] = await Promise.all([
    accessibleDocIds.length > 0
      ? DocumentSummaryModel.find({
          documentId: { $in: accessibleDocIds },
          ...activityDateFilter,
        } as any)
          .select({ _id: 1, documentId: 1, status: 1, updatedAt: 1, createdAt: 1 })
          .sort({ updatedAt: -1 })
          .limit(5)
          .lean()
      : Promise.resolve([]),
    DocumentComparisonModel.find({ ...convoScope, ...activityDateFilter } as any)
      .select({ _id: 1, leftFilename: 1, rightFilename: 1, status: 1, createdAt: 1 })
      .sort({ createdAt: -1 })
      .limit(5)
      .lean(),
  ])

  const recentActivity: Array<{
    type: 'document' | 'conversation' | 'summary' | 'comparison'
    id: string
    title: string
    status: string
    timestamp: Date
  }> = []

  for (const doc of accessibleDocs) {
    if (cutoff && new Date(doc.createdAt) < cutoff) continue
    recentActivity.push({
      type: 'document',
      id: String(doc._id),
      title: doc.filename,
      status: doc.status,
      timestamp: doc.createdAt,
    })
  }
  for (const convo of allScopedConvos.slice(0, 10)) {
    const ts = convo.updatedAt ?? convo.createdAt
    if (cutoff && new Date(ts) < cutoff) continue
    recentActivity.push({
      type: 'conversation',
      id: String(convo._id),
      title: convo.title,
      status: 'active',
      timestamp: ts,
    })
  }
  for (const sum of recentSummaries) {
    const doc = accessibleDocById.get(String(sum.documentId))
    recentActivity.push({
      type: 'summary',
      id: String(sum.documentId),
      title: doc ? `Summary: ${doc.filename}` : 'Document summary',
      status: sum.status,
      timestamp: sum.updatedAt ?? sum.createdAt,
    })
  }
  for (const comp of recentComparisons) {
    recentActivity.push({
      type: 'comparison',
      id: String(comp._id),
      title: `${comp.leftFilename} vs ${comp.rightFilename}`,
      status: comp.status,
      timestamp: comp.createdAt,
    })
  }

  recentActivity.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())

  // Filtered and paginated workspace documents table.
  const filteredDocQuery: Record<string, unknown> = { ...docScope }
  if (cutoff) filteredDocQuery.createdAt = { $gte: cutoff }
  if (status !== 'all') filteredDocQuery.status = status
  if (type !== 'all') filteredDocQuery.mimeType = TYPE_TO_MIME[type]
  if (q) filteredDocQuery.filename = { $regex: escapeRegex(q), $options: 'i' }

  const [filteredDocs, filteredTotal] = await Promise.all([
    DocumentModel.find(filteredDocQuery as any)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    DocumentModel.countDocuments(filteredDocQuery as any),
  ])

  const qs = queryStatsRows[0]
  const totalLogged = qs?.totalLogged ?? 0
  const queryStats = {
    totalLogged,
    avgLatencyMs: totalLogged > 0 ? Math.round(qs.avgLatencyMs) : null,
    grounded: qs?.grounded ?? 0,
    ungrounded: qs?.ungrounded ?? 0,
    rateLimited: qs?.rateLimited ?? 0,
    errors: qs?.errors ?? 0,
    successRate: totalLogged > 0 ? Number((qs.grounded / totalLogged).toFixed(4)) : null,
  }

  res.json({
    period: {
      days: daysNum,
      label: periodLabel,
      cutoff: cutoff ? cutoff.toISOString() : null,
    },
    inventory: summarizeStatusRows(inventoryRows),
    documentsInPeriod: summarizeStatusRows(periodDocRows),
    conversations: { total: periodConvoCount },
    questions: { total: questionTotal },
    queryStats,
    topics,
    topCitedDocuments,
    unavailableCitationsCount,
    recentActivity: recentActivity.slice(0, 12),
    documents: {
      items: filteredDocs.map((d) => ({
        id: String(d._id),
        filename: d.filename,
        mimeType: d.mimeType,
        status: d.status,
        error: d.error ?? null,
        chunkCount: d.chunkCount,
        size: d.size,
        createdAt: d.createdAt,
        owned: isOwnedDemoDocument(d, req.user),
      })),
      total: filteredTotal,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(filteredTotal / limit)),
    },
  })
})
