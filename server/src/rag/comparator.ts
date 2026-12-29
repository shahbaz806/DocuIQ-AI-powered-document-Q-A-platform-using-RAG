import { z } from 'zod'
import { Types } from 'mongoose'
import { ChunkModel } from '../models/Chunk.js'
import { DocumentModel } from '../models/Document.js'
import { DocumentComparisonModel } from '../models/DocumentComparison.js'
import { CitationVerificationError } from './answer.js'
import { getLlmProvider, isRateLimitError } from './provider.js'
import { computeChunksFingerprint, groupChunksIntoBatches } from './summarizer.js'
import type { LlmProvider, SourceRef } from './types.js'

export const COMPARISON_STALE_PROCESSING_MS = 5 * 60 * 1000
const MAX_COMPARISON_BATCH_CHARS = 10_000
const SNIPPET_LENGTH = 200

const ChangeCategorySchema = z.enum(['date', 'number', 'policy', 'condition', 'scope', 'other'])

export const ComparisonOutputSchema = z.object({
  overview: z.string().trim().min(1),
  importantChanges: z
    .array(
      z.object({
        title: z.string().trim().min(1),
        category: ChangeCategorySchema.default('other'),
        description: z.string().trim().min(1),
        impact: z.string().trim().min(1),
        leftChunkIds: z.array(z.string().trim().min(1)).default([]),
        rightChunkIds: z.array(z.string().trim().min(1)).default([]),
      }),
    )
    .default([]),
  added: z
    .array(
      z.object({
        item: z.string().trim().min(1),
        description: z.string().trim().min(1),
        rightChunkIds: z.array(z.string().trim().min(1)).default([]),
      }),
    )
    .default([]),
  removed: z
    .array(
      z.object({
        item: z.string().trim().min(1),
        description: z.string().trim().min(1),
        leftChunkIds: z.array(z.string().trim().min(1)).default([]),
      }),
    )
    .default([]),
  modified: z
    .array(
      z.object({
        topic: z.string().trim().min(1),
        leftValue: z.string().trim().min(1),
        rightValue: z.string().trim().min(1),
        summary: z.string().trim().min(1),
        leftChunkIds: z.array(z.string().trim().min(1)).default([]),
        rightChunkIds: z.array(z.string().trim().min(1)).default([]),
      }),
    )
    .default([]),
  limitations: z.array(z.string().trim().min(1)).default([]),
})

export type RawComparisonOutput = z.infer<typeof ComparisonOutputSchema>

const BatchFactsSchema = z.object({
  facts: z
    .array(
      z.object({
        topic: z.string().trim().min(1),
        category: ChangeCategorySchema.default('other'),
        value: z.string().trim().min(1),
        chunkId: z.string().trim().min(1),
      }),
    )
    .default([]),
})

export type VerifiedComparison = {
  overview: string
  importantChanges: Array<{
    title: string
    category: z.infer<typeof ChangeCategorySchema>
    description: string
    impact: string
    leftEvidence: SourceRef[]
    rightEvidence: SourceRef[]
  }>
  added: Array<{ item: string; description: string; rightEvidence: SourceRef[] }>
  removed: Array<{ item: string; description: string; leftEvidence: SourceRef[] }>
  modified: Array<{
    topic: string
    leftValue: string
    rightValue: string
    summary: string
    leftEvidence: SourceRef[]
    rightEvidence: SourceRef[]
  }>
  supportingEvidence: SourceRef[]
  limitations: string[]
}

export type ChunkRecord = {
  _id: unknown
  documentId: unknown
  content: string
  position: number
  pageNumber?: number | null
  pageEnd?: number | null
}

function stripJsonFences(raw: string): string {
  return raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()
}

export function parseComparisonJson(raw: string): RawComparisonOutput {
  return ComparisonOutputSchema.parse(JSON.parse(stripJsonFences(raw)))
}

function formatSnippet(content: string): string {
  return content.length > SNIPPET_LENGTH ? `${content.slice(0, SNIPPET_LENGTH)}...` : content
}

function toSourceRef(chunk: ChunkRecord, filename: string): SourceRef {
  return {
    documentId: String(chunk.documentId),
    filename,
    chunkId: String(chunk._id),
    snippet: formatSnippet(chunk.content),
    pageNumber: chunk.pageNumber ?? null,
    pageEnd: chunk.pageEnd ?? null,
    position: chunk.position ?? null,
  }
}

/**
 * Strictly grounds every LLM finding against verified ChunkModel records.
 * - leftChunkIds may ONLY resolve to chunks belonging to leftDocumentId.
 * - rightChunkIds may ONLY resolve to chunks belonging to rightDocumentId.
 * - Findings lacking required verified evidence are moved to `limitations`
 *   instead of being presented as established facts.
 */
export function groundComparisonOutput(
  raw: RawComparisonOutput,
  leftDoc: { id: string; filename: string },
  rightDoc: { id: string; filename: string },
  verifiedChunksById: Map<string, ChunkRecord>,
): VerifiedComparison {
  const limitations = [...raw.limitations]
  const evidenceByChunkId = new Map<string, SourceRef>()

  const resolveSide = (chunkIds: string[], expectedDocId: string, filename: string): SourceRef[] => {
    const seen = new Set<string>()
    const resolved: SourceRef[] = []
    for (const id of chunkIds) {
      if (seen.has(id)) continue
      const chunk = verifiedChunksById.get(id)
      if (!chunk || String(chunk.documentId) !== expectedDocId) continue
      seen.add(id)
      const ref = toSourceRef(chunk, filename)
      resolved.push(ref)
      if (!evidenceByChunkId.has(ref.chunkId)) evidenceByChunkId.set(ref.chunkId, ref)
    }
    return resolved
  }

  const importantChanges: VerifiedComparison['importantChanges'] = []
  for (const change of raw.importantChanges) {
    const leftEvidence = resolveSide(change.leftChunkIds, leftDoc.id, leftDoc.filename)
    const rightEvidence = resolveSide(change.rightChunkIds, rightDoc.id, rightDoc.filename)
    if (leftEvidence.length === 0 && rightEvidence.length === 0) {
      limitations.push(`Unverified change omitted (no valid citation): "${change.title}".`)
      continue
    }
    importantChanges.push({
      title: change.title,
      category: change.category,
      description: change.description,
      impact: change.impact,
      leftEvidence,
      rightEvidence,
    })
  }

  const added: VerifiedComparison['added'] = []
  for (const item of raw.added) {
    const rightEvidence = resolveSide(item.rightChunkIds, rightDoc.id, rightDoc.filename)
    if (rightEvidence.length === 0) {
      limitations.push(`Unverified addition omitted (missing Document B citation): "${item.item}".`)
      continue
    }
    added.push({ item: item.item, description: item.description, rightEvidence })
  }

  const removed: VerifiedComparison['removed'] = []
  for (const item of raw.removed) {
    const leftEvidence = resolveSide(item.leftChunkIds, leftDoc.id, leftDoc.filename)
    if (leftEvidence.length === 0) {
      limitations.push(`Unverified removal omitted (missing Document A citation): "${item.item}".`)
      continue
    }
    removed.push({ item: item.item, description: item.description, leftEvidence })
  }

  const modified: VerifiedComparison['modified'] = []
  for (const item of raw.modified) {
    const leftEvidence = resolveSide(item.leftChunkIds, leftDoc.id, leftDoc.filename)
    const rightEvidence = resolveSide(item.rightChunkIds, rightDoc.id, rightDoc.filename)
    if (leftEvidence.length === 0 || rightEvidence.length === 0) {
      limitations.push(`Unverified modification omitted (requires citations from both documents): "${item.topic}".`)
      continue
    }
    modified.push({
      topic: item.topic,
      leftValue: item.leftValue,
      rightValue: item.rightValue,
      summary: item.summary,
      leftEvidence,
      rightEvidence,
    })
  }

  return {
    overview: raw.overview,
    importantChanges,
    added,
    removed,
    modified,
    supportingEvidence: Array.from(evidenceByChunkId.values()),
    limitations: Array.from(new Set(limitations)),
  }
}

function formatLabeledChunks(label: string, chunks: ChunkRecord[]): string {
  return chunks
    .map((c) => {
      const page = typeof c.pageNumber === 'number' ? ` page=${c.pageNumber}` : ''
      return `[${label} chunkId=${String(c._id)}${page}]\n${c.content}`
    })
    .join('\n\n')
}

function buildDirectComparisonPrompt(
  leftFilename: string,
  leftChunks: ChunkRecord[],
  rightFilename: string,
  rightChunks: ChunkRecord[],
  focus?: string | null,
): string {
  const focusLine = focus ? `Focus area requested by user: ${focus}` : 'Compare all key dates, numbers, policies, conditions, and scope.'
  return [
    `Compare Document A ("${leftFilename}") and Document B ("${rightFilename}").`,
    focusLine,
    '',
    'Strict grounding rules:',
    '1. Base every finding ONLY on the provided chunks. Never invent differences or facts.',
    '2. For every finding, cite ONLY the exact chunkId values shown in brackets.',
    '3. leftChunkIds must ONLY contain DOC_A chunkIds. rightChunkIds must ONLY contain DOC_B chunkIds.',
    '4. For "added", cite rightChunkIds. For "removed", cite leftChunkIds. For "modified", cite BOTH leftChunkIds and rightChunkIds.',
    '5. Place any uncertain or unsupported comparison points in "limitations".',
    '6. Return [] for any empty category.',
    '7. Return ONLY valid JSON matching:',
    '{',
    '  "overview": "string",',
    '  "importantChanges": [{ "title": "string", "category": "date|number|policy|condition|scope|other", "description": "string", "impact": "string", "leftChunkIds": ["id"], "rightChunkIds": ["id"] }],',
    '  "added": [{ "item": "string", "description": "string", "rightChunkIds": ["id"] }],',
    '  "removed": [{ "item": "string", "description": "string", "leftChunkIds": ["id"] }],',
    '  "modified": [{ "topic": "string", "leftValue": "string", "rightValue": "string", "summary": "string", "leftChunkIds": ["id"], "rightChunkIds": ["id"] }],',
    '  "limitations": ["string"]',
    '}',
    '',
    `--- Document A: ${leftFilename} ---`,
    formatLabeledChunks('DOC_A', leftChunks),
    '',
    `--- Document B: ${rightFilename} ---`,
    formatLabeledChunks('DOC_B', rightChunks),
  ].join('\n')
}

function buildFactExtractionPrompt(label: string, filename: string, chunks: ChunkRecord[]): string {
  return [
    `Extract key verifiable facts (dates, numbers, policies, conditions, scope) from ${label} ("${filename}").`,
    'Rules: Use ONLY facts in the excerpt. Include the exact chunkId for each fact. Return ONLY valid JSON:',
    '{ "facts": [{ "topic": "string", "category": "date|number|policy|condition|scope|other", "value": "string", "chunkId": "id" }] }',
    '',
    formatLabeledChunks(label, chunks),
  ].join('\n')
}

function buildReduceComparisonPrompt(
  leftFilename: string,
  leftFacts: z.infer<typeof BatchFactsSchema>['facts'],
  rightFilename: string,
  rightFacts: z.infer<typeof BatchFactsSchema>['facts'],
  focus?: string | null,
): string {
  const focusLine = focus ? `Focus area requested by user: ${focus}` : 'Compare all key dates, numbers, policies, conditions, and scope.'
  return [
    `Compare extracted facts from Document A ("${leftFilename}") and Document B ("${rightFilename}").`,
    focusLine,
    '',
    'Strict grounding rules:',
    '1. Base every finding ONLY on the extracted facts below.',
    '2. leftChunkIds must ONLY contain chunkIds from Document A facts. rightChunkIds must ONLY contain chunkIds from Document B facts.',
    '3. For "added", cite rightChunkIds. For "removed", cite leftChunkIds. For "modified", cite BOTH.',
    '4. Record uncertain or incomplete items in "limitations".',
    '5. Return ONLY valid JSON matching:',
    '{',
    '  "overview": "string",',
    '  "importantChanges": [{ "title": "string", "category": "date|number|policy|condition|scope|other", "description": "string", "impact": "string", "leftChunkIds": ["id"], "rightChunkIds": ["id"] }],',
    '  "added": [{ "item": "string", "description": "string", "rightChunkIds": ["id"] }],',
    '  "removed": [{ "item": "string", "description": "string", "leftChunkIds": ["id"] }],',
    '  "modified": [{ "topic": "string", "leftValue": "string", "rightValue": "string", "summary": "string", "leftChunkIds": ["id"], "rightChunkIds": ["id"] }],',
    '  "limitations": ["string"]',
    '}',
    '',
    `Document A facts: ${JSON.stringify(leftFacts)}`,
    `Document B facts: ${JSON.stringify(rightFacts)}`,
  ].join('\n')
}

export async function compareChunkSets(
  leftDoc: { id: string; filename: string; chunks: ChunkRecord[] },
  rightDoc: { id: string; filename: string; chunks: ChunkRecord[] },
  opts: { llm?: LlmProvider; focus?: string | null; maxBatchChars?: number } = {},
): Promise<RawComparisonOutput> {
  const llm = opts.llm ?? getLlmProvider()
  const maxBatchChars = opts.maxBatchChars ?? MAX_COMPARISON_BATCH_CHARS
  const leftBatches = groupChunksIntoBatches(leftDoc.chunks, maxBatchChars)
  const rightBatches = groupChunksIntoBatches(rightDoc.chunks, maxBatchChars)

  if (leftBatches.length === 1 && rightBatches.length === 1) {
    const raw = await llm.generate(
      buildDirectComparisonPrompt(leftDoc.filename, leftBatches[0], rightDoc.filename, rightBatches[0], opts.focus),
      { maxTokens: 2048 },
    )
    return parseComparisonJson(raw)
  }

  // Sequential bounded map-reduce to avoid unbounded parallel LLM calls.
  const leftFacts: z.infer<typeof BatchFactsSchema>['facts'] = []
  for (const batch of leftBatches) {
    const raw = await llm.generate(buildFactExtractionPrompt('DOC_A', leftDoc.filename, batch), { maxTokens: 1536 })
    leftFacts.push(...BatchFactsSchema.parse(JSON.parse(stripJsonFences(raw))).facts)
  }

  const rightFacts: z.infer<typeof BatchFactsSchema>['facts'] = []
  for (const batch of rightBatches) {
    const raw = await llm.generate(buildFactExtractionPrompt('DOC_B', rightDoc.filename, batch), { maxTokens: 1536 })
    rightFacts.push(...BatchFactsSchema.parse(JSON.parse(stripJsonFences(raw))).facts)
  }

  const rawDiff = await llm.generate(
    buildReduceComparisonPrompt(leftDoc.filename, leftFacts, rightDoc.filename, rightFacts, opts.focus),
    { maxTokens: 2048 },
  )
  return parseComparisonJson(rawDiff)
}

async function fetchVerifiedChunksMap(
  leftDocId: string,
  rightDocId: string,
  scopeKeys: string[],
  raw: RawComparisonOutput,
): Promise<Map<string, ChunkRecord>> {
  const ids = new Set<string>()
  for (const c of raw.importantChanges) {
    c.leftChunkIds.forEach((id) => ids.add(id))
    c.rightChunkIds.forEach((id) => ids.add(id))
  }
  for (const a of raw.added) a.rightChunkIds.forEach((id) => ids.add(id))
  for (const r of raw.removed) r.leftChunkIds.forEach((id) => ids.add(id))
  for (const m of raw.modified) {
    m.leftChunkIds.forEach((id) => ids.add(id))
    m.rightChunkIds.forEach((id) => ids.add(id))
  }

  const validIds = Array.from(ids).filter((id) => Types.ObjectId.isValid(id))
  if (validIds.length === 0) return new Map()

  let dbChunks: ChunkRecord[]
  try {
    dbChunks = await ChunkModel.find({
      _id: { $in: validIds },
      documentId: { $in: [leftDocId, rightDocId] },
      scopeKey: { $in: scopeKeys },
    } as any)
      .select({ _id: 1, documentId: 1, content: 1, position: 1, pageNumber: 1, pageEnd: 1 })
      .lean()
  } catch (err) {
    throw new CitationVerificationError('Failed to verify comparison citations against the database.', err)
  }

  return new Map(dbChunks.map((c) => [String(c._id), c]))
}

export async function generateDocumentComparison(
  comparisonId: string,
  generationId: string,
  scopeKeys: string[],
  deps: { llm?: LlmProvider; maxBatchChars?: number } = {},
): Promise<void> {
  try {
    const comp = await DocumentComparisonModel.findOne({ _id: comparisonId, generationId }).lean()
    if (!comp) return

    const leftDocId = String(comp.leftDocumentId)
    const rightDocId = String(comp.rightDocumentId)

    const [leftDoc, rightDoc] = await Promise.all([
      DocumentModel.findOne({ _id: leftDocId, scopeKey: { $in: scopeKeys } }).select({ _id: 1, filename: 1, status: 1, scopeKey: 1 }).lean(),
      DocumentModel.findOne({ _id: rightDocId, scopeKey: { $in: scopeKeys } }).select({ _id: 1, filename: 1, status: 1, scopeKey: 1 }).lean(),
    ])

    if (!leftDoc || !rightDoc || leftDoc.status !== 'ready' || rightDoc.status !== 'ready') {
      await DocumentComparisonModel.findOneAndUpdate(
        { _id: comparisonId, generationId },
        { status: 'error', error: 'One or both documents are no longer available for comparison.' },
      )
      return
    }

    const [leftChunks, rightChunks] = await Promise.all([
      ChunkModel.find({ documentId: leftDoc._id, scopeKey: leftDoc.scopeKey })
        .sort({ position: 1 })
        .select({ _id: 1, documentId: 1, content: 1, position: 1, pageNumber: 1, pageEnd: 1 })
        .lean(),
      ChunkModel.find({ documentId: rightDoc._id, scopeKey: rightDoc.scopeKey })
        .sort({ position: 1 })
        .select({ _id: 1, documentId: 1, content: 1, position: 1, pageNumber: 1, pageEnd: 1 })
        .lean(),
    ])

    if (leftChunks.length === 0 || rightChunks.length === 0) {
      await DocumentComparisonModel.findOneAndUpdate(
        { _id: comparisonId, generationId },
        { status: 'error', error: 'Both documents must contain readable text chunks to compare.' },
      )
      return
    }

    // Capture fingerprints before processing.
    const leftFpBefore = computeChunksFingerprint(leftChunks)
    const rightFpBefore = computeChunksFingerprint(rightChunks)

    const rawOutput = await compareChunkSets(
      { id: leftDocId, filename: leftDoc.filename, chunks: leftChunks },
      { id: rightDocId, filename: rightDoc.filename, chunks: rightChunks },
      { llm: deps.llm, focus: comp.focus, maxBatchChars: deps.maxBatchChars },
    )

    // Verify all cited chunkIds belong strictly to their respective documents & caller scope.
    const verifiedMap = await fetchVerifiedChunksMap(leftDocId, rightDocId, scopeKeys, rawOutput)
    const grounded = groundComparisonOutput(
      rawOutput,
      { id: leftDocId, filename: leftDoc.filename },
      { id: rightDocId, filename: rightDoc.filename },
      verifiedMap,
    )

    // Recheck both documents and fingerprints before persisting as ready.
    const [leftAfter, rightAfter] = await Promise.all([
      ChunkModel.find({ documentId: leftDoc._id, scopeKey: leftDoc.scopeKey }).sort({ position: 1 }).select({ position: 1, content: 1, _id: 0 }).lean(),
      ChunkModel.find({ documentId: rightDoc._id, scopeKey: rightDoc.scopeKey }).sort({ position: 1 }).select({ position: 1, content: 1, _id: 0 }).lean(),
    ])
    const leftFpAfter = computeChunksFingerprint(leftAfter)
    const rightFpAfter = computeChunksFingerprint(rightAfter)

    if (leftAfter.length === 0 || rightAfter.length === 0 || leftFpBefore !== leftFpAfter || rightFpBefore !== rightFpAfter) {
      await DocumentComparisonModel.findOneAndUpdate(
        { _id: comparisonId, generationId },
        { status: 'error', error: 'One or both documents changed while the comparison was running. Please retry.' },
      )
      return
    }

    await DocumentComparisonModel.findOneAndUpdate(
      { _id: comparisonId, generationId },
      {
        status: 'ready',
        error: null,
        leftFilename: leftDoc.filename,
        rightFilename: rightDoc.filename,
        leftFingerprint: leftFpAfter,
        rightFingerprint: rightFpAfter,
        overview: grounded.overview,
        importantChanges: grounded.importantChanges,
        added: grounded.added,
        removed: grounded.removed,
        modified: grounded.modified,
        supportingEvidence: grounded.supportingEvidence,
        limitations: grounded.limitations,
        generatedAt: new Date(),
      },
    )
  } catch (err) {
    const message = isRateLimitError(err)
      ? 'The assistant is busy right now. Please try again in a moment.'
      : err instanceof CitationVerificationError
        ? 'Could not verify comparison citations. Please try again.'
        : err instanceof z.ZodError || err instanceof SyntaxError
          ? 'Could not structure the comparison. Please try again.'
          : 'Document comparison failed. Please try again.'

    await DocumentComparisonModel.findOneAndUpdate(
      { _id: comparisonId, generationId },
      { status: 'error', error: message },
    ).catch(() => {
      // Best effort if comparison was deleted mid-generation.
    })
  }
}

export async function recoverInterruptedComparisons(): Promise<number> {
  const result = await DocumentComparisonModel.updateMany(
    { status: 'processing' },
    {
      $set: {
        status: 'error',
        error: 'Document comparison was interrupted by a server restart. Please retry.',
      },
    },
  )
  return result.modifiedCount ?? 0
}
